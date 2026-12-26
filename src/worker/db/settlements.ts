import { sha256Hex } from "../../domain/auth/password";
import {
  computeBillBalances,
  validateNonNegativeMinor,
  validateSignedMinor,
} from "../../domain/bills/accounting";
import { MAX_SAFE_MINOR_AMOUNT } from "../../domain/subscriptions/rules";
import type {
  BillAdjustmentItem,
  BillDetailData,
  BulkConfirmResult,
  BulkConfirmResultItem,
  PaymentClaimItem,
  SettlementItem,
  SettlementSource,
  VerificationStatus,
} from "../../shared/api";
import { prepareAuditStatement } from "./audit";
import { mapBillRow } from "./bills";
import { readAccountConsumptionCost, readAccountWeightedState } from "./weightedRates";

interface BillDbRow {
  id: string;
  direction: "payable" | "receivable";
  subject_type: "subscription" | "membership";
  subject_id: string;
  car_id: string | null;
  batch_id: string | null;
  occurrence_key: string;
  title_snapshot: string;
  subject_name_snapshot: string;
  currency_code: string;
  original_amount_minor: number;
  adjustment_minor: number;
  final_amount_minor: number;
  net_settled_minor: number;
  remaining_minor: number;
  service_start_date: string;
  service_end_date: string | null;
  issue_date: string;
  due_date: string;
  timezone_snapshot: string;
  status: "pending" | "settled" | "voided";
  leave_conflict: number;
  void_reason: string | null;
  has_pending_claim: number;
  version: number;
  created_at: string;
}

interface AccountRow {
  id: string;
  name: string;
  currency_code: string;
  balance_enabled: number;
  account_kind: string;
  is_active: number;
  version: number;
}

async function checkReceipt(
  db: D1Database,
  commandKey: string,
  scope: string,
  requestHash: string,
): Promise<
  | { status: "new" }
  | { status: "replay"; resultJson: string }
  | { status: "conflict" }
> {
  const row = await db
    .prepare(
      `SELECT scope, request_hash, result_json FROM command_receipts WHERE command_key = ? LIMIT 1`,
    )
    .bind(commandKey)
    .first<{ scope: string; request_hash: string; result_json: string }>();

  if (!row) return { status: "new" };
  if (row.scope !== scope || row.request_hash !== requestHash) {
    return { status: "conflict" };
  }
  return { status: "replay", resultJson: row.result_json };
}

