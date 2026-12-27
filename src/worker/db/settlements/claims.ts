import { sha256Hex } from "../../../domain/auth/password";
import { computeBillBalances } from "../../../domain/bills/accounting";
import { prepareAuditStatement } from "../audit";
import {
  checkReceipt,
  ledgerSignForBillDirection,
  prepareBatchStatusSyncStatement,
  prepareOutboxStatement,
  type AccountRow,
  type BillDbRow,
} from "./shared";

/**
 * Self-report payment claim (D15, D86, D255, AC-H02):
 * - Always claims current remaining_minor (unless explicit positive <= remaining).
 * - Trust mode: immediately settles as self_reported + unverified + NULL account (NO account balance increase!).
 * - Review mode: creates pending claim without settling or adding balance.
 */
export async function submitPaymentClaim(params: {
  db: D1Database;
  billId: string;
  memberId?: string | null;
  actorTgUserId?: string | null;
  source?: "member_self_report" | "web_manual";
  forceReviewMode?: boolean;
  expectedBillVersion?: number;
  expectedBatchId?: string;
  commandKey: string;
  requestId: string;
}): Promise<
  | {
      ok: true;
      mode: "trust" | "review";
      claimId: string;
      settlementId: string | null;
      replayed: boolean;
    }
  | {
      ok: false;
      code: "BAD_INPUT" | "NOT_FOUND" | "CONFLICT" | "UNPROCESSABLE_ENTITY";
      message: string;
    }
