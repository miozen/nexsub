import { validateRateDecimal } from "../../domain/system/preferences";
import { isLocalIconKey } from "../../domain/system/referenceSeed";
import type { LocalIconKey } from "../../shared/api";
import { prepareAuditStatement } from "./audit";

export type MutationFailure = {
  ok: false;
  code: "BAD_INPUT" | "NOT_FOUND" | "CONFLICT" | "UNPROCESSABLE_ENTITY";
  message: string;
};

export type MutationSuccess = { ok: true };

export async function createCategory(params: {
  db: D1Database;
  name: string;
  iconKey: string;
  sortOrder?: number;
  requestId: string;
}): Promise<MutationSuccess | MutationFailure> {
  const name = params.name.trim();
  if (name.length < 1 || name.length > 40) {
    return { ok: false, code: "BAD_INPUT", message: "分类名称长度须为 1–40 个字符。" };
  }
  if (!isLocalIconKey(params.iconKey)) {
    return { ok: false, code: "BAD_INPUT", message: "请选择内置本地分类图标。" };
  }
  const sortOrder = params.sortOrder ?? 200;
  if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 9999) {
    return { ok: false, code: "BAD_INPUT", message: "排序权重须为 0–9999 的整数。" };
  }

  const id = `cat_${crypto.randomUUID().slice(0, 8)}`;
  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db
      .prepare(
        `INSERT INTO reference_categories (
           id, seed_key, name, icon_key, sort_order, is_builtin, is_active, created_at, updated_at
         ) VALUES (?, NULL, ?, ?, ?, 0, 1, ?, ?)`,
      )
      .bind(id, name, params.iconKey, sortOrder, nowIso, nowIso),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "reference.category.create",
      entityType: "reference_category",
      entityId: id,
      summary: `新增分类：${name}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
  return { ok: true };
}

export async function updateCategory(params: {
  db: D1Database;
  id: string;
  name?: string;
  iconKey?: LocalIconKey;
  sortOrder?: number;
  isActive?: boolean;
  requestId: string;
}): Promise<MutationSuccess | MutationFailure> {
  const existing = await params.db
    .prepare(
      `SELECT id, name, icon_key, sort_order, is_active FROM reference_categories WHERE id = ? LIMIT 1`,
    )
    .bind(params.id)
    .first<{
      id: string;
      name: string;
      icon_key: string;
      sort_order: number;
      is_active: number;
    }>();

  if (!existing) {
    return { ok: false, code: "NOT_FOUND", message: "分类不存在。" };
  }

  const name = params.name !== undefined ? params.name.trim() : existing.name;
  if (name.length < 1 || name.length > 40) {
    return { ok: false, code: "BAD_INPUT", message: "分类名称长度须为 1–40 个字符。" };
  }
  const iconKey = params.iconKey ?? existing.icon_key;
  if (!isLocalIconKey(iconKey)) {
    return { ok: false, code: "BAD_INPUT", message: "无效的本地图标标识。" };
  }
  const sortOrder = params.sortOrder ?? existing.sort_order;
  if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 9999) {
    return { ok: false, code: "BAD_INPUT", message: "排序权重须为 0–9999 的整数。" };
  }
  const isActive =
    params.isActive !== undefined ? (params.isActive ? 1 : 0) : existing.is_active;

  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db
      .prepare(
        `UPDATE reference_categories
         SET name = ?, icon_key = ?, sort_order = ?, is_active = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(name, iconKey, sortOrder, isActive, nowIso, params.id),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "reference.category.update",
      entityType: "reference_category",
      entityId: params.id,
      summary: `更新分类：${name}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
  return { ok: true };
}

export async function createPlatform(params: {
  db: D1Database;
  name: string;
  categoryId?: string | null;
  iconKey?: string | null;
  sortOrder?: number;
  requestId: string;
}): Promise<MutationSuccess | MutationFailure> {
  const name = params.name.trim();
  if (name.length < 1 || name.length > 50) {
    return { ok: false, code: "BAD_INPUT", message: "平台名称长度须为 1–50 个字符。" };
  }

  let categoryId: string | null = params.categoryId?.trim() || null;
  if (categoryId) {
    const cat = await params.db
      .prepare(`SELECT id FROM reference_categories WHERE id = ? LIMIT 1`)
      .bind(categoryId)
      .first<{ id: string }>();
    if (!cat) {
      return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "所属分类不存在。" };
    }
  } else {
    categoryId = null;
  }

  const iconKey: string | null = params.iconKey?.trim() || null;
  if (iconKey && !isLocalIconKey(iconKey)) {
    return { ok: false, code: "BAD_INPUT", message: "无效的本地图标标识。" };
  }

  const sortOrder = params.sortOrder ?? 200;
  if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 9999) {
    return { ok: false, code: "BAD_INPUT", message: "排序权重须为 0–9999 的整数。" };
  }

  const id = `plat_${crypto.randomUUID().slice(0, 8)}`;
  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db
      .prepare(
        `INSERT INTO reference_platforms (
           id, seed_key, name, category_id, icon_key, sort_order, is_builtin, is_active, created_at, updated_at
         ) VALUES (?, NULL, ?, ?, ?, ?, 0, 1, ?, ?)`,
      )
      .bind(id, name, categoryId, iconKey, sortOrder, nowIso, nowIso),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "reference.platform.create",
      entityType: "reference_platform",
      entityId: id,
      summary: `新增平台：${name}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
  return { ok: true };
}

