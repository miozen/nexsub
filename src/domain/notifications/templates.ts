import type { MessageTheme, RenderedBatchPreview } from "../../shared/api";

export const TELEGRAM_CAPTION_SAFE_LIMIT = 950;
export const TELEGRAM_MESSAGE_SAFE_LIMIT = 3800;

export const DEFAULT_TEMPLATE_VALUES = {
  defaultTheme: "attendant" as MessageTheme,
  titleTemplate: "{{carTitle}} · {{startDate}} 账单",
  openingTemplate: "各位{{salutation}}请核对本期分摊，完成付款后点击下方按钮确认。",
  closingTemplate: "感谢配合，如有疑问请联系管理员。",
  salutation: "车友",
  hideOptionalSummary: false,
} as const;

export interface BatchMemberRenderLine {
  billId: string;
  memberDisplayName: string;
  serviceStartDate: string;
  serviceEndDate: string | null;
  finalAmountMinor: number;
  netSettledMinor: number;
  remainingMinor: number;
  displayStatus: "pending" | "partial" | "settled" | "voided";
  hasPendingClaim: boolean;
  leaveConflict?: boolean;
}

export interface BatchRenderInput {
  carTitle: string;
  startDate: string;
  dueDate: string;
  currencyCode: string;
  minorUnits?: number;
  batchStatus: "open" | "settled" | "voided";
  theme: MessageTheme;
  template: {
    titleTemplate: string;
    openingTemplate: string;
    closingTemplate: string;
    salutation: string;
    hideOptionalSummary: boolean;
  };
  members: BatchMemberRenderLine[];
  hasQr: boolean;
}

export function escapeTgHtml(input: string): string {
  return input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/**
 * Format integer minor amount into decimal string without floating-point arithmetic.
 */
export function formatMinorAmount(
  minor: number,
  currencyCode: string,
  minorUnits: number = 2,
): string {
  const safe = Number.isSafeInteger(minor) ? minor : 0;
  const sign = safe < 0 ? "-" : "";
  const abs = Math.abs(safe);

  if (minorUnits <= 0) {
    return `${sign}${abs} ${currencyCode}`;
  }
  const scale = 10n ** BigInt(minorUnits);
  const absBig = BigInt(abs);
  const whole = absBig / scale;
  const frac = String(absBig % scale).padStart(minorUnits, "0");
  return `${sign}${whole.toString()}.${frac} ${currencyCode}`;
}

export function renderWhitelistedTemplate(
  rawTemplate: string,
  vars: Record<string, string>,
  fallback: string,
): string {
  const source = rawTemplate.trim().length > 0 ? rawTemplate.trim() : fallback;
  const escaped = escapeTgHtml(source);
  return escaped.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_full, key: string) => {
    const val = vars[key];
    return val !== undefined ? escapeTgHtml(val) : "";
  });
}

function formatBatchAmount(
  minor: number,
  currencyCode: string,
  minorUnits: number,
  theme: MessageTheme,
): string {
  if (theme === "attendant" && currencyCode.toUpperCase() === "CNY") {
    const safe = Number.isSafeInteger(minor) ? minor : 0;
    const sign = safe < 0 ? "-" : "";
    const abs = Math.abs(safe);
    if (minorUnits <= 0) {
      return `${sign}￥${abs}`;
    }
    const scale = 10n ** BigInt(minorUnits);
    const absBig = BigInt(abs);
    const whole = absBig / scale;
    const frac = String(absBig % scale).padStart(minorUnits, "0");
    return `${sign}￥${whole.toString()}.${frac}`;
  }
  return formatMinorAmount(minor, currencyCode, minorUnits);
}

function memberStatusLabel(line: BatchMemberRenderLine): string {
  if (line.displayStatus === "voided") {
    return line.leaveConflict ? "🚪 已下车" : "🚫 已作废";
  }
  if (line.displayStatus === "settled") return "✅ 已结清";
  if (line.hasPendingClaim) return "⏳ 待审核";
  if (line.displayStatus === "partial") return "🟡 部分付";
  return "⬜ 待付款";
}

function formatMemberPeriod(line: BatchMemberRenderLine): string {
  return line.serviceEndDate
    ? `${line.serviceStartDate} ~ ${line.serviceEndDate}`
    : line.serviceStartDate;
}