export function prepareOutboxStatement(
  db: D1Database,
  params: {
    eventKey: string;
    eventType: string;
    targetType: string;
    targetId: string;
    payload: unknown;
    nowIso: string;
  },
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO outbox_events (
         id, event_key, event_type, target_type, target_id, payload_json,
         status, attempts, next_attempt_at, lease_until, last_error, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, NULL, ?, ?)
       ON CONFLICT(event_key) DO NOTHING`,
    )
    .bind(
      `obx_${crypto.randomUUID().slice(0, 8)}`,
      params.eventKey,
      params.eventType,
      params.targetType,
      params.targetId,
      JSON.stringify(params.payload),
      params.nowIso,
      params.nowIso,
      params.nowIso,
    );
}

export function prepareBatchStatusSyncStatement(
  db: D1Database,
  batchId: string | null,
  nowIso: string,
): D1PreparedStatement[] {
  if (!batchId) return [];
  return [
    db
      .prepare(
        `UPDATE bill_batches
         SET status = CASE
           WHEN NOT EXISTS (SELECT 1 FROM bills WHERE batch_id = ? AND status <> 'voided') THEN 'voided'
           WHEN NOT EXISTS (SELECT 1 FROM bills WHERE batch_id = ? AND status = 'pending') THEN 'settled'
           ELSE 'open'
         END,
         version = version + 1,
         updated_at = ?
         WHERE id = ?`,
      )
      .bind(batchId, batchId, nowIso, batchId),
  ];
}

function verificationForSource(source: SettlementSource): VerificationStatus {
  if (source === "manual_verified") return "verified";
  if (source === "self_reported") return "unverified";
  return "inferred";
}

function ledgerSignForBillDirection(
  direction: "payable" | "receivable",
  kind: "payment" | "refund" | "correction",
): 1 | -1 {
  if (direction === "receivable") {
    return kind === "payment" ? 1 : -1;
  }
  return kind === "payment" ? -1 : 1;
}

export async function getBillDetail(
  db: D1Database,
  billId: string,
): Promise<BillDetailData | null> {
  const billRow = await db
    .prepare(
      `SELECT b.*,
              EXISTS(SELECT 1 FROM payment_claims pc WHERE pc.bill_id = b.id AND pc.status = 'pending') AS has_pending_claim
       FROM bills b WHERE b.id = ? LIMIT 1`,
    )
    .bind(billId)
    .first<BillDbRow>();

  if (!billRow) return null;

  const [adjRows, setRows, claimRows] = await Promise.all([
    db
      .prepare(
        `SELECT * FROM bill_adjustments WHERE bill_id = ? ORDER BY created_at ASC`,
      )
      .bind(billId)
      .all<{
        id: string;
        bill_id: string;
        signed_amount_minor: number;
        kind: BillAdjustmentItem["kind"];
        reason: string;
        actor: string;
        created_at: string;
      }>(),
    db
      .prepare(
        `SELECT s.*, ca.account_id, a.name AS account_name, ca.signed_account_minor,
                ca.account_currency_code, ca.fee_minor, ca.base_cost_minor,
                ca.base_cost_currency_code, ca.exchange_rate_text, ca.reconciled_at
         FROM settlements s
         LEFT JOIN cash_allocations ca ON ca.settlement_id = s.id
         LEFT JOIN payment_accounts a ON a.id = ca.account_id
         WHERE s.bill_id = ?
         ORDER BY s.occurred_at DESC, s.created_at DESC`,
      )
      .bind(billId)
      .all<{
        id: string;
        bill_id: string;
        kind: SettlementItem["kind"];
        signed_bill_minor: number;
        bill_currency_code: string;
        source: SettlementSource;
        verification_status: VerificationStatus;
        related_settlement_id: string | null;
        note: string;
        occurred_at: string;
        account_id: string | null;
        account_name: string | null;
        signed_account_minor: number | null;
        account_currency_code: string | null;
        fee_minor: number | null;
        base_cost_minor: number | null;
        base_cost_currency_code: string | null;
        exchange_rate_text: string | null;
        reconciled_at: string | null;
      }>(),
    db
      .prepare(
        `SELECT pc.*, b.title_snapshot AS bill_title, m.display_name AS member_name
         FROM payment_claims pc
         INNER JOIN bills b ON b.id = pc.bill_id
         LEFT JOIN members m ON m.id = pc.member_id
         WHERE pc.bill_id = ?
         ORDER BY pc.created_at DESC`,
      )
      .bind(billId)
      .all<{
        id: string;
        bill_id: string;
        bill_title: string;
        member_id: string | null;
        member_name: string | null;
        claimed_amount_minor: number;
        currency_code: string;
        status: PaymentClaimItem["status"];
        source: PaymentClaimItem["source"];
        review_note: string;
        reviewed_at: string | null;
        settlement_id: string | null;
        created_at: string;
      }>(),
  ]);

  return {
    bill: mapBillRow(billRow),
    adjustments: adjRows.results.map((r) => ({
      id: r.id,
      billId: r.bill_id,
      signedAmountMinor: r.signed_amount_minor,
      kind: r.kind,
      reason: r.reason,
      actor: r.actor,
      createdAt: r.created_at,
    })),
    settlements: setRows.results.map((r) => ({
      id: r.id,
      billId: r.bill_id,
      kind: r.kind,
      signedBillMinor: r.signed_bill_minor,
      billCurrencyCode: r.bill_currency_code,
      source: r.source,
      verificationStatus: r.verification_status,
      relatedSettlementId: r.related_settlement_id,
      note: r.note,
      occurredAt: r.occurred_at,
      accountId: r.account_id,
      accountName: r.account_name,
      signedAccountMinor: r.signed_account_minor,
      accountCurrencyCode: r.account_currency_code,
      feeMinor: r.fee_minor ?? 0,
      baseCostMinor: r.base_cost_minor,
      baseCostCurrencyCode: r.base_cost_currency_code,
      exchangeRateText: r.exchange_rate_text,
      reconciledAt: r.reconciled_at,
    })),
    claims: claimRows.results.map((r) => ({
      id: r.id,
      billId: r.bill_id,
      billTitle: r.bill_title,
      memberId: r.member_id,
      memberName: r.member_name,
      claimedAmountMinor: r.claimed_amount_minor,
      currencyCode: r.currency_code,
      status: r.status,
      source: r.source,
      reviewNote: r.review_note,
      reviewedAt: r.reviewed_at,
      settlementId: r.settlement_id,
      createdAt: r.created_at,
    })),
  };
}

export async function listPendingPaymentClaims(
  db: D1Database,
): Promise<PaymentClaimItem[]> {
  const rows = await db
    .prepare(
      `SELECT pc.*, b.title_snapshot AS bill_title, m.display_name AS member_name, ti.tg_display_name AS actor_display_name, ti.tg_username AS actor_username
       FROM payment_claims pc
       INNER JOIN bills b ON b.id = pc.bill_id
       LEFT JOIN members m ON m.id = pc.member_id
       LEFT JOIN tg_identities ti ON ti.tg_user_id = pc.actor_tg_user_id
       WHERE pc.status = 'pending'
       ORDER BY pc.created_at ASC`,
    )
    .all<{
      id: string;
      bill_id: string;
      bill_title: string;
      member_id: string | null;
      member_name: string | null;
      actor_tg_user_id: string | null;
      actor_display_name: string | null;
      actor_username: string | null;
      claimed_amount_minor: number;
      currency_code: string;
      status: PaymentClaimItem["status"];
      source: PaymentClaimItem["source"];
      review_note: string;
      reviewed_at: string | null;
      settlement_id: string | null;
      created_at: string;
    }>();

  return rows.results.map((r) => ({
    id: r.id,
    billId: r.bill_id,
    billTitle: r.bill_title,
    memberId: r.member_id,
    memberName: r.member_name,
    actorTgUserId: r.actor_tg_user_id,
    actorDisplayName: r.actor_display_name,
    actorUsername: r.actor_username,
    claimedAmountMinor: r.claimed_amount_minor,
    currencyCode: r.currency_code,
    status: r.status,
    source: r.source,
    reviewNote: r.review_note,
    reviewedAt: r.reviewed_at,
    settlementId: r.settlement_id,
    createdAt: r.created_at,
  }));
}

/**
 * Record a bill payment settlement (partial or full) with atomic D1 batch across
 * command_receipts, settlements, cash_allocations, account_ledger, bills, audit, and outbox (AC-H01/H03).
 */
export async function recordBillPayment(params: {
  db: D1Database;
  billId: string;
  billMinor: number;
  source?: SettlementSource;
  accountId?: string | null;
  accountMinor?: number | null;
  feeMinor?: number;
  baseCostMinor?: number | null;
  baseCostCurrencyCode?: string | null;
  exchangeRateText?: string | null;
  note?: string;
  occurredAt?: string;
  expectedBillVersion?: number;
  commandKey: string;
  requestId: string;
  /** Integration-test hook to force batch failure after statements to prove zero partial commit. */
  __injectFault?: boolean;
}): Promise<
  | { ok: true; settlementId: string; replayed: boolean }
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
    !Number.isSafeInteger(params.billMinor) ||
    params.billMinor <= 0 ||
    params.billMinor > MAX_SAFE_MINOR_AMOUNT
  ) {
    return { ok: false, code: "BAD_INPUT", message: "付款金额必须为正整数。" };
  }
  const source: SettlementSource = params.source ?? "manual_verified";
  const feeMinor = params.feeMinor ?? 0;
  if (!validateNonNegativeMinor(feeMinor)) {
    return { ok: false, code: "BAD_INPUT", message: "手续费须为非负整数。" };
  }
  if (
    params.baseCostMinor !== undefined &&
    params.baseCostMinor !== null &&
    !validateNonNegativeMinor(params.baseCostMinor)
  ) {
    return { ok: false, code: "BAD_INPUT", message: "本位成本须为非负整数。" };
  }

  const requestHash = await sha256Hex(
    JSON.stringify({
      billId: params.billId,
      billMinor: params.billMinor,
      source,
      accountId: params.accountId ?? null,
      accountMinor: params.accountMinor ?? null,
      feeMinor,
      baseCostMinor: params.baseCostMinor ?? null,
      baseCostCurrencyCode: params.baseCostCurrencyCode ?? null,
    }),
  );

  const receipt = await checkReceipt(
    params.db,
    params.commandKey,
    "bill.payment",
    requestHash,
  );
  if (receipt.status === "conflict") {
    return { ok: false, code: "CONFLICT", message: "幂等键冲突：相同 commandKey 载荷不一致。" };
  }
  if (receipt.status === "replay") {
    const parsed = JSON.parse(receipt.resultJson) as { settlementId: string };
    return { ok: true, settlementId: parsed.settlementId, replayed: true };
  }

  const bill = await params.db
    .prepare(`SELECT * FROM bills WHERE id = ? LIMIT 1`)
    .bind(params.billId)
    .first<BillDbRow>();

  if (!bill) return { ok: false, code: "NOT_FOUND", message: "账单不存在。" };
  if (bill.status === "voided") {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "已作废账单不能记账。" };
  }
  if (
    params.expectedBillVersion !== undefined &&
    bill.version !== params.expectedBillVersion
  ) {
    return { ok: false, code: "CONFLICT", message: "账单版本已变更，请刷新重试。" };
  }
  if (bill.remaining_minor <= 0 || params.billMinor > bill.remaining_minor) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: `付款金额 (${params.billMinor}) 超出当前剩余应收/应付 (${bill.remaining_minor})。`,
    };
  }

  const balanceCheck = computeBillBalances(
    bill.original_amount_minor,
    bill.adjustment_minor ?? 0,
    bill.net_settled_minor + params.billMinor,
  );
  if (!balanceCheck.ok) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: balanceCheck.message };
  }

  const accountId = params.accountId?.trim() || null;
  let account: AccountRow | null = null;
  let resolvedAccountMinor: number | null = null;
  let resolvedAccountCurrency: string | null = null;

  if (accountId) {
    account = await params.db
      .prepare(
        `SELECT id, name, currency_code, balance_enabled, account_kind, is_active, version FROM payment_accounts WHERE id = ? LIMIT 1`,
      )
      .bind(accountId)
      .first<AccountRow>();
    if (!account) {
      return { ok: false, code: "NOT_FOUND", message: "指定资金账户不存在。" };
    }
    if (account.is_active !== 1) {
      return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "已停用账户不可用于记账。" };
    }
    resolvedAccountCurrency = account.currency_code;

    if (params.accountMinor !== undefined && params.accountMinor !== null) {
      if (
        !Number.isSafeInteger(params.accountMinor) ||
        params.accountMinor <= 0 ||
        params.accountMinor > MAX_SAFE_MINOR_AMOUNT
      ) {
        return { ok: false, code: "BAD_INPUT", message: "账户实际资金金额必须为正整数。" };
      }
      resolvedAccountMinor = params.accountMinor;
    } else if (account.currency_code === bill.currency_code) {
      resolvedAccountMinor = params.billMinor;
    } else {
      return {
        ok: false,
        code: "UNPROCESSABLE_ENTITY",
        message: `跨币种结算（账单 ${bill.currency_code} / 账户 ${account.currency_code}）须明确填写账户实际资金金额。`,
      };
    }
  }

  const nowIso = new Date().toISOString();
  const occurredAt = params.occurredAt?.trim() || nowIso;
  const settlementId = `stl_${crypto.randomUUID().slice(0, 8)}`;
  const guardId = crypto.randomUUID();
  const verification = verificationForSource(source);
  const resultJson = JSON.stringify({ settlementId });
  const sign = ledgerSignForBillDirection(bill.direction, "payment");

  // Known cash/weighted acquisition costs are authoritative; manual entry fills unknown costs.
  const knownCost = account && resolvedAccountMinor !== null
    ? account.currency_code === "CNY" ? resolvedAccountMinor
      : bill.direction === "payable" ? await readAccountConsumptionCost(params.db, account.id, resolvedAccountMinor) : null
    : bill.currency_code === "CNY" && params.baseCostMinor == null ? params.billMinor : null;
  if (params.baseCostCurrencyCode && params.baseCostCurrencyCode !== "CNY") {
    return { ok: false, code: "BAD_INPUT", message: "历史财务成本须使用人民币 CNY。" };
  }
  if (knownCost !== null && params.baseCostMinor != null && params.baseCostMinor !== knownCost) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "实付人民币成本须与实际账户金额或移动加权成本一致。" };
  }
  if (source === "inferred") {
    const eligible = await params.db.prepare(`SELECT s.id FROM subscriptions s JOIN payment_accounts a ON a.id = s.default_account_id
      WHERE s.id = ? AND s.auto_renew = 1 AND s.status = 'active' AND s.billing_mode = 'recurring'
      AND a.id = ? AND a.is_active = 1 AND a.balance_enabled = 1 AND a.account_kind <> 'gift_card'
      AND a.currency_code = ? AND (SELECT COALESCE(SUM(signed_minor),0) FROM account_ledger WHERE account_id = a.id) >= ?`)
      .bind(bill.subject_id, account?.id ?? null, bill.currency_code, params.billMinor + feeMinor).first();
    if (!eligible || bill.direction !== "payable" || knownCost === null || !account || resolvedAccountMinor !== params.billMinor) {
      return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "该订阅未满足自动付款推定条件，须人工确认。" };
    }
  }
  const resolvedBaseCostMinor = knownCost ?? params.baseCostMinor ?? null;
  const resolvedBaseCostCurrency = resolvedBaseCostMinor !== null ? "CNY" : null;
  const resolvedExchangeRateText = params.exchangeRateText?.trim() || null;
  const resolvedExchangeRateSource = knownCost !== null && account?.currency_code !== "CNY" ? "account_weighted" : resolvedExchangeRateText ? "manual" : null;
  let feeCost: number | null = null;
  if (account && feeMinor > 0) {
    if (account.currency_code === "CNY") feeCost = feeMinor;
    else if (bill.direction === "payable" && resolvedAccountMinor !== null && resolvedBaseCostMinor !== null) {
      const total = await readAccountConsumptionCost(params.db, account.id, resolvedAccountMinor + feeMinor);
      if (total !== null) feeCost = total - resolvedBaseCostMinor;
    }
  }

  const ledgerStatements: D1PreparedStatement[] = [];
  if (account && account.balance_enabled === 1 && resolvedAccountMinor !== null) {
    ledgerStatements.push(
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
          sign * resolvedAccountMinor,
          account.currency_code,
          settlementId,
          resolvedBaseCostMinor,
          resolvedBaseCostCurrency,
          params.commandKey,
          (params.note ?? bill.title_snapshot).trim().slice(0, 200),
          occurredAt,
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
    if (feeMinor > 0) {
      ledgerStatements.push(
        params.db
          .prepare(
            `INSERT INTO account_ledger (
               id, account_id, signed_minor, currency_code, kind, source_type, source_id,
               purchase_cost_minor, purchase_cost_currency_code, command_key, note, occurred_at, created_at
             ) VALUES (?, ?, ?, ?, 'fee', 'settlement', ?, ?, ?, ?, '收付款手续费', ?, ?)`,
          )
          .bind(
            `led_${crypto.randomUUID().slice(0, 8)}`,
            account.id,
            -feeMinor,
            account.currency_code,
            settlementId,
            feeCost,
            feeCost !== null ? "CNY" : null,
            params.commandKey,
            occurredAt,
            nowIso,
          ),
      );
    }
  }

  const statements: D1PreparedStatement[] = [
    ...(account ? [params.db.prepare(
      `INSERT INTO _d1_guards (id, must_be_one)
       SELECT ?, CASE WHEN (SELECT version FROM payment_accounts WHERE id = ?) = ? THEN 1 ELSE 0 END`
    ).bind(guardId + ":account", account.id, account.version),
      params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId + ":account")] : []),
    params.db
      .prepare(
        `INSERT INTO _d1_guards (id, must_be_one)
         SELECT ?, CASE
           WHEN (SELECT status FROM bills WHERE id = ?) <> 'voided'
            AND (SELECT version FROM bills WHERE id = ?) = ?
            AND (SELECT net_settled_minor FROM bills WHERE id = ?) + ? <= (SELECT final_amount_minor FROM bills WHERE id = ?)
           THEN 1 ELSE 0 END`,
      )
      .bind(
        guardId,
        bill.id,

        bill.id,
        bill.version,
        bill.id,
        params.billMinor,
        bill.id,
      ),
    params.db
      .prepare(
        `INSERT INTO command_receipts (command_key, scope, request_hash, result_json, created_at)
         VALUES (?, 'bill.payment', ?, ?, ?)`,
      )
      .bind(params.commandKey, requestHash, resultJson, nowIso),
    params.db
      .prepare(
        `INSERT INTO settlements (
           id, bill_id, kind, signed_bill_minor, bill_currency_code, source,
           verification_status, related_settlement_id, command_key, note, occurred_at, created_at
         ) VALUES (?, ?, 'payment', ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
      )
      .bind(
        settlementId,
        bill.id,
        params.billMinor,
        bill.currency_code,
        source,
        verification,
        params.commandKey,
        (params.note ?? "").trim().slice(0, 200),
        occurredAt,
        nowIso,
      ),
    params.db
      .prepare(
        `INSERT INTO cash_allocations (
           id, settlement_id, account_id, signed_account_minor, account_currency_code,
           fee_minor, base_cost_minor, base_cost_currency_code, exchange_rate_text,
           exchange_rate_source, reconciled_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        `ca_${crypto.randomUUID().slice(0, 8)}`,
        settlementId,
        account ? account.id : null,
        resolvedAccountMinor !== null ? sign * resolvedAccountMinor : null,
        resolvedAccountCurrency,
        feeMinor,
        resolvedBaseCostMinor,
        resolvedBaseCostCurrency,
        resolvedExchangeRateText,
        resolvedExchangeRateSource,
        account ? nowIso : null,
        nowIso,
      ),
    ...ledgerStatements,
    params.db
      .prepare(
        `UPDATE bills
         SET net_settled_minor = ?,
             remaining_minor = ?,
             status = ?,
             version = version + 1,
             updated_at = ?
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
      eventKey: `bill.payment:${settlementId}`,
      eventType: "bill.payment_recorded",
      targetType: bill.batch_id ? "bill_batch" : "bill",
      targetId: bill.batch_id ?? bill.id,
      payload: {
        billId: bill.id,
        settlementId,
        billStatus: balanceCheck.value.status,
        remainingMinor: balanceCheck.value.remainingMinor,
      },
      nowIso,
    }),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "bill.payment.record",
      entityType: "bill",
      entityId: bill.id,
      summary: `账单入账 ${params.billMinor} ${bill.currency_code} (${source})`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ];

  if (params.__injectFault) {
    // Deliberately trigger CHECK(must_be_one = 1) failure after all statements to prove full rollback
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
        message: "模拟事务故障触发，整批账单/资金/审计/Outbox 已原子回滚。",
      };
    }
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("unique") || msg.includes("constraint")) {
      const retryReceipt = await checkReceipt(
        params.db,
        params.commandKey,
        "bill.payment",
        requestHash,
      );
      if (retryReceipt.status === "replay") {
        const parsed = JSON.parse(retryReceipt.resultJson) as { settlementId: string };
        return { ok: true, settlementId: parsed.settlementId, replayed: true };
      }
      return { ok: false, code: "CONFLICT", message: "账单状态已变更或并发重复记账，请刷新重试。" };
    }
    if (msg.includes("check")) {
      return { ok: false, code: "CONFLICT", message: "账单状态已变更或并发重复记账，请刷新重试。" };
    }
    throw err;
  }

  return { ok: true, settlementId, replayed: false };
}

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

