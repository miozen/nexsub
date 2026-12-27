import { sha256Hex } from "../../../domain/auth/password";
import {
  computeBillBalances,
  validateNonNegativeMinor,
} from "../../../domain/bills/accounting";
import { MAX_SAFE_MINOR_AMOUNT } from "../../../domain/subscriptions/rules";
import type {
  BulkConfirmResult,
  BulkConfirmResultItem,
  SettlementSource,
  VerificationStatus,
} from "../../../shared/api";
import { prepareAuditStatement } from "../audit";
import { readAccountConsumptionCost } from "../weightedRates";
import {
  checkReceipt,
  ledgerSignForBillDirection,
  prepareBatchStatusSyncStatement,
  prepareOutboxStatement,
  verificationForSource,
  type AccountRow,
  type BillDbRow,
} from "./shared";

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
