import { sha256Hex } from "../../domain/auth/password";
import {
  computeAccountForecast,
  type AccountForecastResult,
  type ForecastOutflowItem,
} from "../../domain/accounts/forecast";
import { validateNonNegativeMinor } from "../../domain/bills/accounting";
import {
  addDays,
  getLocalDateInTimezone,
  planDueRecurringPeriods,
  type CycleUnit,
} from "../../domain/cycles/calendar";
import { MAX_SAFE_MINOR_AMOUNT } from "../../domain/subscriptions/rules";
import type {
  AccountKind,
  AccountLedgerItem,
  ChannelKind,
  PaymentAccountItem,
  PaymentChannelItem,
  QrAssetItem,
} from "../../shared/api";
import { prepareAuditStatement } from "./audit";
import { readPreferences } from "./settings";
import { readAccountConsumptionCost } from "./weightedRates";

const MAX_QR_BYTES = 2 * 1024 * 1024;

function isValidChannelKind(k: string): k is ChannelKind {
  return (
    k === "wechat" ||
    k === "alipay" ||
    k === "bank_card" ||
    k === "gift_card" ||
    k === "general"
  );
}

function isValidAccountKind(k: string): k is AccountKind {
  return (
    k === "bank_card" ||
    k === "wallet" ||
    k === "gift_card" ||
    k === "other"
  );
}