> {
  const requestHash = await sha256Hex(
    JSON.stringify({
      billId: params.billId,
      memberId: params.memberId ?? null,
      actorTgUserId: params.actorTgUserId ?? null,
      source: params.source ?? "member_self_report",
    }),
  );

  const receipt = await checkReceipt(
    params.db,
    params.commandKey,
    "bill.claim",
    requestHash,
  );
  if (receipt.status === "conflict") {
    return { ok: false, code: "CONFLICT", message: "幂等键冲突。" };
  }
  if (receipt.status === "replay") {
    const parsed = JSON.parse(receipt.resultJson) as {
      mode: "trust" | "review";
      claimId: string;
      settlementId: string | null;
    };
    return { ok: true, ...parsed, replayed: true };
  }

  const bill = await params.db
    .prepare(`SELECT * FROM bills WHERE id = ? LIMIT 1`)
    .bind(params.billId)
    .first<BillDbRow>();
  if (!bill) return { ok: false, code: "NOT_FOUND", message: "账单不存在。" };
  if (params.expectedBillVersion !== undefined && bill.version !== params.expectedBillVersion) {
    return { ok: false, code: "CONFLICT", message: "账单已更新，请查看最新群账单再确认付款。" };
  }
  if (params.expectedBatchId !== undefined && bill.batch_id !== params.expectedBatchId) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "账单与群通知不匹配。" };
  }
  if (params.memberId) {
    const membership = await params.db.prepare("SELECT member_id FROM memberships WHERE id = ? AND car_id = ?")
      .bind(bill.subject_id, bill.car_id).first<{member_id: string}>();
    if (membership?.member_id !== params.memberId) return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "账单与成员不匹配。" };
  }
  if (bill.direction !== "receivable") {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "仅合租应收账单支持成员付款申报。" };
  }
  if (bill.status !== "pending" || bill.remaining_minor <= 0) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "该账单当前无需付款申报。" };
  }

  // Determine trust vs review mode from car override or system default
  const callbackIdentity = params.expectedBatchId && params.actorTgUserId
    ? await params.db.prepare("SELECT member_id FROM tg_identities WHERE tg_user_id = ?").bind(params.actorTgUserId).first<{member_id: string | null}>()
    : null;
  if (callbackIdentity?.member_id && callbackIdentity.member_id !== params.memberId) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "申报身份与成员不匹配。" };
  }
  const requireReview = params.forceReviewMode || Boolean(params.expectedBatchId && !callbackIdentity?.member_id);
  let trustMode: "trust" | "review" = requireReview ? "review" : "trust";
  if (!requireReview && bill.car_id) {
    const row = await params.db
      .prepare(
        `SELECT COALESCE(c.trust_mode_override, p.default_trust_mode) AS effective_mode
         FROM cars c CROSS JOIN preferences p ON p.id = 1
         WHERE c.id = ? LIMIT 1`,
      )
      .bind(bill.car_id)
      .first<{ effective_mode: "trust" | "review" }>();
    if (row) trustMode = row.effective_mode;
  }

  const claimAmount = bill.remaining_minor;
  const nowIso = new Date().toISOString();
  const claimId = `clm_${crypto.randomUUID().slice(0, 8)}`;
  const guardId = crypto.randomUUID();
  const source = params.source ?? "member_self_report";

  if (trustMode === "review") {
    const resultJson = JSON.stringify({
      mode: "review",
      claimId,
      settlementId: null,
    });
    try {
      await params.db.batch([
        params.db
          .prepare(
            `INSERT INTO _d1_guards (id, must_be_one)
             SELECT ?, CASE
               WHEN (SELECT status FROM bills WHERE id = ?) = 'pending'
                AND (SELECT version FROM bills WHERE id = ?) = ?
                AND (SELECT remaining_minor FROM bills WHERE id = ?) = ?
                AND NOT EXISTS (SELECT 1 FROM payment_claims WHERE bill_id = ? AND status = 'pending')
               THEN 1 ELSE 0 END`,
          )
          .bind(guardId, bill.id, bill.id, bill.version, bill.id, claimAmount, bill.id),
        params.db
          .prepare(
            `INSERT INTO command_receipts (command_key, scope, request_hash, result_json, created_at)
             VALUES (?, 'bill.claim', ?, ?, ?)`,
          )
          .bind(params.commandKey, requestHash, resultJson, nowIso),
        params.db
          .prepare(
            `INSERT INTO payment_claims (
               id, bill_id, member_id, actor_tg_user_id, claimed_amount_minor, currency_code,
               status, source, command_key, review_note, reviewed_at, settlement_id, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, '', NULL, NULL, ?)`,
          )
          .bind(
            claimId,
            bill.id,
            params.memberId ?? null,
            params.actorTgUserId ?? null,
            claimAmount,
            bill.currency_code,
            source,
            params.commandKey,
            nowIso,
          ),
        prepareOutboxStatement(params.db, {
          eventKey: `claim.pending:${claimId}`,
          eventType: "claim.pending_review",
          targetType: "bill",
          targetId: bill.id,
          payload: { claimId, billId: bill.id, claimedAmountMinor: claimAmount },
          nowIso,
        }),
        prepareAuditStatement(params.db, {
          actor: "owner",
          action: "bill.claim.submit_review",
          entityType: "payment_claim",
          entityId: claimId,
          summary: `提交付款待审核申报 ${claimAmount} ${bill.currency_code}`,
          requestId: params.requestId,
          createdAt: nowIso,
        }),
        params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
      ]);
    } catch (err) {
      const msg = err instanceof Error ? err.message.toLowerCase() : "";
      if (msg.includes("unique") || msg.includes("constraint")) {
        const retryReceipt = await checkReceipt(
          params.db,
          params.commandKey,
          "bill.claim",
          requestHash,
        );
        if (retryReceipt.status === "replay") {
          const parsed = JSON.parse(retryReceipt.resultJson) as {
            mode: "trust" | "review";
            claimId: string;
            settlementId: string | null;
          };
          return { ok: true, ...parsed, replayed: true };
        }
        return { ok: false, code: "CONFLICT", message: "已有待审核申报或账单状态已变更。" };
      }
      if (msg.includes("check")) {
        return { ok: false, code: "CONFLICT", message: "已有待审核申报或账单状态已变更。" };
      }
      throw err;
    }
    return { ok: true, mode: "review", claimId, settlementId: null, replayed: false };
  }

  // Trust mode: immediate self-reported unverified settlement with NULL account (AC-H02)
  const settlementId = `stl_${crypto.randomUUID().slice(0, 8)}`;
  const balanceCheck = computeBillBalances(
    bill.original_amount_minor,
    bill.adjustment_minor ?? 0,
    bill.net_settled_minor + claimAmount,
  );
  if (!balanceCheck.ok) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: balanceCheck.message };
  }

  const resultJson = JSON.stringify({
    mode: "trust",
    claimId,
    settlementId,
  });

  try {
    await params.db.batch([
      ...(params.expectedBatchId ? [
        params.db.prepare(`INSERT INTO _d1_guards (id,must_be_one) SELECT ?, CASE WHEN EXISTS
          (SELECT 1 FROM tg_identities WHERE tg_user_id = ? AND member_id = ?) THEN 1 ELSE 0 END`)
          .bind(guardId + ":actor", params.actorTgUserId, params.memberId),
        params.db.prepare("DELETE FROM _d1_guards WHERE id = ?").bind(guardId + ":actor"),
      ] : []),
      params.db
        .prepare(
          `INSERT INTO _d1_guards (id, must_be_one)
           SELECT ?, CASE
             WHEN (SELECT status FROM bills WHERE id = ?) = 'pending'
              AND (SELECT version FROM bills WHERE id = ?) = ?
                AND (SELECT remaining_minor FROM bills WHERE id = ?) = ?
             THEN 1 ELSE 0 END`,
        )
        .bind(guardId, bill.id, bill.id, bill.version, bill.id, claimAmount),
      params.db
        .prepare(
          `INSERT INTO command_receipts (command_key, scope, request_hash, result_json, created_at)
           VALUES (?, 'bill.claim', ?, ?, ?)`,
        )
        .bind(params.commandKey, requestHash, resultJson, nowIso),
      params.db
        .prepare(
          `INSERT INTO settlements (
             id, bill_id, kind, signed_bill_minor, bill_currency_code, source,
             verification_status, related_settlement_id, command_key, note, occurred_at, created_at
           ) VALUES (?, ?, 'payment', ?, ?, 'self_reported', 'unverified', NULL, ?, '信任模式一键申报', ?, ?)`,
        )
        .bind(
          settlementId,
          bill.id,
          claimAmount,
          bill.currency_code,
          params.commandKey,
          nowIso,
          nowIso,
        ),
      params.db
        .prepare(
          `INSERT INTO cash_allocations (
             id, settlement_id, account_id, signed_account_minor, account_currency_code,
             fee_minor, base_cost_minor, base_cost_currency_code, exchange_rate_text,
             exchange_rate_source, reconciled_at, created_at
           ) VALUES (?, ?, NULL, NULL, NULL, 0, NULL, NULL, NULL, NULL, NULL, ?)`,
        )
        .bind(`ca_${crypto.randomUUID().slice(0, 8)}`, settlementId, nowIso),
      params.db
        .prepare(
          `INSERT INTO payment_claims (
             id, bill_id, member_id, actor_tg_user_id, claimed_amount_minor, currency_code,
             status, source, command_key, review_note, reviewed_at, settlement_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'accepted', ?, ?, '信任模式自动通过', ?, ?, ?)`,
        )
        .bind(
          claimId,
          bill.id,
          params.memberId ?? null,
          params.actorTgUserId ?? null,
          claimAmount,
          bill.currency_code,
          source,
          params.commandKey,
          nowIso,
          settlementId,
          nowIso,
        ),
      params.db
        .prepare(
          `UPDATE bills
           SET net_settled_minor = ?, remaining_minor = ?, status = ?, version = version + 1, updated_at = ?
           WHERE id = ?`,
        )
        .bind(
          balanceCheck.value.netSettledMinor,
          balanceCheck.value.remainingMinor,
          balanceCheck.value.status,
          nowIso,
          bill.id,
        ),
      ...prepareBatchStatusSyncStatement(params.db, bill.batch_id, nowIso),
      prepareOutboxStatement(params.db, {
        eventKey: `claim.trust:${settlementId}`,
        eventType: "bill.payment_recorded",
        targetType: bill.batch_id ? "bill_batch" : "bill",
        targetId: bill.batch_id ?? bill.id,
        payload: {
          billId: bill.id,
          settlementId,
          billStatus: balanceCheck.value.status,
        },
        nowIso,
      }),
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: "bill.claim.trust_settled",
        entityType: "bill",
        entityId: bill.id,
        summary: `信任模式成员自报付款 ${claimAmount} ${bill.currency_code}（未分配账户）`,
        requestId: params.requestId,
        createdAt: nowIso,
      }),
      params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("unique") || msg.includes("constraint")) {
      const retryReceipt = await checkReceipt(
        params.db,
        params.commandKey,
        "bill.claim",
        requestHash,
      );
      if (retryReceipt.status === "replay") {
        const parsed = JSON.parse(retryReceipt.resultJson) as {
          mode: "trust" | "review";
          claimId: string;
          settlementId: string | null;
        };
        return { ok: true, ...parsed, replayed: true };
      }
      return { ok: false, code: "CONFLICT", message: "账单状态已变更或并发重复申报。" };
    }
    if (msg.includes("check")) {
      return { ok: false, code: "CONFLICT", message: "账单状态已变更或并发重复申报。" };
    }
    throw err;
  }

  return { ok: true, mode: "trust", claimId, settlementId, replayed: false };
}

