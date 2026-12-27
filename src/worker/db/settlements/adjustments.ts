import { sha256Hex } from "../../../domain/auth/password";
import {
  computeBillBalances,
  validateNonNegativeMinor,
  validateSignedMinor,
} from "../../../domain/bills/accounting";
import { MAX_SAFE_MINOR_AMOUNT } from "../../../domain/subscriptions/rules";
import { prepareAuditStatement } from "../audit";
import { readAccountConsumptionCost, readAccountWeightedState } from "../weightedRates";
import {
  checkReceipt,
  ledgerSignForBillDirection,
  prepareBatchStatusSyncStatement,
  prepareOutboxStatement,
  type AccountRow,
  type BillDbRow,
} from "./shared";

/**
 * Adjust bill final amount via immutable adjustment record (D67, D257, AC-H04).
 */
export async function adjustBill(params: {
  db: D1Database;
  billId: string;
  signedAmountMinor: number;
  kind: "discount" | "waiver" | "surcharge" | "correction";
  reason: string;
  expectedBillVersion?: number;
  commandKey: string;
  requestId: string;
}): Promise<
  | { ok: true; adjustmentId: string; replayed: boolean }
  | {
      ok: false;
      code: "BAD_INPUT" | "NOT_FOUND" | "CONFLICT" | "UNPROCESSABLE_ENTITY";
      message: string;
    }
> {
  if (!validateSignedMinor(params.signedAmountMinor)) {
    return { ok: false, code: "BAD_INPUT", message: "调整金额必须为非零安全整数。" };
  }
  const reason = params.reason.trim();
  if (reason.length < 1 || reason.length > 200) {
    return { ok: false, code: "BAD_INPUT", message: "请填写 1–200 字的调整原因。" };
  }

  const requestHash = await sha256Hex(
    JSON.stringify({
      billId: params.billId,
      signedAmountMinor: params.signedAmountMinor,
      kind: params.kind,
      reason,
    }),
  );
  const receipt = await checkReceipt(
    params.db,
    params.commandKey,
    "bill.adjust",
    requestHash,
  );
  if (receipt.status === "conflict") {
    return { ok: false, code: "CONFLICT", message: "幂等键冲突。" };
  }
  if (receipt.status === "replay") {
    const parsed = JSON.parse(receipt.resultJson) as { adjustmentId: string };
    return { ok: true, adjustmentId: parsed.adjustmentId, replayed: true };
  }

  const bill = await params.db
    .prepare(`SELECT * FROM bills WHERE id = ? LIMIT 1`)
    .bind(params.billId)
    .first<BillDbRow>();

  if (!bill) return { ok: false, code: "NOT_FOUND", message: "账单不存在。" };
  if (bill.status === "voided") {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "已作废账单不能调整。" };
  }
  if (
    params.expectedBillVersion !== undefined &&
    bill.version !== params.expectedBillVersion
  ) {
    return { ok: false, code: "CONFLICT", message: "账单版本已变更，请刷新重试。" };
  }

  const nextAdjustment = (bill.adjustment_minor ?? 0) + params.signedAmountMinor;
  const balanceCheck = computeBillBalances(
    bill.original_amount_minor,
    nextAdjustment,
    bill.net_settled_minor,
  );
  if (!balanceCheck.ok) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: balanceCheck.message };
  }

  const nowIso = new Date().toISOString();
  const adjustmentId = `adj_${crypto.randomUUID().slice(0, 8)}`;
  const guardId = crypto.randomUUID();
  const resultJson = JSON.stringify({ adjustmentId });

  try {
    await params.db.batch([
      params.db
        .prepare(
          `INSERT INTO _d1_guards (id, must_be_one)
           SELECT ?, CASE
             WHEN (SELECT status FROM bills WHERE id = ?) <> 'voided'
              AND (SELECT version FROM bills WHERE id = ?) = ?
              AND (SELECT original_amount_minor FROM bills WHERE id = ?) + (SELECT adjustment_minor FROM bills WHERE id = ?) + ? >= (SELECT net_settled_minor FROM bills WHERE id = ?)
             THEN 1 ELSE 0 END`,
        )
        .bind(
          guardId,
          bill.id,

          bill.id,
          bill.version,
          bill.id,
          bill.id,
          params.signedAmountMinor,
          bill.id,
        ),
      params.db
        .prepare(
          `INSERT INTO command_receipts (command_key, scope, request_hash, result_json, created_at)
           VALUES (?, 'bill.adjust', ?, ?, ?)`,
        )
        .bind(params.commandKey, requestHash, resultJson, nowIso),
      params.db
        .prepare(
          `INSERT INTO bill_adjustments (
             id, bill_id, signed_amount_minor, kind, reason, command_key, actor, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'owner', ?)`,
        )
        .bind(
          adjustmentId,
          bill.id,
          params.signedAmountMinor,
          params.kind,
          reason,
          params.commandKey,
          nowIso,
        ),
      params.db
        .prepare(
          `UPDATE bills
           SET adjustment_minor = ?,
               final_amount_minor = ?,
               remaining_minor = ?,
               status = ?,
               version = version + 1,
               updated_at = ?
           WHERE id = ?`,
        )
        .bind(
          nextAdjustment,
          balanceCheck.value.finalMinor,
          balanceCheck.value.remainingMinor,
          balanceCheck.value.status,
          nowIso,
          bill.id,
        ),
      ...prepareBatchStatusSyncStatement(params.db, bill.batch_id, nowIso),
      prepareOutboxStatement(params.db, {
        eventKey: `bill.adjust:${adjustmentId}`,
        eventType: "bill.adjusted",
        targetType: bill.batch_id ? "bill_batch" : "bill",
        targetId: bill.batch_id ?? bill.id,
        payload: {
          billId: bill.id,
          adjustmentId,
          finalMinor: balanceCheck.value.finalMinor,
          remainingMinor: balanceCheck.value.remainingMinor,
        },
        nowIso,
      }),
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: "bill.adjust",
        entityType: "bill",
        entityId: bill.id,
        summary: `调整账单 ${params.signedAmountMinor} ${bill.currency_code} (${reason})`,
        requestId: params.requestId,
        createdAt: nowIso,
      }),
      params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("check") || msg.includes("unique") || msg.includes("constraint")) {
      return { ok: false, code: "CONFLICT", message: "账单调整冲突或超出已结算边界。" };
    }
    throw err;
  }

  return { ok: true, adjustmentId, replayed: false };
}

