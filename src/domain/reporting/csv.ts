import type { BillingMode, BusinessType, CsvImportPreviewRow, CycleUnit } from "../../shared/api";
import { isValidIsoDate } from "../cycles/calendar";
import { MAX_SAFE_MINOR_AMOUNT } from "../subscriptions/rules";

const FORMULA_TRIGGER_RE = /^[\s\uFEFF]*[=+\-@\t\r]/;

/**
 * Defuse Excel / spreadsheet formula injection (D216, AC-M12).
 * Prefixes cells starting with `=`, `+`, `-`, `@`, tab, or CR (even after leading spaces)
 * with an apostrophe `'` unless it's a pure numeric literal (e.g. `-12.34` numeric value).
 */
export function sanitizeCsvCell(raw: string, allowNegativeNumeric: boolean = false): string {
  const str = String(raw);
  if (allowNegativeNumeric && /^-?\d+(?:\.\d+)?$/.test(str.trim())) {
    return str.trim();
  }
  if (FORMULA_TRIGGER_RE.test(str)) {
    return `'${str}`;
  }
  return str;
}

function escapeCsvField(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

/**
 * Format UTF-8 BOM CSV compatible with Excel and LibreOffice, protecting all string
 * fields against formula execution (D215, D216, AC-M12).
 */
export function formatCsvDocument(
  headers: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<string | number | null | undefined>>,
): string {
  const headerLine = headers.map((h) => escapeCsvField(sanitizeCsvCell(h))).join(",");
  const dataLines = rows.map((row) =>
    row
      .map((cell) => {
        if (cell === null || cell === undefined) return "";
        if (typeof cell === "number") {
          return Number.isFinite(cell) ? String(cell) : "";
        }
        return escapeCsvField(sanitizeCsvCell(cell, true));
      })
      .join(","),
  );
  return `\uFEFF${[headerLine, ...dataLines].join("\r\n")}\r\n`;
}

/**
 * RFC-4180 CSV parser supporting UTF-8 BOM, CRLF/LF, and quoted embedded commas/quotes.
 */
export function parseCsvMatrix(rawText: string): string[][] {
  const text = rawText.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }

  return rows.filter((r) => r.some((c) => c.trim().length > 0));
}

function parseDecimalToMinor(raw: string, minorUnits: number): number | null {
  const trimmed = raw.trim();
  if (!/^\d{1,12}(?:\.\d{1,6})?$/.test(trimmed)) {
    return null;
  }
  const [intPart = "0", fracPart = ""] = trimmed.split(".");
  if (fracPart.length > minorUnits) {
    return null;
  }
  const padded = fracPart.padEnd(minorUnits, "0");
  const big = BigInt(`${intPart}${padded}`);
  const num = Number(big);
  if (!Number.isSafeInteger(num) || num < 0 || num > MAX_SAFE_MINOR_AMOUNT) {
    return null;
  }
  return num;
}

const VALID_BUSINESS_TYPES = new Set<BusinessType>([
  "personal",
  "shared_host",
  "shared_participant",
]);
const VALID_BILLING_MODES = new Set<BillingMode>([
  "recurring",
  "free",
  "one_time",
  "lifetime",
]);
const VALID_CYCLE_UNITS = new Set<CycleUnit>([
  "day",
  "week",
  "month",
  "quarter",
  "year",
]);