export async function updatePlatform(params: {
  db: D1Database;
  id: string;
  name?: string;
  categoryId?: string | null;
  iconKey?: string | null;
  sortOrder?: number;
  isActive?: boolean;
  requestId: string;
}): Promise<MutationSuccess | MutationFailure> {
  const existing = await params.db
    .prepare(
      `SELECT id, name, category_id, icon_key, sort_order, is_active
       FROM reference_platforms WHERE id = ? LIMIT 1`,
    )
    .bind(params.id)
    .first<{
      id: string;
      name: string;
      category_id: string | null;
      icon_key: string | null;
      sort_order: number;
      is_active: number;
    }>();

  if (!existing) {
    return { ok: false, code: "NOT_FOUND", message: "平台不存在。" };
  }

  const name = params.name !== undefined ? params.name.trim() : existing.name;
  if (name.length < 1 || name.length > 50) {
    return { ok: false, code: "BAD_INPUT", message: "平台名称长度须为 1–50 个字符。" };
  }

  let categoryId =
    params.categoryId !== undefined ? params.categoryId?.trim() || null : existing.category_id;
  if (categoryId) {
    const cat = await params.db
      .prepare(`SELECT id FROM reference_categories WHERE id = ? LIMIT 1`)
      .bind(categoryId)
      .first<{ id: string }>();
    if (!cat) {
      return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "所属分类不存在。" };
    }
  } else {
    categoryId = null;
  }

  const iconKey =
    params.iconKey !== undefined ? params.iconKey?.trim() || null : existing.icon_key;
  if (iconKey && !isLocalIconKey(iconKey)) {
    return { ok: false, code: "BAD_INPUT", message: "无效的本地图标标识。" };
  }

  const sortOrder = params.sortOrder ?? existing.sort_order;
  if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 9999) {
    return { ok: false, code: "BAD_INPUT", message: "排序权重须为 0–9999 的整数。" };
  }
  const isActive =
    params.isActive !== undefined ? (params.isActive ? 1 : 0) : existing.is_active;

  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db
      .prepare(
        `UPDATE reference_platforms
         SET name = ?, category_id = ?, icon_key = ?, sort_order = ?, is_active = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(name, categoryId, iconKey, sortOrder, isActive, nowIso, params.id),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "reference.platform.update",
      entityType: "reference_platform",
      entityId: params.id,
      summary: `更新平台：${name}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
  return { ok: true };
}