export async function listChannels(db: D1Database): Promise<PaymentChannelItem[]> {
  const rows = await db
    .prepare(`SELECT * FROM payment_channels ORDER BY is_active DESC, name ASC`)
    .all<{
      id: string;
      name: string;
      kind: ChannelKind;
      is_active: number;
      notes: string;
      version: number;
      created_at: string;
      updated_at: string;
    }>();

  return rows.results.map((r) => ({
    id: r.id,
    name: r.name,
    kind: r.kind,
    isActive: r.is_active === 1,
    notes: r.notes,
    version: r.version,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

export async function createChannel(params: {
  db: D1Database;
  name: string;
  kind?: string;
  notes?: string;
  requestId: string;
}): Promise<
  | { ok: true; channelId: string }
  | { ok: false; code: "BAD_INPUT"; message: string }
> {
  const name = params.name.trim();
  if (name.length < 1 || name.length > 60) {
    return { ok: false, code: "BAD_INPUT", message: "渠道名称长度须为 1–60 个字符。" };
  }
  const kind = params.kind ?? "general";
  if (!isValidChannelKind(kind)) {
    return { ok: false, code: "BAD_INPUT", message: "无效的渠道类型。" };
  }

  const channelId = `ch_${crypto.randomUUID().slice(0, 8)}`;
  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db
      .prepare(
        `INSERT INTO payment_channels (id, name, kind, is_active, notes, version, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, 1, ?, ?)`,
      )
      .bind(channelId, name, kind, (params.notes ?? "").trim().slice(0, 300), nowIso, nowIso),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "channel.create",
      entityType: "payment_channel",
      entityId: channelId,
      summary: `创建支付渠道：${name}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
  return { ok: true, channelId };
}

export async function updateChannel(params: {
  db: D1Database;
  id: string;
  expectedVersion: number;
  name?: string;
  kind?: string;
  isActive?: boolean;
  notes?: string;
  requestId: string;
}): Promise<
  | { ok: true }
  | { ok: false; code: "BAD_INPUT" | "NOT_FOUND" | "CONFLICT"; message: string }
> {
  const existing = await params.db
    .prepare(`SELECT * FROM payment_channels WHERE id = ? LIMIT 1`)
    .bind(params.id)
    .first<{
      id: string;
      name: string;
      kind: ChannelKind;
      is_active: number;
      notes: string;
      version: number;
    }>();
  if (!existing) return { ok: false, code: "NOT_FOUND", message: "支付渠道不存在。" };
  if (existing.version !== params.expectedVersion) {
    return { ok: false, code: "CONFLICT", message: "支付渠道版本冲突，请刷新重试。" };
  }

  const name = params.name !== undefined ? params.name.trim() : existing.name;
  if (name.length < 1 || name.length > 60) {
    return { ok: false, code: "BAD_INPUT", message: "渠道名称长度须为 1–60 个字符。" };
  }
  const kind = params.kind ?? existing.kind;
  if (!isValidChannelKind(kind)) {
    return { ok: false, code: "BAD_INPUT", message: "无效的渠道类型。" };
  }
  const isActive =
    params.isActive !== undefined ? (params.isActive ? 1 : 0) : existing.is_active;
  const notes =
    params.notes !== undefined ? params.notes.trim().slice(0, 300) : existing.notes;

  const nowIso = new Date().toISOString();
  const res = await params.db
    .prepare(
      `UPDATE payment_channels
       SET name = ?, kind = ?, is_active = ?, notes = ?, version = version + 1, updated_at = ?
       WHERE id = ? AND version = ?`,
    )
    .bind(name, kind, isActive, notes, nowIso, params.id, params.expectedVersion)
    .run();

  if ((res.meta.changes ?? 0) !== 1) {
    return { ok: false, code: "CONFLICT", message: "支付渠道版本冲突。" };
  }
  return { ok: true };
}

export async function listAccounts(db: D1Database, accountId?: string): Promise<PaymentAccountItem[]> {
  const rows = await db
    .prepare(
      `SELECT a.*,
              c.name AS channel_name,
              (SELECT COALESCE(SUM(l.signed_minor), 0) FROM account_ledger l WHERE l.account_id = a.id) AS ledger_sum,
              init_l.signed_minor AS initial_balance_minor,
              init_l.purchase_cost_minor AS initial_purchase_cost_minor,
              init_l.purchase_cost_currency_code AS initial_purchase_cost_currency_code
       FROM payment_accounts a
       LEFT JOIN payment_channels c ON c.id = a.channel_id
       LEFT JOIN account_ledger init_l
         ON init_l.account_id = a.id AND init_l.kind = 'initial'
       WHERE (? IS NULL OR a.id = ?)
       ORDER BY a.is_active DESC, a.name ASC`,
    )
    .bind(accountId ?? null, accountId ?? null)
    .all<{
      id: string;
      channel_id: string | null;
      channel_name: string | null;
      name: string;
      account_kind: AccountKind;
      currency_code: string;
      balance_enabled: number;
      safety_margin_minor: number;
      low_balance_remind_days_override: number | null;
      is_active: number;
      notes: string;
      version: number;
      created_at: string;
      updated_at: string;
      ledger_sum: number;
      initial_balance_minor: number | null;
      initial_purchase_cost_minor: number | null;
      initial_purchase_cost_currency_code: string | null;
    }>();

  return rows.results.map((r) => ({
    id: r.id,
    channelId: r.channel_id,
    channelName: r.channel_name,
    name: r.name,
    accountKind: r.account_kind,
    currencyCode: r.currency_code,
    balanceEnabled: r.balance_enabled === 1,
    // AC-L02 / D277: never fabricate a balance when balance_enabled is off
    currentBalanceMinor: r.balance_enabled === 1 ? r.ledger_sum : null,
    initialBalanceMinor: r.initial_balance_minor,
    initialPurchaseCostMinor: r.initial_purchase_cost_minor,
    initialPurchaseCostCurrencyCode: r.initial_purchase_cost_currency_code,
    safetyMarginMinor: r.safety_margin_minor,
    lowBalanceRemindDaysOverride: r.low_balance_remind_days_override,
    isActive: r.is_active === 1,
    notes: r.notes,
    version: r.version,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

export async function createAccount(params: {
  db: D1Database;
  channelId?: string | null;
  name: string;
  accountKind: string;
  currencyCode: string;
  balanceEnabled: boolean;
  initialBalanceMinor?: number;
  initialPurchaseCostMinor?: number | null;
  initialPurchaseCostCurrencyCode?: string | null;
  safetyMarginMinor?: number;
  lowBalanceRemindDaysOverride?: number | null;
  notes?: string;
  requestId: string;
}): Promise<
  | { ok: true; accountId: string }
  | { ok: false; code: "BAD_INPUT" | "UNPROCESSABLE_ENTITY"; message: string }
> {
  const name = params.name.trim();
  if (name.length < 1 || name.length > 60) {
    return { ok: false, code: "BAD_INPUT", message: "账户名称长度须为 1–60 个字符。" };
  }
  if (!isValidAccountKind(params.accountKind)) {
    return { ok: false, code: "BAD_INPUT", message: "无效的账户类型。" };
  }
  const currencyCode = params.currencyCode.trim().toUpperCase();
  const curRow = await params.db
    .prepare(`SELECT code FROM reference_currencies WHERE code = ? LIMIT 1`)
    .bind(currencyCode)
    .first<{ code: string }>();
  if (!curRow) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: `币种 ${currencyCode} 不存在。` };
  }

  const safetyMarginMinor = params.safetyMarginMinor ?? 0;
  if (!validateNonNegativeMinor(safetyMarginMinor)) {
    return { ok: false, code: "BAD_INPUT", message: "安全余量必须为非负整数。" };
  }

  const initialBalanceMinor = params.initialBalanceMinor ?? 0;
  if (
    !Number.isSafeInteger(initialBalanceMinor) ||
    Math.abs(initialBalanceMinor) > MAX_SAFE_MINOR_AMOUNT
  ) {
    return { ok: false, code: "BAD_INPUT", message: "初始余额超出允许整数范围。" };
  }

  const channelId = params.channelId?.trim() || null;
  if (channelId) {
    const ch = await params.db
      .prepare(`SELECT id FROM payment_channels WHERE id = ? LIMIT 1`)
      .bind(channelId)
      .first<{ id: string }>();
    if (!ch) {
      return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "关联支付渠道不存在。" };
    }
  }

  const prefs = await readPreferences(params.db);
  const baseCurrency = (prefs.baseCurrency || "CNY").toUpperCase();

  let initCostMinor: number | null = null;
  let initCostCurrency: string | null = null;
  if (params.balanceEnabled && initialBalanceMinor > 0 && currencyCode !== baseCurrency) {
    if (
      params.initialPurchaseCostMinor !== undefined &&
      params.initialPurchaseCostMinor !== null
    ) {
      if (
        !Number.isSafeInteger(params.initialPurchaseCostMinor) ||
        params.initialPurchaseCostMinor <= 0 ||
        params.initialPurchaseCostMinor > MAX_SAFE_MINOR_AMOUNT
      ) {
        return {
          ok: false,
          code: "BAD_INPUT",
          message: `期初实付 ${baseCurrency} 金额必须为大于 0 的整数。`,
        };
      }
      const requestedCostCurrency = (
        params.initialPurchaseCostCurrencyCode?.trim() || baseCurrency
      ).toUpperCase();
      if (requestedCostCurrency !== baseCurrency) {
        return {
          ok: false,
          code: "BAD_INPUT",
          message: `期初实付金额币种须为系统本位币 ${baseCurrency}。`,
        };
      }
      initCostMinor = params.initialPurchaseCostMinor;
      initCostCurrency = baseCurrency;
    } else {
      return {
        ok: false,
        code: "BAD_INPUT",
        message: `外币账户期初余额大于 0 时，必须填写实付 ${baseCurrency} 金额。`,
      };
    }
  }

  const accountId = `acct_${crypto.randomUUID().slice(0, 8)}`;
  const nowIso = new Date().toISOString();
  const statements: D1PreparedStatement[] = [
    params.db
      .prepare(
        `INSERT INTO payment_accounts (
           id, channel_id, name, account_kind, currency_code, balance_enabled,
           safety_margin_minor, low_balance_remind_days_override, is_active,
           notes, version, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 1, ?, ?)`,
      )
      .bind(
        accountId,
        channelId,
        name,
        params.accountKind,
        currencyCode,
        params.balanceEnabled ? 1 : 0,
        safetyMarginMinor,
        params.lowBalanceRemindDaysOverride ?? null,
        (params.notes ?? "").trim().slice(0, 300),
        nowIso,
        nowIso,
      ),
  ];

  if (params.balanceEnabled && initialBalanceMinor !== 0) {
    statements.push(
      params.db
        .prepare(
          `INSERT INTO account_ledger (
             id, account_id, signed_minor, currency_code, kind, source_type, source_id,
             purchase_cost_minor, purchase_cost_currency_code, command_key, note, occurred_at, created_at
           ) VALUES (?, ?, ?, ?, 'initial', 'account_init', ?, ?, ?, ?, '账户初始余额', ?, ?)`,
        )
        .bind(
          `led_${crypto.randomUUID().slice(0, 8)}`,
          accountId,
          initialBalanceMinor,
          currencyCode,
          accountId,
          initCostMinor,
          initCostCurrency,
          `init:${accountId}`,
          nowIso,
          nowIso,
        ),
    );
  }

  statements.push(
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "account.create",
      entityType: "payment_account",
      entityId: accountId,
      summary: `创建支付账户：${name} (${currencyCode})`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  );

  await params.db.batch(statements);
  return { ok: true, accountId };
}

export async function updateAccount(params: {
  db: D1Database;
  id: string;
  expectedVersion: number;
  name?: string;
  accountKind?: string;
  balanceEnabled?: boolean;
  safetyMarginMinor?: number;
  initialPurchaseCostMinor?: number | null;
  initialPurchaseCostCurrencyCode?: string | null;
  isActive?: boolean;
  notes?: string;
  requestId: string;
}): Promise<
  | { ok: true }
  | {
      ok: false;
      code: "BAD_INPUT" | "NOT_FOUND" | "CONFLICT" | "UNPROCESSABLE_ENTITY";
      message: string;
    }
> {
  const existing = await params.db
    .prepare(
      `SELECT id, name, account_kind, currency_code, balance_enabled, safety_margin_minor, is_active, notes, version
       FROM payment_accounts WHERE id = ? LIMIT 1`,
    )
    .bind(params.id)
    .first<{
      id: string;
      name: string;
      account_kind: AccountKind;
      currency_code: string;
      balance_enabled: number;
      safety_margin_minor: number;
      is_active: number;
      notes: string;
      version: number;
    }>();

  if (!existing) {
    return { ok: false, code: "NOT_FOUND", message: "账户不存在。" };
  }
  if (existing.version !== params.expectedVersion) {
    return { ok: false, code: "CONFLICT", message: "账户版本冲突，请刷新重试。" };
  }

  const name = params.name !== undefined ? params.name.trim() : existing.name;
  if (name.length < 1 || name.length > 60) {
    return { ok: false, code: "BAD_INPUT", message: "账户名称长度须为 1–60 个字符。" };
  }
  const accountKind = params.accountKind ?? existing.account_kind;
  if (!isValidAccountKind(accountKind)) {
    return { ok: false, code: "BAD_INPUT", message: "无效的账户类型。" };
  }
  const safetyMarginMinor = params.safetyMarginMinor ?? existing.safety_margin_minor;
  if (!validateNonNegativeMinor(safetyMarginMinor)) {
    return { ok: false, code: "BAD_INPUT", message: "安全余量必须为非负整数。" };
  }
  const balanceEnabled =
    params.balanceEnabled !== undefined ? (params.balanceEnabled ? 1 : 0) : existing.balance_enabled;
  const isActive =
    params.isActive !== undefined ? (params.isActive ? 1 : 0) : existing.is_active;
  const notes =
    params.notes !== undefined ? params.notes.trim().slice(0, 300) : existing.notes;

  let initialLedgerIdToUpdate: string | null = null;
  let updatedInitCostMinor: number | null = null;
  let updatedInitCostCurrency: string | null = null;

  if (params.initialPurchaseCostMinor !== undefined) {
    const prefs = await readPreferences(params.db);
    const baseCurrency = (prefs.baseCurrency || "CNY").toUpperCase();
    if (existing.currency_code.toUpperCase() === baseCurrency) {
      if (params.initialPurchaseCostMinor !== null) {
        return {
          ok: false,
          code: "BAD_INPUT",
          message: `本位币（${baseCurrency}）账户无需设置期初实付本位币金额。`,
        };
      }
    } else if (params.initialPurchaseCostMinor !== null) {
      if (
        !Number.isSafeInteger(params.initialPurchaseCostMinor) ||
        params.initialPurchaseCostMinor <= 0 ||
        params.initialPurchaseCostMinor > MAX_SAFE_MINOR_AMOUNT
      ) {
        return {
          ok: false,
          code: "BAD_INPUT",
          message: `期初实付 ${baseCurrency} 金额必须为大于 0 的整数。`,
        };
      }
      const costCurrency = (
        params.initialPurchaseCostCurrencyCode?.trim() || baseCurrency
      ).toUpperCase();
      if (costCurrency !== baseCurrency) {
        return {
          ok: false,
          code: "BAD_INPUT",
          message: `期初实付金额币种须为系统本位币 ${baseCurrency}。`,
        };
      }
      const initLedger = await params.db
        .prepare(
          `SELECT id, signed_minor, purchase_cost_minor, purchase_cost_currency_code,
                  (SELECT COUNT(*) FROM account_ledger WHERE account_id = ? AND kind <> 'initial') AS later_entries
           FROM account_ledger
           WHERE account_id = ? AND kind = 'initial'
           LIMIT 1`,
        )
        .bind(params.id, params.id)
        .first<{ id: string; signed_minor: number; purchase_cost_minor: number | null; purchase_cost_currency_code: string | null; later_entries: number }>();
      if (!initLedger || initLedger.signed_minor <= 0) {
        return {
          ok: false,
          code: "UNPROCESSABLE_ENTITY",
          message: "该账户没有正数期初余额记录，无法设置期初实付本位币金额。",
        };
      }
      if (initLedger.purchase_cost_minor !== params.initialPurchaseCostMinor || initLedger.purchase_cost_currency_code !== baseCurrency) {
        if (initLedger.later_entries > 0 && initLedger.purchase_cost_minor !== null) {
          return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "已有历史消费或流水，不能覆盖原期初成本。" };
        }
        initialLedgerIdToUpdate = initLedger.id;
        updatedInitCostMinor = params.initialPurchaseCostMinor;
        updatedInitCostCurrency = baseCurrency;
      }
    }
  }

  const nowIso = new Date().toISOString();
  const guardId = crypto.randomUUID();
  const batchStatements: D1PreparedStatement[] = [
    params.db
      .prepare(
        `INSERT INTO _d1_guards (id, must_be_one)
         SELECT ?, CASE WHEN (SELECT version FROM payment_accounts WHERE id = ?) = ? THEN 1 ELSE 0 END`,
      )
      .bind(guardId, params.id, params.expectedVersion),
    params.db
      .prepare(
        `UPDATE payment_accounts
         SET name = ?, account_kind = ?, balance_enabled = ?,
             safety_margin_minor = ?, is_active = ?, notes = ?,
             version = version + 1, updated_at = ?
         WHERE id = ? AND version = ?`,
      )
      .bind(
        name,
        accountKind,
        balanceEnabled,
        safetyMarginMinor,
        isActive,
        notes,
        nowIso,
        params.id,
        params.expectedVersion,
      ),
  ];

  if (initialLedgerIdToUpdate && updatedInitCostMinor !== null && updatedInitCostCurrency) {
    batchStatements.push(
      params.db
        .prepare(
          `UPDATE account_ledger
           SET purchase_cost_minor = ?, purchase_cost_currency_code = ?
           WHERE id = ? AND account_id = ? AND kind = 'initial'`,
        )
        .bind(
          updatedInitCostMinor,
          updatedInitCostCurrency,
          initialLedgerIdToUpdate,
          params.id,
        ),
    );
  }

  batchStatements.push(
    params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "account.update",
      entityType: "payment_account",
      entityId: params.id,
      summary: initialLedgerIdToUpdate
        ? `更新账户：${name}（同步更新期初实付成本）`
        : `更新账户：${name}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  );

  try {
    await params.db.batch(batchStatements);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("check") || msg.includes("constraint")) {
      return { ok: false, code: "CONFLICT", message: "账户版本冲突，请刷新重试。" };
    }
    throw err;
  }

  return { ok: true };
}

export async function deleteAccount(params: {
  db: D1Database;
  id: string;
  expectedVersion: number;
  requestId: string;
}): Promise<
  | { ok: true }
  | { ok: false; code: "NOT_FOUND" | "CONFLICT" | "UNPROCESSABLE_ENTITY"; message: string }
> {
  const existing = await params.db
    .prepare(`SELECT id, name, version FROM payment_accounts WHERE id = ? LIMIT 1`)
    .bind(params.id)
    .first<{ id: string; name: string; version: number }>();
  if (!existing) {
    return { ok: false, code: "NOT_FOUND", message: "账户不存在。" };
  }
  if (existing.version !== params.expectedVersion) {
    return { ok: false, code: "CONFLICT", message: "账户版本冲突，请刷新重试。" };
  }

  const [ledgerRow, allocRow, subRow, transferRow] = await Promise.all([
    params.db
      .prepare(`SELECT COUNT(*) AS cnt FROM account_ledger WHERE account_id = ?`)
      .bind(params.id)
      .first<{ cnt: number }>(),
    params.db
      .prepare(`SELECT COUNT(*) AS cnt FROM cash_allocations WHERE account_id = ?`)
      .bind(params.id)
      .first<{ cnt: number }>(),
    params.db
      .prepare(`SELECT COUNT(*) AS cnt FROM subscriptions WHERE default_account_id = ?`)
      .bind(params.id)
      .first<{ cnt: number }>(),
    params.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM account_transfers
         WHERE from_account_id = ? OR to_account_id = ? OR fee_account_id = ?`,
      )
      .bind(params.id, params.id, params.id)
      .first<{ cnt: number }>(),
  ]);

  if (
    (ledgerRow?.cnt ?? 0) > 0 ||
    (allocRow?.cnt ?? 0) > 0 ||
    (subRow?.cnt ?? 0) > 0 ||
    (transferRow?.cnt ?? 0) > 0
  ) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: "该账户已有流水记录或已关联订阅/账单，不可直接删除，请改用「停用」。",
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
             WHEN (SELECT version FROM payment_accounts WHERE id = ?) = ?
              AND (SELECT COUNT(*) FROM account_ledger WHERE account_id = ?) = 0
              AND (SELECT COUNT(*) FROM cash_allocations WHERE account_id = ?) = 0
              AND (SELECT COUNT(*) FROM subscriptions WHERE default_account_id = ?) = 0
              AND (SELECT COUNT(*) FROM account_transfers WHERE from_account_id = ? OR to_account_id = ? OR fee_account_id = ?) = 0
             THEN 1 ELSE 0 END`,
        )
        .bind(
          guardId,
          params.id,
          params.expectedVersion,
          params.id,
          params.id,
          params.id,
          params.id,
          params.id,
          params.id,
        ),
      params.db
        .prepare(`DELETE FROM payment_accounts WHERE id = ? AND version = ?`)
        .bind(params.id, params.expectedVersion),
      params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: "account.delete",
        entityType: "payment_account",
        entityId: params.id,
        summary: `删除账户：${existing.name}`,
        requestId: params.requestId,
        createdAt: nowIso,
      }),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("check") || msg.includes("constraint")) {
      return { ok: false, code: "CONFLICT", message: "账户状态已变更，请刷新重试。" };
    }
    throw err;
  }

  return { ok: true };
}