export function parseSubscriptionsCsvPreview(params: {
  csvText: string;
  currencyMinorUnits: ReadonlyMap<string, number>;
  existingFingerprints: ReadonlySet<string>;
}): CsvImportPreviewRow[] {
  const matrix = parseCsvMatrix(params.csvText);
  if (matrix.length < 2) {
    return [];
  }

  const headerRow = (matrix[0] ?? []).map((h) => h.trim().toLowerCase());
  const idx = (aliases: string[]): number => {
    for (const a of aliases) {
      const found = headerRow.indexOf(a.toLowerCase());
      if (found >= 0) return found;
    }
    return -1;
  };

  const cName = idx(["name", "名称", "订阅名称"]);
  const cBiz = idx(["businesstype", "business_type", "业务类型"]);
  const cMode = idx(["billingmode", "billing_mode", "计费方式"]);
  const cAmount = idx(["amount", "amountdecimal", "金额", "原币金额"]);
  const cCurrency = idx(["currency", "currencycode", "currency_code", "币种"]);
  const cUnit = idx(["cycleunit", "cycle_unit", "周期单位"]);
  const cInterval = idx(["cycleinterval", "cycle_interval", "周期数"]);
  const cAnchor = idx(["anchordate", "anchor_date", "锚点日期", "开始日期"]);
  const cPlatform = idx(["platform", "platformname", "平台"]);
  const cCategory = idx(["category", "categoryname", "分类"]);

  const seenInFile = new Set<string>();
  const out: CsvImportPreviewRow[] = [];

  for (let i = 1; i < matrix.length && i <= 500; i += 1) {
    const r = matrix[i] ?? [];
    const get = (col: number): string => (col >= 0 ? (r[col] ?? "").trim() : "");

    const rawName = get(cName);
    const bizRaw = (get(cBiz) || "personal") as BusinessType;
    const modeRaw = (get(cMode) || "recurring") as BillingMode;
    const currencyRaw = (get(cCurrency) || "CNY").toUpperCase();
    const amountRaw = get(cAmount) || "0";
    const unitRaw = (get(cUnit) || "month") as CycleUnit;
    const intervalRaw = get(cInterval) || "1";
    const anchorRaw = get(cAnchor);
    const platformRaw = get(cPlatform);
    const categoryRaw = get(cCategory);

    // Reject dangerous formula payloads in imported text cells (AC-M12)
    if (
      FORMULA_TRIGGER_RE.test(rawName) ||
      FORMULA_TRIGGER_RE.test(platformRaw) ||
      FORMULA_TRIGGER_RE.test(categoryRaw)
    ) {
      out.push({
        rowNumber: i + 1,
        status: "error",
        message: "拒绝导入包含公式前缀 (=, +, -, @) 的可疑文本单元格。",
        name: rawName.slice(0, 60),
        businessType: "personal",
        billingMode: "recurring",
        amountMinor: 0,
        currencyCode: currencyRaw,
        cycleUnit: "month",
        cycleInterval: 1,
        anchorDate: anchorRaw,
        platformName: platformRaw,
        categoryName: categoryRaw,
      });
      continue;
    }

    const errors: string[] = [];
    if (rawName.length < 1 || rawName.length > 80) errors.push("名称长度须为 1–80");
    if (!VALID_BUSINESS_TYPES.has(bizRaw)) errors.push("无效业务类型");
    if (!VALID_BILLING_MODES.has(modeRaw)) errors.push("无效计费方式");
    const minorUnits = params.currencyMinorUnits.get(currencyRaw);
    if (minorUnits === undefined) errors.push(`未知或未启用币种 ${currencyRaw}`);
    const amountMinor =
      minorUnits !== undefined ? parseDecimalToMinor(amountRaw, minorUnits) : null;
    if (amountMinor === null) errors.push("金额格式或精度无效");
    if (modeRaw === "free" && amountMinor !== 0) errors.push("免费计费金额须为 0");
    if (!VALID_CYCLE_UNITS.has(unitRaw)) errors.push("无效周期单位");
    const interval = Number.parseInt(intervalRaw, 10);
    if (!Number.isSafeInteger(interval) || interval < 1 || interval > 120) {
      errors.push("周期数须为 1–120 整数");
    }
    if (!isValidIsoDate(anchorRaw)) errors.push("锚点日期须为 yyyy-MM-dd");

    if (errors.length > 0) {
      out.push({
        rowNumber: i + 1,
        status: "error",
        message: errors.join("；"),
        name: rawName,
        businessType: VALID_BUSINESS_TYPES.has(bizRaw) ? bizRaw : "personal",
        billingMode: VALID_BILLING_MODES.has(modeRaw) ? modeRaw : "recurring",
        amountMinor: amountMinor ?? 0,
        currencyCode: currencyRaw,
        cycleUnit: VALID_CYCLE_UNITS.has(unitRaw) ? unitRaw : "month",
        cycleInterval: Number.isSafeInteger(interval) && interval > 0 ? interval : 1,
        anchorDate: anchorRaw,
        platformName: platformRaw,
        categoryName: categoryRaw,
      });
      continue;
    }

    const fp = `${rawName.toLowerCase()}|${bizRaw}|${modeRaw}|${anchorRaw}`;
    const isDuplicate =
      params.existingFingerprints.has(fp) || seenInFile.has(fp);
    seenInFile.add(fp);

    out.push({
      rowNumber: i + 1,
      status: isDuplicate ? "duplicate" : "valid",
      message: isDuplicate ? "已存在同名称/类型/起始日订阅，将跳过" : "校验通过",
      name: rawName,
      businessType: bizRaw,
      billingMode: modeRaw,
      amountMinor: amountMinor ?? 0,
      currencyCode: currencyRaw,
      cycleUnit: unitRaw,
      cycleInterval: interval,
      anchorDate: anchorRaw,
      platformName: platformRaw,
      categoryName: categoryRaw,
    });
  }

  return out;
}

export const SUBSCRIPTIONS_CSV_TEMPLATE =
  "\uFEFFname,businessType,billingMode,amountDecimal,currencyCode,cycleUnit,cycleInterval,anchorDate,platformName,categoryName\r\n" +
  "示例云存储,personal,recurring,15.00,CNY,month,1,2026-12-15,Google,云存储\r\n";