export async function createCurrency(params: {
  db: D1Database;
  code: string;
  name: string;
  symbol: string;
  minorUnits: number;
  sortOrder?: number;
  requestId: string;
}): Promise<MutationSuccess | MutationFailure> {
  const code = params.code.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) {
    return { ok: false, code: "BAD_INPUT", message: "币种代码必须为 3 位大写字母（如 SGD）。" };
  }
  const name = params.name.trim();
  const symbol = params.symbol.trim();
  if (name.length < 1 || name.length > 30 || symbol.length < 1 || symbol.length > 8) {
    return { ok: false, code: "BAD_INPUT", message: "币种名称或符号长度不合法。" };
  }
  if (params.minorUnits !== 0 && params.minorUnits !== 2 && params.minorUnits !== 3) {
    return { ok: false, code: "BAD_INPUT", message: "最小单位小数位仅支持 0、2 或 3。" };
  }
  const sortOrder = params.sortOrder ?? 200;
  if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 9999) {
    return { ok: false, code: "BAD_INPUT", message: "排序权重须为 0–9999 的整数。" };
  }

  const nowIso = new Date().toISOString();
  try {
    await params.db.batch([
      params.db
        .prepare(
          `INSERT INTO reference_currencies (
             code, seed_key, name, symbol, minor_units, sort_order, is_builtin, is_active, created_at, updated_at
           ) VALUES (?, NULL, ?, ?, ?, ?, 0, 1, ?, ?)`,
        )
        .bind(code, name, symbol, params.minorUnits, sortOrder, nowIso, nowIso),
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: "reference.currency.create",
        entityType: "reference_currency",
        entityId: code,
        summary: `新增币种：${code} (${name})`,
        requestId: params.requestId,
        createdAt: nowIso,
      }),
    ]);
  } catch (error) {
    const msg = error instanceof Error ? error.message.toLowerCase() : "";
    if (msg.includes("unique") || msg.includes("primary key")) {
      return { ok: false, code: "CONFLICT", message: `币种 ${code} 已存在。` };
    }
    throw error;
  }
  return { ok: true };
}