export async function listAllLedger(
  db: D1Database,
  options: { accountId?: string; limit?: number } = {},
): Promise<AccountLedgerItem[]> {
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 200);
  const query = options.accountId
    ? `SELECT l.*, a.name AS account_name
       FROM account_ledger l
       INNER JOIN payment_accounts a ON a.id = l.account_id
       WHERE l.account_id = ?
       ORDER BY l.occurred_at DESC, l.created_at DESC
       LIMIT ?`
    : `SELECT l.*, a.name AS account_name
       FROM account_ledger l
       INNER JOIN payment_accounts a ON a.id = l.account_id
       ORDER BY l.occurred_at DESC, l.created_at DESC
       LIMIT ?`;

  const rows = await (options.accountId
    ? db.prepare(query).bind(options.accountId, limit)
    : db.prepare(query).bind(limit)
  ).all<{
    id: string;
    account_id: string;
    account_name: string;
    signed_minor: number;
    currency_code: string;
    kind: AccountLedgerItem["kind"];
    source_type: string;
    source_id: string;
    purchase_cost_minor: number | null;
    purchase_cost_currency_code: string | null;
    note: string;
    occurred_at: string;
    created_at: string;
  }>();

  return rows.results.map((r) => ({
    id: r.id,
    accountId: r.account_id,
    accountName: r.account_name,
    signedMinor: r.signed_minor,
    currencyCode: r.currency_code,
    kind: r.kind,
    sourceType: r.source_type,
    sourceId: r.source_id,
    purchaseCostMinor: r.purchase_cost_minor,
    purchaseCostCurrencyCode: r.purchase_cost_currency_code,
    note: r.note,
    occurredAt: r.occurred_at,
    createdAt: r.created_at,
  }));
}