/**
 * Reconcile an unverified/unallocated settlement to a real payment account (AC-H02, D255).
 * Attaches account_ledger entry once without duplicating settlement or bill income.
 */
export async function reconcileSettlement(params: {
  db: D1Database;
  settlementId: string;
  accountId: string;
  accountMinor?: number | null;
  baseCostMinor?: number | null;
  baseCostCurrencyCode?: string | null;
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
  const requestHash = await sha256Hex(
    JSON.stringify({
      settlementId: params.settlementId,
      accountId: params.accountId,
      accountMinor: params.accountMinor ?? null,
      baseCostMinor: params.baseCostMinor ?? null,
    }),
  );

  const receipt = await checkReceipt(
    params.db,
    params.commandKey,
    "settlement.reconcile",
    requestHash,
  );
  if (receipt.status === "conflict") {
    return { ok: false, code: "CONFLICT", message: "幂等键冲突。" };
  }
  if (receipt.status === "replay") {
    return { ok: true, replayed: true };
  }

  const row = await params.db
    .prepare(
      `SELECT s.id, s.bill_id, s.kind, s.signed_bill_minor, s.bill_currency_code,
              s.verification_status, b.direction, b.status AS bill_status, b.version AS bill_version,
              ca.account_id AS existing_account_id, ca.signed_account_minor AS existing_amount,
              ca.base_cost_minor AS existing_cost, ca.base_cost_currency_code AS existing_cost_currency
       FROM settlements s
       INNER JOIN bills b ON b.id = s.bill_id
       INNER JOIN cash_allocations ca ON ca.settlement_id = s.id
       WHERE s.id = ? LIMIT 1`,
    )
    .bind(params.settlementId)
    .first<{
      id: string;
      bill_id: string;
      kind: "payment" | "refund" | "correction";
      signed_bill_minor: number;
      bill_currency_code: string;
      verification_status: VerificationStatus;
      direction: "payable" | "receivable";
      bill_status: string;
      bill_version: number;
      existing_account_id: string | null;
      existing_amount: number | null;
      existing_cost: number | null;
      existing_cost_currency: string | null;
    }>();

  if (!row) return { ok: false, code: "NOT_FOUND", message: "收付款记录不存在。" };
  if (row.bill_status === "voided") {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "已作废账单的收付款记录不能核实。" };
  }
  if (row.verification_status === "verified" && row.existing_account_id !== null) {
    return { ok: false, code: "CONFLICT", message: "该收付款记录已核实归属账户，不能重复入账。" };
  }

  let reversedMinor = 0;
  if (row.kind === "payment") {
    const ambiguousHistory = await params.db
      .prepare(
        `SELECT 1 AS found FROM settlements
         WHERE bill_id = ? AND kind <> 'payment' AND related_settlement_id IS NULL
           AND (SELECT COUNT(*) FROM settlements p WHERE p.bill_id = ? AND p.kind = 'payment') > 1
         LIMIT 1`,
      )
      .bind(row.bill_id, row.bill_id)
      .first();
    if (ambiguousHistory) {
      return {
        ok: false,
        code: "UNPROCESSABLE_ENTITY",
        message: "历史冲销或退款缺少原付款关联，请先人工核查后再核实。",
      };
    }
    const revRow = await params.db
      .prepare(
        `SELECT COALESCE(SUM(-r.signed_bill_minor), 0) AS reversed
         FROM settlements r
         WHERE r.related_settlement_id = ?
            OR (r.bill_id = ? AND r.kind <> 'payment' AND r.related_settlement_id IS NULL
                AND (SELECT COUNT(*) FROM settlements p WHERE p.bill_id = ? AND p.kind = 'payment') = 1)`,
      )
      .bind(row.id, row.bill_id, row.bill_id)
      .first<{ reversed: number }>();
    reversedMinor = Math.max(0, revRow?.reversed ?? 0);
  }

  const absBillMinor = Math.abs(row.signed_bill_minor);
  const effectiveBillMinor =
    row.kind === "payment" ? Math.max(0, absBillMinor - reversedMinor) : absBillMinor;
  if (row.kind === "payment" && effectiveBillMinor <= 0) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: "该收付款记录已全额冲销或退款，无法核实入账。",
    };
  }

  const account = await params.db
    .prepare(
      `SELECT id, name, currency_code, balance_enabled, account_kind, is_active, version FROM payment_accounts WHERE id = ? LIMIT 1`,
    )
    .bind(params.accountId)
    .first<AccountRow>();
  if (!account) return { ok: false, code: "NOT_FOUND", message: "目标账户不存在。" };

  let resolvedAccountMinor: number;
  if (params.accountMinor !== undefined && params.accountMinor !== null) {
    if (!Number.isSafeInteger(params.accountMinor) || params.accountMinor <= 0) {
      return { ok: false, code: "BAD_INPUT", message: "账户金额必须为正整数。" };
    }
    if (
      row.kind === "payment" &&
      account.currency_code === row.bill_currency_code &&
      params.accountMinor > effectiveBillMinor
    ) {
      return {
        ok: false,
        code: "UNPROCESSABLE_ENTITY",
        message: "核实金额不能超过当前有效未冲销金额。",
      };
    }
    resolvedAccountMinor = params.accountMinor;
  } else if (account.currency_code === row.bill_currency_code) {
    resolvedAccountMinor = effectiveBillMinor;
  } else {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: "跨币种核实须指定账户实际资金金额。",
    };
  }

  if (row.existing_account_id && (row.existing_account_id !== account.id || Math.abs(row.existing_amount ?? 0) !== resolvedAccountMinor)) {
    return { ok: false, code: "CONFLICT", message: "原款已关联资金，金额或账户不同须先冲销原记录再重新登记。" };
  }
  if (params.baseCostCurrencyCode && params.baseCostCurrencyCode !== "CNY") return { ok: false, code: "BAD_INPUT", message: "历史人民币成本必须为 CNY。" };
  if (params.baseCostMinor != null && !validateNonNegativeMinor(params.baseCostMinor)) {
    return { ok: false, code: "BAD_INPUT", message: "历史人民币成本必须为非负整数。" };
  }
  const knownReconciliationCost =
    row.existing_cost_currency === "CNY" && row.existing_cost !== null
      ? row.existing_cost
      : account.currency_code === "CNY"
        ? resolvedAccountMinor
        : (row.direction === "payable" && row.kind === "payment") ||
            (row.direction === "receivable" && row.kind === "refund")
          ? await readAccountConsumptionCost(params.db, account.id, resolvedAccountMinor)
          : null;
  if (
    knownReconciliationCost !== null &&
    params.baseCostMinor != null &&
    params.baseCostMinor !== knownReconciliationCost
  ) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: "已确定人民币成本或外币加权成本，不能手工覆盖。",
    };
  }
  const reconciliationCost = knownReconciliationCost ?? params.baseCostMinor ?? null;
  const reconciliationCurrency = reconciliationCost !== null ? "CNY" : null;
  const sign = ledgerSignForBillDirection(row.direction, row.kind);
  const nowIso = new Date().toISOString();
  const guardId = crypto.randomUUID();
  const ledgerKind =
    row.kind === "payment"
      ? "bill_payment"
      : row.kind === "refund"
        ? "bill_refund"
        : "bill_correction";

  const ledgerStmts: D1PreparedStatement[] = [];
  if (account.balance_enabled === 1 && row.existing_account_id === null) {
    ledgerStmts.push(
      params.db
        .prepare(
          `INSERT INTO account_ledger (
             id, account_id, signed_minor, currency_code, kind, source_type, source_id,
             purchase_cost_minor, purchase_cost_currency_code, command_key, note, occurred_at, created_at
           ) VALUES (?, ?, ?, ?, ?, 'settlement', ?, ?, ?, ?, '核实关联原收付款记录', ?, ?)`,
        )
        .bind(
          `led_${crypto.randomUUID().slice(0, 8)}`,
          account.id,
          sign * resolvedAccountMinor,
          account.currency_code,
          ledgerKind,
          row.id,
          reconciliationCost,
          reconciliationCurrency,
          params.commandKey,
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
             WHEN (SELECT verification_status FROM settlements WHERE id = ?) = ?
              AND (SELECT account_id FROM cash_allocations WHERE settlement_id = ?) IS ?
              AND (SELECT version FROM payment_accounts WHERE id = ?) = ?
              AND (SELECT status FROM bills WHERE id = ?) <> 'voided'
              AND (SELECT version FROM bills WHERE id = ?) = ?
              AND (
                ? <> 'payment'
                OR COALESCE((
                  SELECT SUM(-r.signed_bill_minor)
                  FROM settlements r
                  WHERE r.related_settlement_id = ?
                     OR (r.bill_id = ? AND r.kind <> 'payment' AND r.related_settlement_id IS NULL
                         AND (SELECT COUNT(*) FROM settlements p WHERE p.bill_id = ? AND p.kind = 'payment') = 1)
                ), 0) = ?
              )
             THEN 1 ELSE 0 END`,
        )
        .bind(
          guardId,
          row.id,
          row.verification_status,
          row.id,
          row.existing_account_id,
          account.id,
          account.version,
          row.bill_id,
          row.bill_id,
          row.bill_version,
          row.kind,
          row.id,
          row.bill_id,
          row.bill_id,
          reversedMinor,
        ),
      params.db
        .prepare(
          `INSERT INTO command_receipts (command_key, scope, request_hash, result_json, created_at)
           VALUES (?, 'settlement.reconcile', ?, '{}', ?)`,
        )
        .bind(params.commandKey, requestHash, nowIso),
      params.db
        .prepare(
          `UPDATE settlements SET verification_status = 'verified' WHERE id = ?`,
        )
        .bind(row.id),
      params.db
        .prepare(
          `UPDATE bills SET version = version + 1, updated_at = ? WHERE id = ?`,
        )
        .bind(nowIso, row.bill_id),
      params.db
        .prepare(
          `UPDATE cash_allocations
           SET account_id = ?,
               signed_account_minor = ?,
               account_currency_code = ?,
               base_cost_minor = COALESCE(?, base_cost_minor),
               base_cost_currency_code = COALESCE(?, base_cost_currency_code),
               reconciled_at = ?
           WHERE settlement_id = ?`,
        )
        .bind(
          account.id,
          sign * resolvedAccountMinor,
          account.currency_code,
          reconciliationCost,
          reconciliationCurrency,
          nowIso,
          row.id,
        ),
      ...ledgerStmts,
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: "settlement.reconcile",
        entityType: "settlement",
        entityId: row.id,
        summary: `核实并关联账户 ${account.name}（不重复计入账单收入）`,
        requestId: params.requestId,
        createdAt: nowIso,
      }),
      params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("check") || msg.includes("unique") || msg.includes("constraint")) {
      return { ok: false, code: "CONFLICT", message: "该记录已被核实或并发冲突。" };
    }
    throw err;
  }

  return { ok: true, replayed: false };
}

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

/**
 * Bulk-confirm bills sequentially per bill atomically and return item-level outcomes (D71, AC-06).
 */
export async function bulkConfirmBills(params: {
  db: D1Database;
  items: Array<{
    billId: string;
    commandKey: string;
    accountId?: string | null;
    source?: SettlementSource;
  }>;
  requestId: string;
}): Promise<BulkConfirmResult> {
  const results: BulkConfirmResultItem[] = [];
  let succeeded = 0;
  let failed = 0;

  for (const item of params.items) {
    const existingReceipt = await params.db
      .prepare(
        `SELECT scope, result_json FROM command_receipts WHERE command_key = ? LIMIT 1`,
      )
      .bind(item.commandKey)
      .first<{ scope: string; result_json: string }>();

    if (existingReceipt) {
      if (existingReceipt.scope === "bill.payment") {
        try {
          const parsed = JSON.parse(existingReceipt.result_json) as {
            settlementId?: string;
          };
          if (parsed.settlementId) {
            const existingSettlement = await params.db
              .prepare(
                `SELECT s.bill_id, s.source, ca.account_id
                 FROM settlements s
                 LEFT JOIN cash_allocations ca ON ca.settlement_id = s.id
                 WHERE s.id = ? LIMIT 1`,
              )
              .bind(parsed.settlementId)
              .first<{ bill_id: string; source: string; account_id: string | null }>();
            const expectedSource = item.source ?? "manual_verified";
            const expectedAccountId = item.accountId ?? null;
            if (
              existingSettlement?.bill_id === item.billId &&
              existingSettlement.source === expectedSource &&
              (existingSettlement.account_id ?? null) === expectedAccountId
            ) {
              succeeded += 1;
              results.push({ billId: item.billId, ok: true });
              continue;
            }
          }
        } catch {
          // Fall through to conflict if receipt payload cannot match this bill
        }
      }
      failed += 1;
      results.push({
        billId: item.billId,
        ok: false,
        code: "CONFLICT",
        message: "幂等键冲突：相同 commandKey 已被用于其他账单或指令。",
      });
      continue;
    }

    const bill = await params.db
      .prepare(`SELECT id, remaining_minor FROM bills WHERE id = ? LIMIT 1`)
      .bind(item.billId)
      .first<{ id: string; remaining_minor: number }>();

    if (!bill) {
      failed += 1;
      results.push({
        billId: item.billId,
        ok: false,
        code: "NOT_FOUND",
        message: "账单不存在。",
      });
      continue;
    }
    if (bill.remaining_minor <= 0) {
      failed += 1;
      results.push({
        billId: item.billId,
        ok: false,
        code: "UNPROCESSABLE_ENTITY",
        message: "账单已结清或无剩余待付。",
      });
      continue;
    }

    const res = await recordBillPayment({
      db: params.db,
      billId: item.billId,
      billMinor: bill.remaining_minor,
      source: item.source ?? "manual_verified",
      accountId: item.accountId ?? null,
      commandKey: item.commandKey,
      requestId: params.requestId,
    });

    if (res.ok) {
      succeeded += 1;
      results.push({ billId: item.billId, ok: true });
    } else {
      failed += 1;
      results.push({
        billId: item.billId,
        ok: false,
        code: res.code,
        message: res.message,
      });
    }
  }

  return {
    total: params.items.length,
    succeeded,
    failed,
    results,
  };
}