export async function reviewPaymentClaim(params: {
  db: D1Database;
  claimId: string;
  decision: "accept" | "reject";
  accountId?: string | null;
  accountMinor?: number | null;
  reviewNote?: string;
  commandKey: string;
  requestId: string;
}): Promise<
  | { ok: true; settlementId: string | null; replayed: boolean }
  | {
      ok: false;
      code: "BAD_INPUT" | "NOT_FOUND" | "CONFLICT" | "UNPROCESSABLE_ENTITY";
      message: string;
    }
> {
  const requestHash = await sha256Hex(
    JSON.stringify({
      claimId: params.claimId,
      decision: params.decision,
      accountId: params.accountId ?? null,
      accountMinor: params.accountMinor ?? null,
    }),
  );

  const receipt = await checkReceipt(
    params.db,
    params.commandKey,
    "claim.review",
    requestHash,
  );
  if (receipt.status === "conflict") {
    return { ok: false, code: "CONFLICT", message: "幂等键冲突。" };
  }
  if (receipt.status === "replay") {
    const parsed = JSON.parse(receipt.resultJson) as { settlementId: string | null };
    return { ok: true, settlementId: parsed.settlementId, replayed: true };
  }

  const claim = await params.db
    .prepare(`SELECT * FROM payment_claims WHERE id = ? LIMIT 1`)
    .bind(params.claimId)
    .first<{
      id: string;
      bill_id: string;
      member_id: string | null;
      actor_tg_user_id: string | null;
      claimed_amount_minor: number;
      currency_code: string;
      status: "pending" | "accepted" | "rejected";
    }>();

  if (!claim) return { ok: false, code: "NOT_FOUND", message: "付款申报不存在。" };
  if (claim.status !== "pending") {
    return { ok: false, code: "CONFLICT", message: "该申报已审核完成，禁止重复确认。" };
  }

  const nowIso = new Date().toISOString();
  const guardId = crypto.randomUUID();
  const reviewNote = (params.reviewNote ?? "").trim().slice(0, 200);

  if (params.decision === "reject") {
    const resultJson = JSON.stringify({ settlementId: null });
    try {
      await params.db.batch([
        params.db
          .prepare(
            `INSERT INTO _d1_guards (id, must_be_one)
             SELECT ?, CASE WHEN (SELECT status FROM payment_claims WHERE id = ?) = 'pending' THEN 1 ELSE 0 END`,
          )
          .bind(guardId, claim.id),
        params.db
          .prepare(
            `INSERT INTO command_receipts (command_key, scope, request_hash, result_json, created_at)
             VALUES (?, 'claim.review', ?, ?, ?)`,
          )
          .bind(params.commandKey, requestHash, resultJson, nowIso),
        params.db
          .prepare(
            `UPDATE payment_claims
             SET status = 'rejected', review_note = ?, reviewed_at = ?
             WHERE id = ? AND status = 'pending'`,
          )
          .bind(reviewNote, nowIso, claim.id),
        prepareOutboxStatement(params.db, {
          eventKey: `claim.rejected:${claim.id}`,
          eventType: "claim.rejected",
          targetType: "bill",
          targetId: claim.bill_id,
          payload: { claimId: claim.id, billId: claim.bill_id },
          nowIso,
        }),
        prepareAuditStatement(params.db, {
          actor: "owner",
          action: "bill.claim.reject",
          entityType: "payment_claim",
          entityId: claim.id,
          summary: `驳回付款申报 (${claim.claimed_amount_minor} ${claim.currency_code})`,
          requestId: params.requestId,
          createdAt: nowIso,
        }),
        params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
      ]);
    } catch (err) {
      const msg = err instanceof Error ? err.message.toLowerCase() : "";
      if (msg.includes("check") || msg.includes("unique") || msg.includes("constraint")) {
        return { ok: false, code: "CONFLICT", message: "申报状态并发变更，请刷新。" };
      }
      throw err;
    }
    return { ok: true, settlementId: null, replayed: false };
  }

  // Accept claim atomically
  const bill = await params.db
    .prepare(`SELECT * FROM bills WHERE id = ? LIMIT 1`)
    .bind(claim.bill_id)
    .first<BillDbRow>();
  if (!bill || bill.status === "voided") {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "关联账单不存在或已作废。" };
  }

  const applyAmount = claim.claimed_amount_minor;
  if (applyAmount > bill.remaining_minor) return { ok: false, code: "CONFLICT", message: "账单待付金额已变化，请驳回旧申报后重新确认。" };
  if (applyAmount <= 0) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "账单剩余待付为 0。" };
  }

  const balanceCheck = computeBillBalances(
    bill.original_amount_minor,
    bill.adjustment_minor ?? 0,
    bill.net_settled_minor + applyAmount,
  );
  if (!balanceCheck.ok) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: balanceCheck.message };
  }

  const accountId = params.accountId?.trim() || null;
  let account: AccountRow | null = null;
  let resolvedAccountMinor: number | null = null;
  if (accountId) {
    account = await params.db
      .prepare(
        `SELECT id, name, currency_code, balance_enabled, account_kind, is_active, version FROM payment_accounts WHERE id = ? LIMIT 1`,
      )
      .bind(accountId)
      .first<AccountRow>();
    if (!account) return { ok: false, code: "NOT_FOUND", message: "指定收款账户不存在。" };
    resolvedAccountMinor =
      params.accountMinor ?? (account.currency_code === bill.currency_code ? applyAmount : null);
    if (resolvedAccountMinor === null || resolvedAccountMinor <= 0) {
      return {
        ok: false,
        code: "UNPROCESSABLE_ENTITY",
        message: "跨币种核准入账须填写账户实际金额。",
      };
    }
  }

  const reviewCost = account?.currency_code === "CNY" ? resolvedAccountMinor
    : !account && bill.currency_code === "CNY" ? applyAmount : null;
  const settlementId = `stl_${crypto.randomUUID().slice(0, 8)}`;
  const resultJson = JSON.stringify({ settlementId });
  const ledgerStmts: D1PreparedStatement[] = [];
  if (claim.member_id && claim.actor_tg_user_id) {
    const actor = await params.db.prepare("SELECT member_id FROM tg_identities WHERE tg_user_id = ?")
      .bind(claim.actor_tg_user_id).first<{member_id: string | null}>();
    const member = await params.db.prepare("SELECT tg_user_id FROM tg_identities WHERE member_id = ?")
      .bind(claim.member_id).first<{tg_user_id: string}>();
    if ((actor?.member_id && actor.member_id !== claim.member_id) || (member && member.tg_user_id !== claim.actor_tg_user_id)) {
      return { ok: false, code: "CONFLICT", message: "申报者身份关联已变化，请先核对成员身份。" };
    }
    ledgerStmts.push(
      params.db.prepare(`INSERT INTO _d1_guards (id,must_be_one) SELECT ?, CASE
        WHEN NOT EXISTS (SELECT 1 FROM tg_identities WHERE tg_user_id = ? AND member_id IS NOT NULL AND member_id <> ?)
        AND NOT EXISTS (SELECT 1 FROM tg_identities WHERE member_id = ? AND tg_user_id <> ?)
        THEN 1 ELSE 0 END`).bind(guardId + ":identity", claim.actor_tg_user_id, claim.member_id, claim.member_id, claim.actor_tg_user_id),
      params.db.prepare("DELETE FROM _d1_guards WHERE id = ?").bind(guardId + ":identity"),
    );
    // Atomically bind first-time unbound TG claimer to the member on admin acceptance
    ledgerStmts.push(
      params.db
        .prepare(
          `UPDATE tg_identities
           SET member_id = ?, updated_at = ?
           WHERE tg_user_id = ?
             AND member_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM tg_identities WHERE member_id = ?)`,
        )
        .bind(claim.member_id, nowIso, claim.actor_tg_user_id, claim.member_id),
    );
  }
  if (account && account.balance_enabled === 1 && resolvedAccountMinor !== null) {
    const claimSign = ledgerSignForBillDirection(bill.direction, "payment");
    ledgerStmts.push(
      params.db
        .prepare(
          `INSERT INTO account_ledger (
             id, account_id, signed_minor, currency_code, kind, source_type, source_id,
             purchase_cost_minor, purchase_cost_currency_code, command_key, note, occurred_at, created_at
           ) VALUES (?, ?, ?, ?, 'bill_payment', 'settlement', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          `led_${crypto.randomUUID().slice(0, 8)}`,
          account.id,
          claimSign * resolvedAccountMinor,
          account.currency_code,
          settlementId,
          reviewCost,
          reviewCost !== null ? "CNY" : null,
          params.commandKey,
          `核准申报：${bill.title_snapshot}`.slice(0, 200),
          nowIso,
          nowIso,
        ),
      params.db
        .prepare(
          `UPDATE payment_accounts
           SET version = version + 1, updated_at = ?
           WHERE id = ?`,
        )
        .bind(nowIso, account.id),
    );
  }

  try {
    await params.db.batch([
      params.db
        .prepare(
          `INSERT INTO _d1_guards (id, must_be_one)
           SELECT ?, CASE
             WHEN (SELECT status FROM payment_claims WHERE id = ?) = 'pending'
              AND (SELECT status FROM bills WHERE id = ?) <> 'voided'
              AND (SELECT version FROM bills WHERE id = ?) = ?
              AND (SELECT net_settled_minor FROM bills WHERE id = ?) + ? <= (SELECT final_amount_minor FROM bills WHERE id = ?)
             THEN 1 ELSE 0 END`,
        )
        .bind(guardId, claim.id, bill.id, bill.id, bill.version, bill.id, applyAmount, bill.id),
      params.db
        .prepare(
          `INSERT INTO command_receipts (command_key, scope, request_hash, result_json, created_at)
           VALUES (?, 'claim.review', ?, ?, ?)`,
        )
        .bind(params.commandKey, requestHash, resultJson, nowIso),
      params.db
        .prepare(
          `INSERT INTO settlements (
             id, bill_id, kind, signed_bill_minor, bill_currency_code, source,
             verification_status, related_settlement_id, command_key, note, occurred_at, created_at
           ) VALUES (?, ?, 'payment', ?, ?, 'self_reported', ?, NULL, ?, ?, ?, ?)`,
        )
        .bind(
          settlementId,
          bill.id,
          applyAmount,
          bill.currency_code,
          account ? "verified" : "unverified",
          params.commandKey,
          reviewNote || "审核通过入账",
          nowIso,
          nowIso,
        ),
      params.db
        .prepare(
          `INSERT INTO cash_allocations (
             id, settlement_id, account_id, signed_account_minor, account_currency_code,
             fee_minor, base_cost_minor, base_cost_currency_code, exchange_rate_text,
             exchange_rate_source, reconciled_at, created_at
           ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, NULL, NULL, ?, ?)`,
        )
        .bind(
          `ca_${crypto.randomUUID().slice(0, 8)}`,
          settlementId,
          account ? account.id : null,
          resolvedAccountMinor,
          account ? account.currency_code : null,
          reviewCost,
          reviewCost !== null ? "CNY" : null,
          account ? nowIso : null,
          nowIso,
        ),
      ...ledgerStmts,
      params.db
        .prepare(
          `UPDATE payment_claims
           SET status = 'accepted', review_note = ?, reviewed_at = ?, settlement_id = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .bind(reviewNote, nowIso, settlementId, claim.id),
      params.db
        .prepare(
          `UPDATE bills
           SET net_settled_minor = ?, remaining_minor = ?, status = ?, version = version + 1, updated_at = ?
           WHERE id = ?`,
        )
        .bind(
          balanceCheck.value.netSettledMinor,
          balanceCheck.value.remainingMinor,
          balanceCheck.value.status,
          nowIso,
          bill.id,
        ),
      ...prepareBatchStatusSyncStatement(params.db, bill.batch_id, nowIso),
      prepareOutboxStatement(params.db, {
        eventKey: `claim.accepted:${claim.id}`,
        eventType: "claim.accepted",
        targetType: bill.batch_id ? "bill_batch" : "bill",
        targetId: bill.batch_id ?? bill.id,
        payload: {
          claimId: claim.id,
          billId: bill.id,
          settlementId,
          billStatus: balanceCheck.value.status,
        },
        nowIso,
      }),
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: "bill.claim.accept",
        entityType: "payment_claim",
        entityId: claim.id,
        summary: `审核通过付款申报 ${applyAmount} ${bill.currency_code}`,
        requestId: params.requestId,
        createdAt: nowIso,
      }),
      params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("check") || msg.includes("unique") || msg.includes("constraint")) {
      return { ok: false, code: "CONFLICT", message: "申报已审核或账单并发变更，请刷新。" };
    }
    throw err;
  }

  return { ok: true, settlementId, replayed: false };
}