export async function updateCurrency(params: {
  db: D1Database;
  code: string;
  name?: string;
  symbol?: string;
  sortOrder?: number;
  isActive?: boolean;
  requestId: string;
}): Promise<MutationSuccess | MutationFailure> {
  const code = params.code.trim().toUpperCase();
  const existing = await params.db
    .prepare(
      `SELECT code, name, symbol, sort_order, is_active FROM reference_currencies WHERE code = ? LIMIT 1`,
    )
    .bind(code)
    .first<{
      code: string;
      name: string;
      symbol: string;
      sort_order: number;
      is_active: number;
    }>();

  if (!existing) {
    return { ok: false, code: "NOT_FOUND", message: "币种不存在。" };
  }

  const isActive =
    params.isActive !== undefined ? (params.isActive ? 1 : 0) : existing.is_active;

  if (isActive === 0) {
    const pref = await params.db
      .prepare(`SELECT base_currency FROM preferences WHERE id = 1 LIMIT 1`)
      .first<{ base_currency: string }>();
    if (pref?.base_currency === code) {
      return {
        ok: false,
        code: "UNPROCESSABLE_ENTITY",
        message: "当前系统本位币不可停用，请先切换本位币。",
      };
    }
  }

  const name = params.name !== undefined ? params.name.trim() : existing.name;
  const symbol = params.symbol !== undefined ? params.symbol.trim() : existing.symbol;
  if (name.length < 1 || name.length > 30 || symbol.length < 1 || symbol.length > 8) {
    return { ok: false, code: "BAD_INPUT", message: "币种名称或符号长度不合法。" };
  }
  const sortOrder = params.sortOrder ?? existing.sort_order;
  if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 9999) {
    return { ok: false, code: "BAD_INPUT", message: "排序权重须为 0–9999 的整数。" };
  }

  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db
      .prepare(
        `UPDATE reference_currencies
         SET name = ?, symbol = ?, sort_order = ?, is_active = ?, updated_at = ?
         WHERE code = ?`,
      )
      .bind(name, symbol, sortOrder, isActive, nowIso, code),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "reference.currency.update",
      entityType: "reference_currency",
      entityId: code,
      summary: `更新币种：${code}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
  return { ok: true };
}

export async function deleteCurrency(params: {
  db: D1Database;
  code: string;
  requestId: string;
}): Promise<MutationSuccess | MutationFailure> {
  const code = params.code.trim().toUpperCase();
  const existing = await params.db
    .prepare(`SELECT code, name FROM reference_currencies WHERE code = ? LIMIT 1`)
    .bind(code)
    .first<{ code: string; name: string }>();

  if (!existing) {
    return { ok: false, code: "NOT_FOUND", message: "币种不存在。" };
  }

  const pref = await params.db
    .prepare(`SELECT base_currency FROM preferences WHERE id = 1 LIMIT 1`)
    .first<{ base_currency: string }>();
  if (pref?.base_currency === code) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: "当前系统本位币不可删除，请先切换本位币。",
    };
  }

  const refCheck = await params.db
    .prepare(
      `SELECT (
         EXISTS(SELECT 1 FROM subscriptions WHERE currency_code = ? LIMIT 1) OR
         EXISTS(SELECT 1 FROM cars WHERE currency_code = ? LIMIT 1) OR
         EXISTS(SELECT 1 FROM memberships WHERE currency_override = ? LIMIT 1) OR
         EXISTS(SELECT 1 FROM cycle_revisions WHERE new_currency_code = ? LIMIT 1) OR
         EXISTS(SELECT 1 FROM bills WHERE currency_code = ? LIMIT 1) OR
         EXISTS(SELECT 1 FROM bill_batches WHERE currency_code = ? LIMIT 1) OR
         EXISTS(SELECT 1 FROM payment_accounts WHERE currency_code = ? LIMIT 1) OR
         EXISTS(SELECT 1 FROM settlements WHERE bill_currency_code = ? LIMIT 1) OR
         EXISTS(SELECT 1 FROM payment_claims WHERE currency_code = ? LIMIT 1) OR
         EXISTS(SELECT 1 FROM cash_allocations WHERE account_currency_code = ? OR base_cost_currency_code = ? LIMIT 1) OR
         EXISTS(SELECT 1 FROM account_ledger WHERE currency_code = ? OR purchase_cost_currency_code = ? LIMIT 1) OR
         EXISTS(SELECT 1 FROM account_transfers WHERE from_currency_code = ? OR to_currency_code = ? LIMIT 1) OR
         EXISTS(SELECT 1 FROM exchange_rates WHERE from_currency = ? OR to_currency = ? LIMIT 1)
       ) AS is_used`,
    )
    .bind(
      code,
      code,
      code,
      code,
      code,
      code,
      code,
      code,
      code,
      code,
      code,
      code,
      code,
      code,
      code,
      code,
      code,
    )
    .first<{ is_used: number }>();

  if (refCheck && refCheck.is_used === 1) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: "该币种已被订阅、合租、账户、账单、流水或汇率引用，无法删除；如需隐藏请改用「停用」。",
    };
  }

  const nowIso = new Date().toISOString();
  try {
    await params.db.batch([
      params.db.prepare(`DELETE FROM reference_currencies WHERE code = ?`).bind(code),
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: "reference.currency.delete",
        entityType: "reference_currency",
        entityId: code,
        summary: `删除币种：${code} (${existing.name})`,
        requestId: params.requestId,
        createdAt: nowIso,
      }),
    ]);
  } catch (err) {
    const msg = err instanceof Error ? err.message.toLowerCase() : "";
    if (msg.includes("foreign key") || msg.includes("constraint")) {
      return {
        ok: false,
        code: "UNPROCESSABLE_ENTITY",
        message: "该币种已被历史数据引用，无法删除；如需隐藏请改用「停用」。",
      };
    }
    throw err;
  }
  return { ok: true };
}

export async function createRegion(params: {
  db: D1Database;
  code: string;
  name: string;
  sortOrder?: number;
  requestId: string;
}): Promise<MutationSuccess | MutationFailure> {
  const code = params.code.trim().toUpperCase();
  if (!/^[A-Z0-9_-]{2,16}$/.test(code)) {
    return { ok: false, code: "BAD_INPUT", message: "地区代码须为 2–16 位大写字母或数字。" };
  }
  const name = params.name.trim();
  if (name.length < 1 || name.length > 40) {
    return { ok: false, code: "BAD_INPUT", message: "地区名称长度须为 1–40 个字符。" };
  }
  const sortOrder = params.sortOrder ?? 200;
  if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 9999) {
    return { ok: false, code: "BAD_INPUT", message: "排序权重须为 0–9999 的整数。" };
  }

  const id = `reg_${crypto.randomUUID().slice(0, 8)}`;
  const nowIso = new Date().toISOString();
  try {
    await params.db.batch([
      params.db
        .prepare(
          `INSERT INTO reference_regions (
             id, seed_key, code, name, sort_order, is_builtin, is_active, created_at, updated_at
           ) VALUES (?, NULL, ?, ?, ?, 0, 1, ?, ?)`,
        )
        .bind(id, code, name, sortOrder, nowIso, nowIso),
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: "reference.region.create",
        entityType: "reference_region",
        entityId: id,
        summary: `新增订阅地区：${code} (${name})`,
        requestId: params.requestId,
        createdAt: nowIso,
      }),
    ]);
  } catch (error) {
    const msg = error instanceof Error ? error.message.toLowerCase() : "";
    if (msg.includes("unique")) {
      return { ok: false, code: "CONFLICT", message: `地区代码 ${code} 已存在。` };
    }
    throw error;
  }
  return { ok: true };
}

export async function updateRegion(params: {
  db: D1Database;
  id: string;
  name?: string;
  sortOrder?: number;
  isActive?: boolean;
  requestId: string;
}): Promise<MutationSuccess | MutationFailure> {
  const existing = await params.db
    .prepare(
      `SELECT id, code, name, sort_order, is_active FROM reference_regions WHERE id = ? LIMIT 1`,
    )
    .bind(params.id)
    .first<{
      id: string;
      code: string;
      name: string;
      sort_order: number;
      is_active: number;
    }>();

  if (!existing) {
    return { ok: false, code: "NOT_FOUND", message: "订阅地区不存在。" };
  }

  const name = params.name !== undefined ? params.name.trim() : existing.name;
  if (name.length < 1 || name.length > 40) {
    return { ok: false, code: "BAD_INPUT", message: "地区名称长度须为 1–40 个字符。" };
  }
  const sortOrder = params.sortOrder ?? existing.sort_order;
  if (!Number.isInteger(sortOrder) || sortOrder < 0 || sortOrder > 9999) {
    return { ok: false, code: "BAD_INPUT", message: "排序权重须为 0–9999 的整数。" };
  }
  const isActive =
    params.isActive !== undefined ? (params.isActive ? 1 : 0) : existing.is_active;

  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db
      .prepare(
        `UPDATE reference_regions
         SET name = ?, sort_order = ?, is_active = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(name, sortOrder, isActive, nowIso, params.id),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "reference.region.update",
      entityType: "reference_region",
      entityId: params.id,
      summary: `更新订阅地区：${existing.code}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
  return { ok: true };
}

export async function upsertExchangeRate(params: {
  db: D1Database;
  fromCurrency: string;
  toCurrency: string;
  rateDecimal: string;
  effectiveAt?: string;
  note?: string;
  requestId: string;
}): Promise<MutationSuccess | MutationFailure> {
  const from = params.fromCurrency.trim().toUpperCase();
  const to = params.toCurrency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(from) || !/^[A-Z]{3}$/.test(to)) {
    return { ok: false, code: "BAD_INPUT", message: "币种代码必须为 3 位大写字母。" };
  }
  if (from === to) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "源币种与目标币种不能相同。" };
  }

  const normalizedRate = validateRateDecimal(params.rateDecimal);
  if (!normalizedRate) {
    return {
      ok: false,
      code: "BAD_INPUT",
      message: "参考汇率须为大于 0 的定点十进制数字（最多 8 位小数）。",
    };
  }

  const [fromRow, toRow] = await Promise.all([
    params.db
      .prepare(`SELECT code FROM reference_currencies WHERE code = ? LIMIT 1`)
      .bind(from)
      .first<{ code: string }>(),
    params.db
      .prepare(`SELECT code FROM reference_currencies WHERE code = ? LIMIT 1`)
      .bind(to)
      .first<{ code: string }>(),
  ]);

  if (!fromRow || !toRow) {
    return { ok: false, code: "UNPROCESSABLE_ENTITY", message: "源币种或目标币种不存在。" };
  }

  const nowIso = new Date().toISOString();
  let effectiveAt = nowIso;
  if (params.effectiveAt && params.effectiveAt.trim().length > 0) {
    const parsed = Date.parse(params.effectiveAt.trim());
    if (!Number.isFinite(parsed)) {
      return { ok: false, code: "BAD_INPUT", message: "汇率生效时间格式无效。" };
    }
    effectiveAt = new Date(parsed).toISOString();
  }

  const note = (params.note ?? "").trim().slice(0, 120);
  const id = `rate_${crypto.randomUUID().slice(0, 8)}`;

  await params.db.batch([
    params.db
      .prepare(
        `INSERT INTO exchange_rates (
           id, from_currency, to_currency, rate_decimal, effective_at, source, note, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'manual', ?, ?, ?)
         ON CONFLICT(from_currency, to_currency) DO UPDATE SET
           rate_decimal = excluded.rate_decimal,
           effective_at = excluded.effective_at,
           note = excluded.note,
           updated_at = excluded.updated_at`,
      )
      .bind(id, from, to, normalizedRate, effectiveAt, note, nowIso, nowIso),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "reference.rate.upsert",
      entityType: "exchange_rate",
      entityId: `${from}->${to}`,
      summary: `设置参考汇率 1 ${from} = ${normalizedRate} ${to}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
  return { ok: true };
}