export async function listAccountLedger(
  db: D1Database,
  accountId: string,
  limit = 100,
): Promise<AccountLedgerItem[]> {
  const rows = await db
    .prepare(
      `SELECT * FROM account_ledger
       WHERE account_id = ?
       ORDER BY occurred_at DESC, created_at DESC
       LIMIT ?`,
    )
    .bind(accountId, Math.min(Math.max(limit, 1), 200))
    .all<{
      id: string;
      account_id: string;
      signed_minor: number;
      currency_code: string;
      kind: AccountLedgerItem["kind"];
      source_type: string;
      source_id: string;
      purchase_cost_minor: number | null;
      purchase_cost_currency_code: string | null;
      note: string;
      occurred_at: string;
      created_at: string;
    }>();

  return rows.results.map((r) => ({
    id: r.id,
    accountId: r.account_id,
    signedMinor: r.signed_minor,
    currencyCode: r.currency_code,
    kind: r.kind,
    sourceType: r.source_type,
    sourceId: r.source_id,
    purchaseCostMinor: r.purchase_cost_minor,
    purchaseCostCurrencyCode: r.purchase_cost_currency_code,
    note: r.note,
    occurredAt: r.occurred_at,
    createdAt: r.created_at,
  }));
}

async function checkCommandReceipt(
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

export async function rechargeAccount(params: {
  db: D1Database;
  accountId: string;
  amountMinor: number;
  purchaseCostMinor?: number | null;
  purchaseCostCurrencyCode?: string | null;
  note?: string;
  occurredAt?: string;
  commandKey: string;
  requestId: string;
}): Promise<
  | { ok: true; ledgerId: string; replayed: boolean }
  | {
      ok: false;
      code: "BAD_INPUT" | "NOT_FOUND" | "CONFLICT" | "UNPROCESSABLE_ENTITY";
      message: string;
    }
> {
  if (!Number.isSafeInteger(params.amountMinor) || params.amountMinor <= 0 || params.amountMinor > MAX_SAFE_MINOR_AMOUNT) {
    return { ok: false, code: "BAD_INPUT", message: "充值金额必须为正整数。" };
  }
  if (
    params.purchaseCostMinor !== undefined &&
    params.purchaseCostMinor !== null &&
    !validateNonNegativeMinor(params.purchaseCostMinor)
  ) {
    return { ok: false, code: "BAD_INPUT", message: "实际购入成本须为非负整数。" };
  }

  const requestHash = await sha256Hex(
    JSON.stringify({
      accountId: params.accountId,
      amountMinor: params.amountMinor,
      purchaseCostMinor: params.purchaseCostMinor ?? null,
      purchaseCostCurrencyCode: params.purchaseCostCurrencyCode ?? null,
    }),
  );

  const receipt = await checkCommandReceipt(
    params.db,
    params.commandKey,
    "account.recharge",
    requestHash,
  );
  if (receipt.status === "conflict") {
    return { ok: false, code: "CONFLICT", message: "幂等键冲突：相同 commandKey 载荷不一致。" };
  }
  if (receipt.status === "replay") {
    const parsed = JSON.parse(receipt.resultJson) as { ledgerId: string };
    return { ok: true, ledgerId: parsed.ledgerId, replayed: true };
  }

  const acct = await params.db
    .prepare(
      `SELECT id, name, currency_code, balance_enabled, is_active, version
       FROM payment_accounts WHERE id = ? LIMIT 1`,
    )
    .bind(params.accountId)
    .first<{
      id: string;
      name: string;
      currency_code: string;
      balance_enabled: number;
      is_active: number;
      version: number;
    }>();

  if (!acct) return { ok: false, code: "NOT_FOUND", message: "账户不存在。" };
  if (acct.balance_enabled !== 1) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "该账户未启用余额管理，不能充值流水。" };
  }
  if (acct.is_active !== 1) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "已停用账户不可充值。" };
  }

  if (acct.currency_code !== "CNY" && (params.purchaseCostMinor == null || (params.purchaseCostCurrencyCode && params.purchaseCostCurrencyCode !== "CNY"))) {
    return { ok: false, code: "BAD_INPUT", message: "外币充值必须记录实际人民币取得成本，未知余额请使用人工校准。" };
  }
  const nowIso = new Date().toISOString();
  const occurredAt = params.occurredAt?.trim() || nowIso;
  const ledgerId = `led_${crypto.randomUUID().slice(0, 8)}`;
  const guardId = crypto.randomUUID();
  const resultJson = JSON.stringify({ ledgerId });

  try {
    await params.db.batch([
      params.db
        .prepare(
          `INSERT INTO _d1_guards (id, must_be_one)
           SELECT ?, CASE WHEN (SELECT balance_enabled FROM payment_accounts WHERE id = ?) = 1
                           AND (SELECT is_active FROM payment_accounts WHERE id = ?) = 1
                      THEN 1 ELSE 0 END`,
        )
        .bind(guardId, acct.id, acct.id),
      params.db
        .prepare(
          `INSERT INTO command_receipts (command_key, scope, request_hash, result_json, created_at)
           VALUES (?, 'account.recharge', ?, ?, ?)`,
        )
        .bind(params.commandKey, requestHash, resultJson, nowIso),
      params.db
        .prepare(
          `INSERT INTO account_ledger (
             id, account_id, signed_minor, currency_code, kind, source_type, source_id,
             purchase_cost_minor, purchase_cost_currency_code, command_key, note, occurred_at, created_at
           ) VALUES (?, ?, ?, ?, 'recharge', 'recharge_cmd', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          ledgerId,
          acct.id,
          params.amountMinor,
          acct.currency_code,
          params.commandKey,
          params.purchaseCostMinor ?? null,
          params.purchaseCostMinor != null ? "CNY" : null,
          params.commandKey,
          (params.note ?? "").trim().slice(0, 200),
          occurredAt,
          nowIso,
        ),
      params.db
        .prepare(`UPDATE payment_accounts SET version = version + 1, updated_at = ? WHERE id = ?`)
        .bind(nowIso, acct.id),
      params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: "account.recharge",
        entityType: "payment_account",
        entityId: acct.id,
        summary: `账户 ${acct.name} 充值 ${params.amountMinor} ${acct.currency_code}`,
        requestId: params.requestId,
        createdAt: nowIso,
      }),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("unique") || msg.includes("constraint")) {
      return { ok: false, code: "CONFLICT", message: "充值请求并发或幂等键冲突，请刷新重试。" };
    }
    throw err;
  }

  return { ok: true, ledgerId, replayed: false };
}

export async function calibrateAccountBalance(params: {
  db: D1Database;
  accountId: string;
  targetBalanceMinor: number;
  purchaseCostMinor?: number | null;
  note?: string;
  commandKey: string;
  requestId: string;
}): Promise<
  | { ok: true; deltaMinor: number; replayed: boolean }
  | {
      ok: false;
      code: "BAD_INPUT" | "NOT_FOUND" | "CONFLICT" | "UNPROCESSABLE_ENTITY";
      message: string;
    }
> {
  if (
    !Number.isSafeInteger(params.targetBalanceMinor) ||
    Math.abs(params.targetBalanceMinor) > MAX_SAFE_MINOR_AMOUNT
  ) {
    return { ok: false, code: "BAD_INPUT", message: "目标余额超出允许整数范围。" };
  }

  const requestHash = await sha256Hex(
    JSON.stringify({
      accountId: params.accountId,
      targetBalanceMinor: params.targetBalanceMinor,
      purchaseCostMinor: params.purchaseCostMinor ?? null,
    }),
  );

  const receipt = await checkCommandReceipt(
    params.db,
    params.commandKey,
    "account.calibrate",
    requestHash,
  );
  if (receipt.status === "conflict") {
    return { ok: false, code: "CONFLICT", message: "幂等键冲突：相同 commandKey 载荷不一致。" };
  }
  if (receipt.status === "replay") {
    const parsed = JSON.parse(receipt.resultJson) as { deltaMinor: number };
    return { ok: true, deltaMinor: parsed.deltaMinor, replayed: true };
  }

  const acct = await params.db
    .prepare(
      `SELECT a.id, a.name, a.currency_code, a.balance_enabled, a.version,
              (SELECT COALESCE(SUM(l.signed_minor), 0) FROM account_ledger l WHERE l.account_id = a.id) AS current_balance
       FROM payment_accounts a
       WHERE a.id = ? LIMIT 1`,
    )
    .bind(params.accountId)
    .first<{
      id: string;
      name: string;
      currency_code: string;
      balance_enabled: number;
      version: number;
      current_balance: number;
    }>();

  if (!acct) return { ok: false, code: "NOT_FOUND", message: "账户不存在。" };
  if (acct.balance_enabled !== 1) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "该账户未启用余额管理。" };
  }

  const deltaMinor = params.targetBalanceMinor - acct.current_balance;
  if (params.purchaseCostMinor != null && !validateNonNegativeMinor(params.purchaseCostMinor)) {
    return { ok: false, code: "BAD_INPUT", message: "取得成本须为非负整数。" };
  }
  const cost = acct.currency_code === "CNY" ? Math.abs(deltaMinor)
    : deltaMinor < 0 ? await readAccountConsumptionCost(params.db, acct.id, -deltaMinor)
      : params.purchaseCostMinor ?? null;
  const nowIso = new Date().toISOString();
  const resultJson = JSON.stringify({ deltaMinor });

  if (deltaMinor === 0) {
    await params.db
      .prepare(
        `INSERT INTO command_receipts (command_key, scope, request_hash, result_json, created_at)
         VALUES (?, 'account.calibrate', ?, ?, ?) ON CONFLICT(command_key) DO NOTHING`,
      )
      .bind(params.commandKey, requestHash, resultJson, nowIso)
      .run();
    return { ok: true, deltaMinor: 0, replayed: false };
  }

  const guardId = crypto.randomUUID();
  try {
    await params.db.batch([
      params.db
        .prepare(
          `INSERT INTO _d1_guards (id, must_be_one)
           SELECT ?, CASE WHEN (SELECT version FROM payment_accounts WHERE id = ?) = ? THEN 1 ELSE 0 END`,
        )
        .bind(guardId, acct.id, acct.version),
      params.db
        .prepare(
          `INSERT INTO command_receipts (command_key, scope, request_hash, result_json, created_at)
           VALUES (?, 'account.calibrate', ?, ?, ?)`,
        )
        .bind(params.commandKey, requestHash, resultJson, nowIso),
      params.db
        .prepare(
          `INSERT INTO account_ledger (
             id, account_id, signed_minor, currency_code, kind, source_type, source_id,
             purchase_cost_minor, purchase_cost_currency_code, command_key, note, occurred_at, created_at
           ) VALUES (?, ?, ?, ?, 'calibration', 'calibration_cmd', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          `led_${crypto.randomUUID().slice(0, 8)}`,
          acct.id,
          deltaMinor,
          acct.currency_code,
          params.commandKey,
          cost,
          cost !== null ? "CNY" : null,
          params.commandKey,
          (params.note ?? "人工核对校准").trim().slice(0, 200),
          nowIso,
          nowIso,
        ),
      params.db
        .prepare(`UPDATE payment_accounts SET version = version + 1, updated_at = ? WHERE id = ?`)
        .bind(nowIso, acct.id),
      params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: "account.calibrate",
        entityType: "payment_account",
        entityId: acct.id,
        summary: `校准账户 ${acct.name} 差额 ${deltaMinor} ${acct.currency_code}`,
        requestId: params.requestId,
        createdAt: nowIso,
      }),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("check") || msg.includes("unique") || msg.includes("constraint")) {
      return { ok: false, code: "CONFLICT", message: "账户校准发生并发冲突，请刷新重试。" };
    }
    throw err;
  }

  return { ok: true, deltaMinor, replayed: false };
}