function resolvePrimaryPeriod(members: BatchMemberRenderLine[]): string | null {
  const active = members.filter((m) => m.displayStatus !== "voided");
  const pool = active.length > 0 ? active : members;
  if (pool.length === 0) return null;

  const counts = new Map<string, number>();
  for (const m of pool) {
    const p = formatMemberPeriod(m);
    counts.set(p, (counts.get(p) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = -1;
  for (const [period, count] of counts.entries()) {
    if (count > bestCount) {
      best = period;
      bestCount = count;
    }
  }
  return best;
}

function batchStatusText(status: "open" | "settled" | "voided"): string {
  if (status === "settled") return "全部结清";
  if (status === "voided") return "已作废";
  return "收款中";
}

/**
 * Render a group bill batch message safely (D165–175, D272, AC-M01, AC-M09, AC-L04).
 * Never emits platform_account, private_note, or subscription purchase cost.
 */
export function renderGroupBatchMessage(
  input: BatchRenderInput,
): RenderedBatchPreview & { chunks: string[] } {
  const minorUnits = input.minorUnits ?? 2;
  const totalFinalMinor = input.members
    .filter((m) => m.displayStatus !== "voided")
    .reduce((sum, m) => sum + m.finalAmountMinor, 0);
  const totalRemainingMinor = input.members
    .filter((m) => m.displayStatus !== "voided")
    .reduce((sum, m) => sum + m.remainingMinor, 0);

  const vars: Record<string, string> = {
    carTitle: input.carTitle,
    startDate: input.startDate,
    dueDate: input.dueDate,
    currency: input.currencyCode,
    batchStatus: batchStatusText(input.batchStatus),
    memberCount: String(input.members.length),
    salutation: input.template.salutation.trim() || DEFAULT_TEMPLATE_VALUES.salutation,
  };

  const title = renderWhitelistedTemplate(
    input.template.titleTemplate,
    vars,
    DEFAULT_TEMPLATE_VALUES.titleTemplate,
  );
  const opening = renderWhitelistedTemplate(
    input.template.openingTemplate,
    vars,
    DEFAULT_TEMPLATE_VALUES.openingTemplate,
  );
  const closing = renderWhitelistedTemplate(
    input.template.closingTemplate,
    vars,
    DEFAULT_TEMPLATE_VALUES.closingTemplate,
  );

  const allButtonsRemoved =
    input.batchStatus !== "open" ||
    input.members.every((m) => m.remainingMinor <= 0 || m.displayStatus === "voided" || m.hasPendingClaim);

  const lines: string[] = [];
  if (input.theme === "attendant") {
    lines.push(`🚆 <b>[乘务播报] ${title}</b>`);
    lines.push(opening);
  } else {
    lines.push(`<b>${title}</b>`);
    lines.push(opening);
  }

  const primaryPeriod = resolvePrimaryPeriod(input.members);

  lines.push("");
  // Mandatory non-hideable schedule & summary block (D170/D171)
  lines.push(
    `状态：<b>${escapeTgHtml(batchStatusText(input.batchStatus))}</b> ｜ 截止：<code>${escapeTgHtml(input.dueDate)}</code>`,
  );
  if (primaryPeriod) {
    lines.push(`周期：<code>${escapeTgHtml(primaryPeriod)}</code>`);
  }
  if (!input.template.hideOptionalSummary) {
    lines.push(
      `本批应收：<b>${escapeTgHtml(formatBatchAmount(totalFinalMinor, input.currencyCode, minorUnits, input.theme))}</b> ｜ 剩余待收：<b>${escapeTgHtml(formatBatchAmount(totalRemainingMinor, input.currencyCode, minorUnits, input.theme))}</b>`,
    );
  }

  lines.push("");
  lines.push("<b>成员明细：</b>");
  const formattedAmounts = input.members.map((m) =>
    formatBatchAmount(m.finalAmountMinor, input.currencyCode, minorUnits, input.theme),
  );
  const maxAmountLen = formattedAmounts.reduce((max, s) => Math.max(max, s.length), 0);

  for (let i = 0; i < input.members.length; i += 1) {
    const m = input.members[i]!;
    const period = formatMemberPeriod(m);
    const statusLabel = memberStatusLabel(m);
    const paddedAmount = formattedAmounts[i]!.padStart(maxAmountLen, " ");

    const extras: string[] = [];
    if (m.displayStatus === "partial" || (m.remainingMinor !== m.finalAmountMinor && m.remainingMinor > 0)) {
      extras.push(`待付 ${formatBatchAmount(m.remainingMinor, input.currencyCode, minorUnits, input.theme)}`);
    }
    if (primaryPeriod && period !== primaryPeriod) {
      extras.push(period);
    }
    const suffix = extras.length > 0 ? `（${escapeTgHtml(extras.join(" · "))}）` : "";

    lines.push(
      `${statusLabel} ｜ <code>${escapeTgHtml(paddedAmount)}</code> ｜ <b>${escapeTgHtml(m.memberDisplayName)}</b>${suffix}`,
    );
  }

  if (closing.length > 0) {
    lines.push("");
    lines.push(closing);
  }

  const fullText = lines.join("\n");
  const mode: RenderedBatchPreview["mode"] = !input.hasQr
    ? "single_message"
    : fullText.length <= TELEGRAM_CAPTION_SAFE_LIMIT
      ? "photo_caption"
      : "text_plus_photo_reply";

  const chunks = splitMessageWithoutTruncation(fullText, TELEGRAM_MESSAGE_SAFE_LIMIT);

  return {
    text: fullText,
    mode,
    buttonsRemoved: allButtonsRemoved,
    chunks,
  };
}

/**
 * Split overly long text on line boundaries so amounts, periods, and member rows
 * are never cut mid-line (D173, AC-M09).
 */
export function splitMessageWithoutTruncation(
  text: string,
  maxLength: number = TELEGRAM_MESSAGE_SAFE_LIMIT,
): string[] {
  if (text.length <= maxLength) {
    return [text];
  }
  const chunks: string[] = [];
  const rawLines = text.split("\n");
  let current = "";

  for (const line of rawLines) {
    const candidate = current.length === 0 ? line : `${current}\n${line}`;
    if (candidate.length <= maxLength) {
      current = candidate;
    } else {
      if (current.length > 0) {
        chunks.push(current);
      }
      if (line.length <= maxLength) {
        current = line;
      } else {
        // Fallback hard split only if single line exceeds limit
        for (let i = 0; i < line.length; i += maxLength) {
          chunks.push(line.slice(i, i + maxLength));
        }
        current = "";
      }
    }
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks.length > 0 ? chunks : [text];
}