export async function deleteExchangeRate(params: {
  db: D1Database;
  id: string;
  requestId: string;
}): Promise<MutationSuccess | MutationFailure> {
  const existing = await params.db
    .prepare(
      `SELECT id, from_currency, to_currency FROM exchange_rates WHERE id = ? LIMIT 1`,
    )
    .bind(params.id)
    .first<{ id: string; from_currency: string; to_currency: string }>();

  if (!existing) {
    return { ok: false, code: "NOT_FOUND", message: "参考汇率记录不存在。" };
  }

  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db.prepare(`DELETE FROM exchange_rates WHERE id = ?`).bind(params.id),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "reference.rate.delete",
      entityType: "exchange_rate",
      entityId: params.id,
      summary: `移除参考汇率 ${existing.from_currency}->${existing.to_currency}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
  return { ok: true };
}

export async function deleteCategory(params: {
  db: D1Database;
  id: string;
  requestId: string;
}): Promise<MutationSuccess | MutationFailure> {
  const existing = await params.db
    .prepare(`SELECT id, name FROM reference_categories WHERE id = ? LIMIT 1`)
    .bind(params.id)
    .first<{ id: string; name: string }>();
  if (!existing) {
    return { ok: false, code: "NOT_FOUND", message: "分类不存在。" };
  }
  const [subRef, platRef] = await Promise.all([
    params.db
      .prepare(`SELECT COUNT(*) AS cnt FROM subscriptions WHERE category_id = ?`)
      .bind(params.id)
      .first<{ cnt: number }>(),
    params.db
      .prepare(`SELECT COUNT(*) AS cnt FROM reference_platforms WHERE category_id = ?`)
      .bind(params.id)
      .first<{ cnt: number }>(),
  ]);
  if ((subRef?.cnt ?? 0) > 0 || (platRef?.cnt ?? 0) > 0) {
    return {
      ok: false,
      code: "CONFLICT",
      message: `分类「${existing.name}」已被订阅或平台引用，无法删除，请改用停用。`,
    };
  }
  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db.prepare(`DELETE FROM reference_categories WHERE id = ?`).bind(params.id),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "reference.category.delete",
      entityType: "reference_category",
      entityId: params.id,
      summary: `删除未引用分类：${existing.name}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
  return { ok: true };
}