/**
 * Atomic two-sided account transfer (D109–D112, D254, AC-H01).
 * Any failure on either side rolls back the entire D1 batch.
 */
export async function transferBetweenAccounts(params: {
  db: D1Database;
  fromAccountId: string;
  toAccountId: string;
  fromMinor: number;
  toMinor: number;
  feeMinor?: number;
  feeAccountId?: string | null;
  note?: string;
  commandKey: string;
  requestId: string;
  /** Fault-injection hook used only in integration tests to prove atomic rollback. */
  __injectSecondSideFailure?: boolean;
}): Promise<
  | { ok: true; transferId: string; replayed: boolean }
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
  if (params.fromAccountId === params.toAccountId) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "转出账户与转入账户不能相同。" };
  }
  if (
    !Number.isSafeInteger(params.fromMinor) ||
    params.fromMinor <= 0 ||
    params.fromMinor > MAX_SAFE_MINOR_AMOUNT ||
    !Number.isSafeInteger(params.toMinor) ||
    params.toMinor <= 0 ||
    params.toMinor > MAX_SAFE_MINOR_AMOUNT
  ) {
    return { ok: false, code: "BAD_INPUT", message: "转出与转入金额必须为正整数。" };
  }
  const feeMinor = params.feeMinor ?? 0;
  if (!validateNonNegativeMinor(feeMinor)) {
    return { ok: false, code: "BAD_INPUT", message: "手续费须为非负整数。" };
  }

  const requestHash = await sha256Hex(
    JSON.stringify({
      fromAccountId: params.fromAccountId,
      toAccountId: params.toAccountId,
      fromMinor: params.fromMinor,
      toMinor: params.toMinor,
      feeMinor,
      feeAccountId: params.feeAccountId ?? null,
    }),
  );

  const receipt = await checkCommandReceipt(
    params.db,
    params.commandKey,
    "account.transfer",
    requestHash,
  );
  if (receipt.status === "conflict") {
    return { ok: false, code: "CONFLICT", message: "幂等键冲突：相同 commandKey 载荷不一致。" };
  }
  if (receipt.status === "replay") {
    const parsed = JSON.parse(receipt.resultJson) as { transferId: string };
    return { ok: true, transferId: parsed.transferId, replayed: true };
  }

  const [fromAcct, toAcct] = await Promise.all([
    params.db
      .prepare(
        `SELECT id, name, currency_code, balance_enabled, is_active, version FROM payment_accounts WHERE id = ? LIMIT 1`,
      )
      .bind(params.fromAccountId)
      .first<{
        id: string;
        name: string;
        currency_code: string;
        balance_enabled: number;
        is_active: number;
        version: number;
      }>(),
    params.db
      .prepare(
        `SELECT id, name, currency_code, balance_enabled, is_active, version FROM payment_accounts WHERE id = ? LIMIT 1`,
      )
      .bind(params.toAccountId)
      .first<{
        id: string;
        name: string;
        currency_code: string;
        balance_enabled: number;
        is_active: number;
        version: number;
      }>(),
  ]);

  if (!fromAcct || !toAcct) {
    return { ok: false, code: "NOT_FOUND", message: "转出或转入账户不存在。" };
  }
  if (fromAcct.balance_enabled !== 1 || toAcct.balance_enabled !== 1) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: "划转双方账户均必须启用余额管理。",
    };
  }
  if (fromAcct.is_active !== 1 || toAcct.is_active !== 1) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "停用账户不可参与划转。" };
  }

  const feeAccountId = feeMinor > 0 ? (params.feeAccountId?.trim() || fromAcct.id) : null;
  if (feeAccountId !== null && feeAccountId !== fromAcct.id && feeAccountId !== toAcct.id) {
    return {
      ok: false,
      code: "BAD_INPUT",
      message: "手续费账户仅支持选择转出账户或转入账户。",
    };
  }
  const feeCurrency =
    feeAccountId === toAcct.id ? toAcct.currency_code : fromAcct.currency_code;

  const fromCost = fromAcct.currency_code === "CNY" ? params.fromMinor
    : await readAccountConsumptionCost(params.db, fromAcct.id, params.fromMinor);
  let feeCost: number | null = null;
  if (feeMinor > 0) {
    if (feeCurrency === "CNY") feeCost = feeMinor;
    else if (feeAccountId === fromAcct.id && fromCost !== null) {
      const totalCost = await readAccountConsumptionCost(params.db, fromAcct.id, params.fromMinor + feeMinor);
      if (totalCost !== null) feeCost = totalCost - fromCost;
    } else if (feeAccountId === toAcct.id && toAcct.currency_code !== "CNY") {
      // Destination-side fee reduces actual received face value; all acquisition cost stays in the pool.
      feeCost = 0;
    }
  }
  const incomingCost = toAcct.currency_code === "CNY" ? params.toMinor
    : fromCost === null || (feeAccountId === fromAcct.id && feeMinor > 0 && feeCost === null) ? null
      : fromCost + (feeAccountId === fromAcct.id ? feeCost ?? 0 : 0);
  const transferId = `trf_${crypto.randomUUID().slice(0, 8)}`;
  const nowIso = new Date().toISOString();
  const guardId = crypto.randomUUID();
  const resultJson = JSON.stringify({ transferId });

  const statements: D1PreparedStatement[] = [
    params.db
      .prepare(
        `INSERT INTO _d1_guards (id, must_be_one)
         SELECT ?, CASE WHEN (SELECT version FROM payment_accounts WHERE id = ?) = ?
                         AND (SELECT version FROM payment_accounts WHERE id = ?) = ?
                    THEN 1 ELSE 0 END`,
      )
      .bind(guardId, fromAcct.id, fromAcct.version, toAcct.id, toAcct.version),
    params.db
      .prepare(
        `INSERT INTO command_receipts (command_key, scope, request_hash, result_json, created_at)
         VALUES (?, 'account.transfer', ?, ?, ?)`,
      )
      .bind(params.commandKey, requestHash, resultJson, nowIso),
    params.db
      .prepare(
        `INSERT INTO account_transfers (
           id, from_account_id, to_account_id, from_minor, from_currency_code,
           to_minor, to_currency_code, fee_account_id, fee_minor, command_key, note, occurred_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        transferId,
        fromAcct.id,
        toAcct.id,
        params.fromMinor,
        fromAcct.currency_code,
        params.toMinor,
        toAcct.currency_code,
        feeAccountId,
        feeMinor,
        params.commandKey,
        (params.note ?? "").trim().slice(0, 200),
        nowIso,
        nowIso,
      ),
    params.db
      .prepare(
        `INSERT INTO account_ledger (
           id, account_id, signed_minor, currency_code, kind, source_type, source_id,
           purchase_cost_minor, purchase_cost_currency_code, command_key, note, occurred_at, created_at
         ) VALUES (?, ?, ?, ?, 'transfer_out', 'transfer', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        `led_${crypto.randomUUID().slice(0, 8)}`,
        fromAcct.id,
        -params.fromMinor,
        fromAcct.currency_code,
        transferId,
        fromCost,
        fromCost !== null ? "CNY" : null,
        params.commandKey,
        `划转至 ${toAcct.name}`,
        nowIso,
        nowIso,
      ),
    // Fault-injection point: if requested in test, force constraint violation on second side
    params.db
      .prepare(
        `INSERT INTO account_ledger (
           id, account_id, signed_minor, currency_code, kind, source_type, source_id,
           purchase_cost_minor, purchase_cost_currency_code, command_key, note, occurred_at, created_at
         ) VALUES (?, ?, ?, ?, 'transfer_in', 'transfer', ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        `led_${crypto.randomUUID().slice(0, 8)}`,
        toAcct.id,
        params.__injectSecondSideFailure ? 0 : params.toMinor,
        toAcct.currency_code,
        transferId,
        incomingCost,
        incomingCost !== null ? "CNY" : null,
        params.commandKey,
        `转入自 ${fromAcct.name}`,
        nowIso,
        nowIso,
      ),
  ];

  if (feeMinor > 0 && feeAccountId) {
    statements.push(
      params.db
        .prepare(
          `INSERT INTO account_ledger (
             id, account_id, signed_minor, currency_code, kind, source_type, source_id,
             purchase_cost_minor, purchase_cost_currency_code, command_key, note, occurred_at, created_at
           ) VALUES (?, ?, ?, ?, 'fee', 'transfer', ?, ?, ?, ?, '划转手续费', ?, ?)`,
        )
        .bind(
          `led_${crypto.randomUUID().slice(0, 8)}`,
          feeAccountId,
          -feeMinor,
          feeCurrency,
          transferId,
          feeCost,
          feeCost !== null ? "CNY" : null,
          params.commandKey,
          nowIso,
          nowIso,
        ),
    );
  }

  statements.push(
    params.db
      .prepare(`UPDATE payment_accounts SET version = version + 1, updated_at = ? WHERE id IN (?, ?)`)
      .bind(nowIso, fromAcct.id, toAcct.id),
    params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "account.transfer",
      entityType: "account_transfer",
      entityId: transferId,
      summary: `账户划转 ${fromAcct.name} (${params.fromMinor} ${fromAcct.currency_code}) -> ${toAcct.name} (${params.toMinor} ${toAcct.currency_code})`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  );

  try {
    await params.db.batch(statements);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (params.__injectSecondSideFailure) {
      return {
        ok: false,
        code: "INTERNAL_ERROR",
        message: "模拟第二侧入账失败，整个划转事务已原子回滚。",
      };
    }
    if (msg.includes("check") || msg.includes("unique") || msg.includes("constraint")) {
      return { ok: false, code: "CONFLICT", message: "账户划转发生并发或幂等冲突，事务已回滚。" };
    }
    throw err;
  }

  return { ok: true, transferId, replayed: false };
}

export async function listQrAssets(db: D1Database): Promise<QrAssetItem[]> {
  const rows = await db
    .prepare(
      `SELECT q.id, q.channel_id, c.name AS channel_name, q.label, q.content_type,
              q.byte_size, q.sha256_hex, q.is_active, q.is_generated, q.sort_order, q.created_at
       FROM qr_assets q
       LEFT JOIN payment_channels c ON c.id = q.channel_id
       ORDER BY q.is_active DESC, q.sort_order ASC, q.created_at DESC`,
    )
    .all<{
      id: string;
      channel_id: string | null;
      channel_name: string | null;
      label: string;
      content_type: QrAssetItem["contentType"];
      byte_size: number;
      sha256_hex: string;
      is_active: number;
      is_generated: number;
      sort_order: number;
      created_at: string;
    }>();

  return rows.results.map((r) => ({
    id: r.id,
    channelId: r.channel_id,
    channelName: r.channel_name,
    label: r.label,
    contentType: r.content_type,
    byteSize: r.byte_size,
    sha256Hex: r.sha256_hex,
    isActive: r.is_active === 1,
    isGenerated: r.is_generated === 1,
    sortOrder: r.sort_order,
    createdAt: r.created_at,
  }));
}

export async function createQrAsset(params: {
  db: D1Database;
  channelId?: string | null;
  label: string;
  contentType: string;
  imageBase64: string;
  isGenerated?: boolean;
  requestId: string;
}): Promise<
  | { ok: true; qrId: string }
  | { ok: false; code: "BAD_INPUT" | "UNPROCESSABLE_ENTITY"; message: string }
> {
  const label = params.label.trim();
  if (label.length < 1 || label.length > 60) {
    return { ok: false, code: "BAD_INPUT", message: "二维码名称长度须为 1–60 个字符。" };
  }
  if (
    params.contentType !== "image/png" &&
    params.contentType !== "image/jpeg" &&
    params.contentType !== "image/webp"
  ) {
    return {
      ok: false,
      code: "BAD_INPUT",
      message: "二维码仅支持 PNG、JPEG 或 WebP 图片格式。",
    };
  }

  const rawB64 = params.imageBase64.replace(/^data:[^;]+;base64,/, "").trim();
  let binaryStr: string;
  try {
    binaryStr = atob(rawB64);
  } catch {
    return { ok: false, code: "BAD_INPUT", message: "二维码 Base64 数据无效。" };
  }

  const byteSize = binaryStr.length;
  if (byteSize <= 0 || byteSize > MAX_QR_BYTES) {
    return {
      ok: false,
      code: "BAD_INPUT",
      message: `二维码文件大小须在 1 字节至 ${MAX_QR_BYTES} 字节（2 MiB）之间。`,
    };
  }

  const bytes = new Uint8Array(byteSize);
  for (let i = 0; i < byteSize; i += 1) {
    bytes[i] = binaryStr.charCodeAt(i);
  }
  const digestBuf = await crypto.subtle.digest("SHA-256", bytes);
  const sha256 = Array.from(new Uint8Array(digestBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  const channelId = params.channelId?.trim() || null;
  if (channelId) {
    const ch = await params.db
      .prepare(`SELECT id FROM payment_channels WHERE id = ? LIMIT 1`)
      .bind(channelId)
      .first<{ id: string }>();
    if (!ch) {
      return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "关联渠道不存在。" };
    }
  }

  const qrId = `qr_${crypto.randomUUID().slice(0, 8)}`;
  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db
      .prepare(
        `INSERT INTO qr_assets (
           id, channel_id, label, content_type, byte_size, sha256_hex,
           image_base64, telegram_file_id, is_active, is_generated, sort_order, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 1, ?, 0, ?, ?)`,
      )
      .bind(
        qrId,
        channelId,
        label,
        params.contentType,
        byteSize,
        sha256,
        rawB64,
        params.isGenerated ? 1 : 0,
        nowIso,
        nowIso,
      ),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "qr_asset.create",
      entityType: "qr_asset",
      entityId: qrId,
      summary: `上传收款二维码：${label} (${byteSize} bytes)`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);

  return { ok: true, qrId };
}

export async function deleteQrAsset(params: {
  db: D1Database;
  id: string;
  requestId: string;
}): Promise<
  | { ok: true }
  | { ok: false; code: "NOT_FOUND" | "UNPROCESSABLE_ENTITY"; message: string }
> {
  const existing = await params.db
    .prepare(`SELECT id, label FROM qr_assets WHERE id = ? LIMIT 1`)
    .bind(params.id)
    .first<{ id: string; label: string }>();
  if (!existing) {
    return { ok: false, code: "NOT_FOUND", message: "二维码资源不存在。" };
  }

  const carConfigs = await params.db
    .prepare(`SELECT car_id, qr_asset_ids_json, combined_qr_asset_id FROM car_notification_configs`)
    .all<{ car_id: string; qr_asset_ids_json: string; combined_qr_asset_id: string | null }>();
  const usedInCar = carConfigs.results.some((cfg) => {
    if (cfg.combined_qr_asset_id === params.id) return true;
    try {
      const parsed = JSON.parse(cfg.qr_asset_ids_json) as unknown;
      return Array.isArray(parsed) && parsed.includes(params.id);
    } catch {
      return false;
    }
  });
  if (usedInCar) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: "该二维码正被合租通知配置使用，请先在「通知与调度」解除勾选后再删除。",
    };
  }

  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db.prepare(`DELETE FROM qr_assets WHERE id = ?`).bind(params.id),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "qr_asset.delete",
      entityType: "qr_asset",
      entityId: params.id,
      summary: `删除收款二维码：${existing.label}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
  return { ok: true };
}

export async function getQrAssetBinary(
  db: D1Database,
  id: string,
): Promise<{ contentType: string; bytes: Uint8Array } | null> {
  const row = await db
    .prepare(`SELECT content_type, image_base64 FROM qr_assets WHERE id = ? LIMIT 1`)
    .bind(id)
    .first<{ content_type: string; image_base64: string }>();

  if (!row) return null;
  const bin = atob(row.image_base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return { contentType: row.content_type, bytes };
}

export async function computeAccountForecastFromDb(params: {
  db: D1Database;
  accountId: string;
  windowDays?: number;
  asOfDate?: string;
}): Promise<AccountForecastResult | null> {
  const accounts = await listAccounts(params.db, params.accountId);
  const account = accounts.find((a) => a.id === params.accountId);
  if (!account) return null;

  const prefs = await readPreferences(params.db);
  const windowDays = Math.min(Math.max(params.windowDays ?? prefs.defaultForecastDays, 1), 365);
  const localToday = params.asOfDate ?? getLocalDateInTimezone(prefs.timezone);
  const horizonEnd = addDays(localToday, windowDays);

  // 1. Existing pending payable bills (remaining_minor > 0; settled/inferred bills have remaining_minor = 0!)
  const pendingBills = await params.db
    .prepare(
      `SELECT b.id, b.subject_id, b.occurrence_key, b.title_snapshot, b.due_date,
              b.remaining_minor, b.currency_code, s.default_account_id
       FROM bills b
       LEFT JOIN subscriptions s ON b.subject_type = 'subscription' AND s.id = b.subject_id
       WHERE b.direction = 'payable'
         AND b.status = 'pending'
         AND b.remaining_minor > 0
         AND b.due_date <= ? AND (s.default_account_id = ? OR s.default_account_id IS NULL)`,
    )
    .bind(horizonEnd, account.id)
    .all<{
      id: string;
      subject_id: string;
      occurrence_key: string;
      title_snapshot: string;
      due_date: string;
      remaining_minor: number;
      currency_code: string;
      default_account_id: string | null;
    }>();

  const assignedOutflows: ForecastOutflowItem[] = [];
  const unassignedPayables: ForecastOutflowItem[] = [];
  const existingKeysBySub = new Set<string>();

  for (const bill of pendingBills.results) {
    const item: ForecastOutflowItem = {
      dueDate: bill.due_date,
      title: bill.title_snapshot,
      amountMinor: bill.remaining_minor,
      currencyCode: bill.currency_code,
      source: "pending_bill",
    };
    if (bill.default_account_id === account.id) {
      assignedOutflows.push(item);
    } else if (bill.default_account_id === null) {
      unassignedPayables.push(item);
    }
  }

  // 2. Upcoming unissued recurring subscription cycles within window
  const subs = await params.db
    .prepare(
      `SELECT s.id, s.name, s.amount_minor, s.currency_code, s.default_account_id,
              s.lead_days_override, s.due_offset_days_override,
              cs.anchor_date, cs.cycle_unit, cs.cycle_interval, cs.next_index
       FROM subscriptions s
       INNER JOIN cycle_schedules cs ON cs.subject_type = 'subscription' AND cs.subject_id = s.id
       WHERE s.status = 'active'
         AND cs.status = 'active'
         AND s.billing_mode = 'recurring'
         AND s.amount_minor > 0 AND (s.default_account_id = ? OR s.default_account_id IS NULL)`,
    )
    .bind(account.id)
    .all<{
      id: string;
      name: string;
      amount_minor: number;
      currency_code: string;
      default_account_id: string | null;
      lead_days_override: number | null;
      due_offset_days_override: number | null;
      anchor_date: string;
      cycle_unit: CycleUnit;
      cycle_interval: number;
      next_index: number;
    }>();

  // REV-005: Plan candidate periods first so the deduplication query is bounded strictly
  // to the needed service_start_date range instead of scanning all historical bills.
  const plannedBySub: Array<{
    sub: (typeof subs.results)[number];
    periods: ReturnType<typeof planDueRecurringPeriods>;
  }> = [];
  let minServiceStartDate: string | null = null;
  let maxServiceStartDate: string | null = null;

  for (const sub of subs.results) {
    const dueOffsetDays = sub.due_offset_days_override ?? prefs.defaultDueOffsetDays;
    // Plan periods whose dueDate <= horizonEnd by passing synthetic localToday = horizonEnd
    const periods = planDueRecurringPeriods({
      anchorDate: sub.anchor_date,
      unit: sub.cycle_unit,
      interval: sub.cycle_interval,
      startIndex: sub.next_index,
      leadDays: sub.due_offset_days_override ?? prefs.defaultDueOffsetDays,
      dueOffsetDays,
      localToday: horizonEnd,
      maxPeriods: 1000,
    });
    plannedBySub.push({ sub, periods });
    for (const p of periods) {
      if (p.dueDate > horizonEnd) continue;
      if (minServiceStartDate === null || p.startDate < minServiceStartDate) {
        minServiceStartDate = p.startDate;
      }
      if (maxServiceStartDate === null || p.startDate > maxServiceStartDate) {
        maxServiceStartDate = p.startDate;
      }
    }
  }

  if (minServiceStartDate !== null && maxServiceStartDate !== null) {
    const boundedPayableKeys = await params.db
      .prepare(
        `SELECT b.subject_id, b.occurrence_key
         FROM bills b
         INNER JOIN subscriptions s ON s.id = b.subject_id
         WHERE b.direction = 'payable'
           AND b.subject_type = 'subscription'
           AND b.service_start_date >= ?
           AND b.service_start_date <= ?
           AND (s.default_account_id = ? OR s.default_account_id IS NULL)`,
      )
      .bind(minServiceStartDate, maxServiceStartDate, account.id)
      .all<{ subject_id: string; occurrence_key: string }>();
    for (const row of boundedPayableKeys.results) {
      existingKeysBySub.add(`${row.subject_id}:${row.occurrence_key}`);
    }
  }

  for (const { sub, periods } of plannedBySub) {

    for (const p of periods) {
      if (p.dueDate > horizonEnd) continue;
      if (existingKeysBySub.has(`${sub.id}:${p.occurrenceKey}`)) {
        continue;
      }
      const item: ForecastOutflowItem = {
        dueDate: p.dueDate,
        title: `${sub.name} (${p.startDate})`,
        amountMinor: sub.amount_minor,
        currencyCode: sub.currency_code,
        source: "scheduled_cycle",
      };
      if (sub.default_account_id === account.id) {
        assignedOutflows.push(item);
      } else if (sub.default_account_id === null) {
        unassignedPayables.push(item);
      }
    }
  }

  return computeAccountForecast({
    accountId: account.id,
    accountName: account.name,
    currencyCode: account.currencyCode,
    balanceEnabled: account.balanceEnabled,
    currentBalanceMinor: account.currentBalanceMinor,
    safetyMarginMinor: account.safetyMarginMinor,
    windowDays,
    assignedOutflows,
    unassignedPayables,
  });
}