/**
 * Atomic refund or payment correction, optionally paired with a waiver adjustment
 * in the same transaction (D94, D95, D257, AC-H04).
 */
export async function refundOrCorrectBill(params: {
  db: D1Database;
  billId: string;
  kind: "refund" | "correction";
  refundMinor: number;
  waiveMinor?: number;
  accountId?: string | null;
  accountMinor?: number | null;
  feeMinor?: number;
  baseCostMinor?: number | null;
  relatedSettlementId?: string | null;
  reason: string;
  expectedBillVersion?: number;
  commandKey: string;
  requestId: string;
  __injectFault?: boolean;
}): Promise<
  | { ok: true; settlementId: string; adjustmentId: string | null; replayed: boolean }
  | {
      ok: false;
      code:
        | "BAD_INPUT"
        | "NOT_FOUND"
        | "CONFLICT"
        | "UNPROCESSABLE_ENTITY"
        | "INTERNAL_ERROR";
      message: string;
    }
> {
  if (
    !Number.isSafeInteger(params.refundMinor) ||
    params.refundMinor <= 0 ||
    params.refundMinor > MAX_SAFE_MINOR_AMOUNT
  ) {
    return { ok: false, code: "BAD_INPUT", message: "退款/冲销金额必须为正整数。" };
  }
  if ((params.accountMinor != null && (!Number.isSafeInteger(params.accountMinor) || params.accountMinor <= 0 || params.accountMinor > MAX_SAFE_MINOR_AMOUNT)) ||
      (params.feeMinor != null && !validateNonNegativeMinor(params.feeMinor)) ||
      (params.baseCostMinor != null && !validateNonNegativeMinor(params.baseCostMinor))) {
    return { ok: false, code: "BAD_INPUT", message: "退款资金及成本金额无效。" };
  }
  const waiveMinor = params.waiveMinor ?? 0;
  if (!validateNonNegativeMinor(waiveMinor)) {
    return { ok: false, code: "BAD_INPUT", message: "联动减免金额须为非负整数。" };
  }
  const reason = params.reason.trim();
  if (reason.length < 1 || reason.length > 200) {
    return { ok: false, code: "BAD_INPUT", message: "请填写 1–200 字的原因说明。" };
  }

  const requestHash = await sha256Hex(
    JSON.stringify({
      billId: params.billId,
      kind: params.kind,
      refundMinor: params.refundMinor,
      waiveMinor,
      accountId: params.accountId ?? null,
      accountMinor: params.accountMinor ?? null,
      feeMinor: params.feeMinor ?? 0,
      baseCostMinor: params.baseCostMinor ?? null,
      relatedSettlementId: params.relatedSettlementId ?? null,
      reason,
    }),
  );

  const receipt = await checkReceipt(
    params.db,
    params.commandKey,
    `bill.${params.kind}`,
    requestHash,
  );
  if (receipt.status === "conflict") {
    return { ok: false, code: "CONFLICT", message: "幂等键冲突。" };
  }
  if (receipt.status === "replay") {
    const parsed = JSON.parse(receipt.resultJson) as {
      settlementId: string;
      adjustmentId: string | null;
    };
    return { ok: true, ...parsed, replayed: true };
  }

  const bill = await params.db
    .prepare(`SELECT * FROM bills WHERE id = ? LIMIT 1`)
    .bind(params.billId)
    .first<BillDbRow>();

  if (!bill) return { ok: false, code: "NOT_FOUND", message: "账单不存在。" };
  if (bill.status === "voided") {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "已作废账单不能退款或冲销。" };
  }
  if (
    params.expectedBillVersion !== undefined &&
    bill.version !== params.expectedBillVersion
  ) {
    return { ok: false, code: "CONFLICT", message: "账单版本已变更，请刷新重试。" };
  }

  const nextAdjustment = (bill.adjustment_minor ?? 0) - waiveMinor;
  const nextNetSettled = bill.net_settled_minor - params.refundMinor;
  const balanceCheck = computeBillBalances(
    bill.original_amount_minor,
    nextAdjustment,
    nextNetSettled,
  );
  if (!balanceCheck.ok) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: balanceCheck.message };
  }

  const originals = await params.db.prepare(
    `SELECT st.id, st.signed_bill_minor, ca.account_id, ca.signed_account_minor, ca.account_currency_code,
            ca.base_cost_minor, ca.base_cost_currency_code, ca.fee_minor,
            (SELECT purchase_cost_minor FROM account_ledger l WHERE l.source_id = st.id AND l.source_type = 'settlement' AND l.kind = 'fee') AS fee_cost_minor,
            COALESCE((SELECT -SUM(r.signed_bill_minor) FROM settlements r WHERE r.related_settlement_id = st.id
              OR (r.bill_id = st.bill_id AND r.kind <> 'payment' AND r.related_settlement_id IS NULL
                AND (SELECT COUNT(*) FROM settlements p WHERE p.bill_id = st.bill_id AND p.kind = 'payment') = 1)),0) AS reversed
     FROM settlements st JOIN cash_allocations ca ON ca.settlement_id = st.id
     WHERE st.bill_id = ? AND st.kind = 'payment' AND (? IS NULL OR st.id = ?)
     ORDER BY st.created_at, st.id`
  ).bind(bill.id, params.relatedSettlementId ?? null, params.relatedSettlementId ?? null).all<{
    id: string; signed_bill_minor: number; account_id: string | null; signed_account_minor: number | null; account_currency_code: string | null;
    base_cost_minor: number | null; base_cost_currency_code: string | null; fee_minor: number; fee_cost_minor: number | null; reversed: number;
  }>();
  const ambiguousHistory = await params.db.prepare(`SELECT 1 AS found FROM settlements
    WHERE bill_id = ? AND kind <> 'payment' AND related_settlement_id IS NULL
      AND (SELECT COUNT(*) FROM settlements p WHERE p.bill_id = ? AND p.kind = 'payment') > 1 LIMIT 1`)
    .bind(bill.id, bill.id).first();
  if (ambiguousHistory) return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "历史退款缺少原付款关联，请先人工核查，避免重复退款。" };
  const candidates = originals.results.filter(r => r.signed_bill_minor - r.reversed >= params.refundMinor);
  const original = candidates.length === 1 ? candidates[0] : undefined;
  if (!original) return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "请选择一笔有足够可退余额的原付款记录。" };
  const proportion = (total: number): number => {
    const denominator = BigInt(original.signed_bill_minor);
    const cumulative = BigInt(Math.abs(total));
    return Number(cumulative * BigInt(original.reversed + params.refundMinor) / denominator -
      cumulative * BigInt(original.reversed) / denominator);
  };
  let account: AccountRow | null = null;
  let resolvedAccountMinor: number | null = null;
  const accountId = params.accountId?.trim() || original.account_id;
  const originalCost = original.base_cost_currency_code === "CNY" && original.base_cost_minor !== null
    ? proportion(original.base_cost_minor) : original.account_currency_code === "CNY" && original.signed_account_minor !== null
      ? proportion(original.signed_account_minor) : null;
  if (accountId) {
    account = await params.db
      .prepare(
        `SELECT id, name, currency_code, balance_enabled, account_kind, is_active, version FROM payment_accounts WHERE id = ? LIMIT 1`,
      )
      .bind(accountId)
      .first<AccountRow>();
    if (!account) return { ok: false, code: "NOT_FOUND", message: "指定账户不存在。" };
    const sameAccount = account.id === original.account_id;
    const originalAmount = sameAccount && original.signed_account_minor !== null ? proportion(original.signed_account_minor) : null;
    if (params.kind === "correction" && (!sameAccount || (params.accountMinor != null && params.accountMinor !== originalAmount))) {
      return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "纠错必须按原账户及原资金金额冲销。" };
    }
    resolvedAccountMinor = params.accountMinor ?? originalAmount ??
      (account.currency_code === bill.currency_code ? params.refundMinor : null);
    if (resolvedAccountMinor === null || resolvedAccountMinor <= 0) {
      return {
        ok: false,
        code: "UNPROCESSABLE_ENTITY",
        message: "跨币种退款/冲销须填写账户实际金额。",
      };
    }
  }

  // REV-003: Known CNY actual amount, original payable cost restoration, and known foreign moving weighted
  // outflow cost MUST NOT be overridden by manual baseCostMinor.
  let knownReverseCost: number | null = null;
  if (params.kind === "correction") {
    knownReverseCost = originalCost;
  } else if (account?.currency_code === "CNY") {
    knownReverseCost = resolvedAccountMinor;
  } else if (account && resolvedAccountMinor !== null) {
    if (bill.direction === "payable" && account.id === original.account_id) {
      knownReverseCost = originalCost;
    } else if (bill.direction === "receivable") {
      knownReverseCost = await readAccountConsumptionCost(
        params.db,
        account.id,
        resolvedAccountMinor,
      );
    }
  }
  if (
    knownReverseCost !== null &&
    params.baseCostMinor != null &&
    params.baseCostMinor !== knownReverseCost
  ) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: "已有确定的人民币成本或外币移动加权成本，退款/冲销不能手工覆盖成本池。",
    };
  }
  const reverseCost = knownReverseCost ?? params.baseCostMinor ?? null;
  const fee = params.kind === "correction" ? proportion(original.fee_minor) : params.feeMinor ?? 0;
  if (fee > 0 && !account) return { ok: false, code: "BAD_INPUT", message: "有手续费时必须指定实际账户。" };
  let feeCost = params.kind === "correction"
    ? original.fee_cost_minor !== null ? proportion(original.fee_cost_minor) : account?.currency_code === "CNY" ? fee : null
    : account?.currency_code === "CNY" ? fee : null;
  if (params.kind === "refund" && account && account.currency_code !== "CNY" && fee > 0 && resolvedAccountMinor !== null && reverseCost !== null) {
    if (bill.direction === "receivable") {
      const totalOutCost = await readAccountConsumptionCost(
        params.db,
        account.id,
        resolvedAccountMinor + fee,
      );
      if (totalOutCost !== null) {
        feeCost = Math.max(0, totalOutCost - reverseCost);
      }
    } else {
      const state = await readAccountWeightedState(params.db, account.id);
      if (state && state.costPoolBaseMinor !== null) {
        const balance = state.balanceMinor + resolvedAccountMinor;
        const pool = state.costPoolBaseMinor + reverseCost;
        if (balance === fee && pool >= 0) {
          feeCost = pool;
        } else if (balance > fee && pool >= 0) {
          feeCost = Number((BigInt(pool) * BigInt(fee) + BigInt(balance) / 2n) / BigInt(balance));
        }
      }
    }
  }

  const nowIso = new Date().toISOString();
  const settlementId = `stl_${crypto.randomUUID().slice(0, 8)}`;
  const adjustmentId = waiveMinor > 0 ? `adj_${crypto.randomUUID().slice(0, 8)}` : null;
  const guardId = crypto.randomUUID();
  const resultJson = JSON.stringify({ settlementId, adjustmentId });
  const sign = ledgerSignForBillDirection(bill.direction, params.kind);

  const extraStmts: D1PreparedStatement[] = [];
  if (adjustmentId) {
    extraStmts.push(
      params.db
        .prepare(
          `INSERT INTO bill_adjustments (
             id, bill_id, signed_amount_minor, kind, reason, command_key, actor, created_at
           ) VALUES (?, ?, ?, 'waiver', ?, ?, 'owner', ?)`,
        )
        .bind(
          adjustmentId,
          bill.id,
          -waiveMinor,
          `联动减免：${reason}`.slice(0, 200),
          `${params.commandKey}:waive`,
          nowIso,
        ),
    );
  }

  if (account && account.balance_enabled === 1 && resolvedAccountMinor !== null) {
    extraStmts.push(
      params.db
        .prepare(
          `INSERT INTO account_ledger (
             id, account_id, signed_minor, currency_code, kind, source_type, source_id,
             purchase_cost_minor, purchase_cost_currency_code, command_key, note, occurred_at, created_at
           ) VALUES (?, ?, ?, ?, ?, 'settlement', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          `led_${crypto.randomUUID().slice(0, 8)}`,
          account.id,
          sign * resolvedAccountMinor,
          account.currency_code,
          params.kind === "refund" ? "bill_refund" : "bill_correction",
          settlementId,
          reverseCost,
          reverseCost !== null ? "CNY" : null,
          params.commandKey,
          `${params.kind === "refund" ? "退款" : "纠错冲销"}：${reason}`.slice(0, 200),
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

  if (account?.balance_enabled === 1 && fee > 0) {
    extraStmts.push(params.db.prepare(`INSERT INTO account_ledger
      (id, account_id, signed_minor, currency_code, kind, source_type, source_id, purchase_cost_minor,
       purchase_cost_currency_code, command_key, note, occurred_at, created_at)
      VALUES (?, ?, ?, ?, 'fee', 'settlement', ?, ?, ?, ?, ?, ?, ?)`)
      .bind(`led_${crypto.randomUUID().slice(0, 8)}`, account.id, params.kind === "correction" ? fee : -fee,
        account.currency_code, settlementId, feeCost, feeCost !== null ? "CNY" : null, params.commandKey,
        params.kind === "correction" ? "冲销原手续费" : "退款手续费", nowIso, nowIso));
  }

  const statements: D1PreparedStatement[] = [
    ...(account ? [params.db.prepare(`INSERT INTO _d1_guards (id,must_be_one)
      SELECT ?, CASE WHEN (SELECT version FROM payment_accounts WHERE id = ?) = ? THEN 1 ELSE 0 END`)
      .bind(guardId + ":account", account.id, account.version),
      params.db.prepare("DELETE FROM _d1_guards WHERE id = ?").bind(guardId + ":account")] : []),
    params.db
      .prepare(
        `INSERT INTO _d1_guards (id, must_be_one)
         SELECT ?, CASE
           WHEN (SELECT status FROM bills WHERE id = ?) <> 'voided'
            AND (SELECT version FROM bills WHERE id = ?) = ?
            AND (SELECT net_settled_minor FROM bills WHERE id = ?) - ? >= 0
            AND (SELECT net_settled_minor FROM bills WHERE id = ?) - ? <= (SELECT original_amount_minor FROM bills WHERE id = ?) + (SELECT adjustment_minor FROM bills WHERE id = ?) - ?
           THEN 1 ELSE 0 END`,
      )
      .bind(
        guardId,
        bill.id,

        bill.id,
        bill.version,
        bill.id,
        params.refundMinor,
        bill.id,
        params.refundMinor,
        bill.id,
        bill.id,
        waiveMinor,
      ),
    params.db
      .prepare(
        `INSERT INTO command_receipts (command_key, scope, request_hash, result_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(params.commandKey, `bill.${params.kind}`, requestHash, resultJson, nowIso),
    params.db
      .prepare(
        `INSERT INTO settlements (
           id, bill_id, kind, signed_bill_minor, bill_currency_code, source,
           verification_status, related_settlement_id, command_key, note, occurred_at, created_at
         ) VALUES (?, ?, ?, ?, ?, 'manual_verified', 'verified', ?, ?, ?, ?, ?)`,
      )
      .bind(
        settlementId,
        bill.id,
        params.kind,
        -params.refundMinor,
        bill.currency_code,
        original.id,
        params.commandKey,
        reason,
        nowIso,
        nowIso,
      ),
    params.db
      .prepare(
        `INSERT INTO cash_allocations (
           id, settlement_id, account_id, signed_account_minor, account_currency_code,
           fee_minor, base_cost_minor, base_cost_currency_code, exchange_rate_text,
           exchange_rate_source, reconciled_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
      )
      .bind(
        `ca_${crypto.randomUUID().slice(0, 8)}`,
        settlementId,
        account ? account.id : null,
        resolvedAccountMinor !== null ? sign * resolvedAccountMinor : null,
        account ? account.currency_code : null,
        fee,
        reverseCost,
        reverseCost !== null ? "CNY" : null,
        account ? nowIso : null,
        nowIso,
      ),
    ...extraStmts,
    params.db
      .prepare(
        `UPDATE bills
         SET adjustment_minor = ?,
             final_amount_minor = ?,
             net_settled_minor = ?,
             remaining_minor = ?,
             status = ?,
             version = version + 1,
             updated_at = ?
         WHERE id = ?`,
      )
      .bind(
        nextAdjustment,
        balanceCheck.value.finalMinor,
        balanceCheck.value.netSettledMinor,
        balanceCheck.value.remainingMinor,
        balanceCheck.value.status,
        nowIso,
        bill.id,
      ),
    ...prepareBatchStatusSyncStatement(params.db, bill.batch_id, nowIso),
    prepareOutboxStatement(params.db, {
      eventKey: `bill.${params.kind}:${settlementId}`,
      eventType: params.kind === "refund" ? "bill.refunded" : "bill.corrected",
      targetType: bill.batch_id ? "bill_batch" : "bill",
      targetId: bill.batch_id ?? bill.id,
      payload: {
        billId: bill.id,
        settlementId,
        adjustmentId,
        billStatus: balanceCheck.value.status,
      },
      nowIso,
    }),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: `bill.${params.kind}`,
      entityType: "bill",
      entityId: bill.id,
      summary: `${params.kind === "refund" ? "真实退款" : "纠错冲销"} ${params.refundMinor} ${bill.currency_code}${waiveMinor > 0 ? ` 并减免 ${waiveMinor}` : ""}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ];

  if (params.__injectFault) {
    statements.push(
      params.db
        .prepare(`INSERT INTO _d1_guards (id, must_be_one) VALUES (?, 0)`)
        .bind(`fault_${guardId}`),
    );
  }
  statements.push(params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId));

  try {
    await params.db.batch(statements);
  } catch (err) {
    if (params.__injectFault) {
      return {
        ok: false,
        code: "INTERNAL_ERROR",
        message: "模拟复合调整退款故障，整批已原子回滚。",
      };
    }
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("check") || msg.includes("unique") || msg.includes("constraint")) {
      return { ok: false, code: "CONFLICT", message: "账单状态冲突或超出可退/可冲销额度。" };
    }
    throw err;
  }

  return { ok: true, settlementId, adjustmentId, replayed: false };
}

/**
 * Void a bill cleanly (D68, D138, D257, AC-H04).
 * Refuses to void if net_settled_minor > 0 or pending claim exists.
 */
export async function voidBill(params: {
  db: D1Database;
  billId: string;
  reason: string;
  expectedBillVersion?: number;
  commandKey: string;
  requestId: string;
}): Promise<
  | { ok: true; replayed: boolean }
  | {
      ok: false;
      code: "BAD_INPUT" | "NOT_FOUND" | "CONFLICT" | "UNPROCESSABLE_ENTITY";
      message: string;
    }
> {
  const reason = params.reason.trim();
  if (reason.length < 1 || reason.length > 200) {
    return { ok: false, code: "BAD_INPUT", message: "作废账单须填写 1–200 字理由。" };
  }

  const requestHash = await sha256Hex(
    JSON.stringify({ billId: params.billId, reason }),
  );
  const receipt = await checkReceipt(
    params.db,
    params.commandKey,
    "bill.void",
    requestHash,
  );
  if (receipt.status === "conflict") {
    return { ok: false, code: "CONFLICT", message: "幂等键冲突。" };
  }
  if (receipt.status === "replay") {
    return { ok: true, replayed: true };
  }

  const bill = await params.db
    .prepare(
      `SELECT b.*,
              EXISTS(SELECT 1 FROM payment_claims pc WHERE pc.bill_id = b.id AND pc.status = 'pending') AS has_pending_claim
       FROM bills b WHERE b.id = ? LIMIT 1`,
    )
    .bind(params.billId)
    .first<BillDbRow>();

  if (!bill) return { ok: false, code: "NOT_FOUND", message: "账单不存在。" };
  if (bill.status === "voided") {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "账单已作废。" };
  }
  if (bill.net_settled_minor > 0) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: "已有有效收付款记录的账单作废前必须先办理退款或纠错冲销结清资金影响。",
    };
  }
  if (bill.has_pending_claim === 1) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: "请先处理该账单的待审核付款申报后再作废。",
    };
  }

  const nowIso = new Date().toISOString();
  const guardId = crypto.randomUUID();
  try {
    await params.db.batch([
      params.db
        .prepare(
          `INSERT INTO _d1_guards (id, must_be_one)
           SELECT ?, CASE
             WHEN (SELECT status FROM bills WHERE id = ?) <> 'voided'
              AND (SELECT net_settled_minor FROM bills WHERE id = ?) = 0
              AND (SELECT version FROM bills WHERE id = ?) = ?
              AND NOT EXISTS (SELECT 1 FROM payment_claims WHERE bill_id = ? AND status = 'pending')
             THEN 1 ELSE 0 END`,
        )
        .bind(
          guardId,
          bill.id,
          bill.id,

          bill.id,
          bill.version,
          bill.id,
        ),
      params.db
        .prepare(
          `INSERT INTO command_receipts (command_key, scope, request_hash, result_json, created_at)
           VALUES (?, 'bill.void', ?, '{}', ?)`,
        )
        .bind(params.commandKey, requestHash, nowIso),
      params.db
        .prepare(
          `UPDATE bills
           SET status = 'voided', remaining_minor = 0, void_reason = ?, voided_at = ?,
               version = version + 1, updated_at = ?
           WHERE id = ?`,
        )
        .bind(reason, nowIso, nowIso, bill.id),
      ...prepareBatchStatusSyncStatement(params.db, bill.batch_id, nowIso),
      prepareOutboxStatement(params.db, {
        eventKey: `bill.void:${bill.id}`,
        eventType: "bill.voided",
        targetType: bill.batch_id ? "bill_batch" : "bill",
        targetId: bill.batch_id ?? bill.id,
        payload: { billId: bill.id, reason },
        nowIso,
      }),
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: "bill.void",
        entityType: "bill",
        entityId: bill.id,
        summary: `作废账单 ${bill.title_snapshot}：${reason}`,
        requestId: params.requestId,
        createdAt: nowIso,
      }),
      params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("check") || msg.includes("unique") || msg.includes("constraint")) {
      return { ok: false, code: "CONFLICT", message: "作废账单发生并发冲突或尚存资金记录。" };
    }
    throw err;
  }

  return { ok: true, replayed: false };
}