export async function deletePlatform(params: {
  db: D1Database;
  id: string;
  requestId: string;
}): Promise<MutationSuccess | MutationFailure> {
  const existing = await params.db
    .prepare(`SELECT id, name FROM reference_platforms WHERE id = ? LIMIT 1`)
    .bind(params.id)
    .first<{ id: string; name: string }>();
  if (!existing) {
    return { ok: false, code: "NOT_FOUND", message: "平台不存在。" };
  }
  const subRef = await params.db
    .prepare(`SELECT COUNT(*) AS cnt FROM subscriptions WHERE platform_id = ?`)
    .bind(params.id)
    .first<{ cnt: number }>();
  if ((subRef?.cnt ?? 0) > 0) {
    return {
      ok: false,
      code: "CONFLICT",
      message: `平台「${existing.name}」已被订阅引用，无法删除，请改用停用。`,
    };
  }
  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db.prepare(`DELETE FROM reference_platforms WHERE id = ?`).bind(params.id),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "reference.platform.delete",
      entityType: "reference_platform",
      entityId: params.id,
      summary: `删除未引用平台：${existing.name}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
  return { ok: true };
}

export async function deleteRegion(params: {
  db: D1Database;
  id: string;
  requestId: string;
}): Promise<MutationSuccess | MutationFailure> {
  const existing = await params.db
    .prepare(`SELECT id, code, name FROM reference_regions WHERE id = ? LIMIT 1`)
    .bind(params.id)
    .first<{ id: string; code: string; name: string }>();
  if (!existing) {
    return { ok: false, code: "NOT_FOUND", message: "订阅地区不存在。" };
  }
  const subRef = await params.db
    .prepare(`SELECT COUNT(*) AS cnt FROM subscriptions WHERE region_code = ?`)
    .bind(existing.code)
    .first<{ cnt: number }>();
  if ((subRef?.cnt ?? 0) > 0) {
    return {
      ok: false,
      code: "CONFLICT",
      message: `地区「${existing.code} · ${existing.name}」已被订阅引用，无法删除，请改用停用。`,
    };
  }
  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db.prepare(`DELETE FROM reference_regions WHERE id = ?`).bind(params.id),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "reference.region.delete",
      entityType: "reference_region",
      entityId: params.id,
      summary: `删除未引用地区：${existing.code} · ${existing.name}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);
  return { ok: true };
}
