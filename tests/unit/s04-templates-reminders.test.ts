import { describe, expect, it } from "vitest";
import {
  computeOutboxBackoffSeconds,
  evaluateLocalNotifyWindow,
  isHeartbeatStale,
  sanitizeBotErrorMessage,
} from "../../src/domain/notifications/reminders";
import {
  DEFAULT_TEMPLATE_VALUES,
  escapeTgHtml,
  formatMinorAmount,
  renderGroupBatchMessage,
  splitMessageWithoutTruncation,
} from "../../src/domain/notifications/templates";

describe("S04 Templates, Safe Escaping, Splitting & Reminder Logic (AC-M01, AC-M09, AC-M11, AC-L04)", () => {
  it("escapes HTML/script injection and renders attendant & plain themes with per-member periods", () => {
    expect(escapeTgHtml(`<script>alert("xss")</script> & 'ok'`)).toBe(
      "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; &#39;ok&#39;",
    );
    expect(formatMinorAmount(2500000, "VND", 0)).toBe("2500000 VND");
    expect(formatMinorAmount(1505, "CNY", 2)).toBe("15.05 CNY");

    const rendered = renderGroupBatchMessage({
      carTitle: "Stream <Family>",
      startDate: "2026-12-15",
      dueDate: "2026-12-15",
      currencyCode: "CNY",
      minorUnits: 2,
      batchStatus: "open",
      theme: "attendant",
      template: {
        titleTemplate: "{{carTitle}} <img src=x onerror=1>",
        openingTemplate: "请 {{salutation}} 付款 {{unknownVar}}",
        closingTemplate: DEFAULT_TEMPLATE_VALUES.closingTemplate,
        salutation: "乘员",
        hideOptionalSummary: false,
      },
      members: [
        {
          billId: "b1",
          memberDisplayName: "季付成员",
          serviceStartDate: "2026-12-15",
          serviceEndDate: "2027-03-15",
          finalAmountMinor: 4500,
          netSettledMinor: 0,
          remainingMinor: 4500,
          displayStatus: "pending",
          hasPendingClaim: false,
        },
        {
          billId: "b2",
          memberDisplayName: "年付成员",
          serviceStartDate: "2026-12-15",
          serviceEndDate: "2027-12-15",
          finalAmountMinor: 15000,
          netSettledMinor: 15000,
          remainingMinor: 0,
          displayStatus: "settled",
          hasPendingClaim: false,
        },
      ],
      hasQr: true,
    });

    expect(rendered.text).toContain("[乘务播报]");
    expect(rendered.text).not.toContain("<script>");
    expect(rendered.text).toContain("&lt;img src=x onerror=1&gt;");
    expect(rendered.text).toContain("2026-12-15 ~ 2027-03-15");
    expect(rendered.text).toContain("2026-12-15 ~ 2027-12-15");
    expect(rendered.text).toContain("￥45.00");
    expect(rendered.text).toContain("￥150.00");
    expect(rendered.text).not.toContain("CNY");
    expect(rendered.mode).toBe("photo_caption");
    expect(rendered.buttonsRemoved).toBe(false);

    const plainRendered = renderGroupBatchMessage({
      carTitle: "Plain Car",
      startDate: "2026-12-15",
      dueDate: "2026-12-15",
      currencyCode: "CNY",
      minorUnits: 2,
      batchStatus: "open",
      theme: "plain",
      template: {
        titleTemplate: DEFAULT_TEMPLATE_VALUES.titleTemplate,
        openingTemplate: DEFAULT_TEMPLATE_VALUES.openingTemplate,
        closingTemplate: DEFAULT_TEMPLATE_VALUES.closingTemplate,
        salutation: "车友",
        hideOptionalSummary: false,
      },
      members: [
        {
          billId: "b_left",
          memberDisplayName: "下车成员",
          serviceStartDate: "2026-12-15",
          serviceEndDate: "2027-01-15",
          finalAmountMinor: 1800,
          netSettledMinor: 0,
          remainingMinor: 0,
          displayStatus: "voided",
          hasPendingClaim: false,
          leaveConflict: true,
        },
      ],
      hasQr: false,
    });
    expect(plainRendered.text).toContain("18.00 CNY");
    expect(plainRendered.text).toContain("🚪 已下车");
    expect(plainRendered.text).not.toContain("已下车关闭");
  });

  it("degrades long QR caption to text_plus_photo_reply and splits long lists without truncating amounts", () => {
    const manyMembers = Array.from({ length: 28 }, (_, i) => ({
      billId: `b_${i}`,
      memberDisplayName: `合租成员编号_${i + 1}`,
      serviceStartDate: "2026-12-15",
      serviceEndDate: "2027-01-15",
      finalAmountMinor: 1850,
      netSettledMinor: 0,
      remainingMinor: 1850,
      displayStatus: "pending" as const,
      hasPendingClaim: false,
    }));

    const rendered = renderGroupBatchMessage({
      carTitle: "Large Family Group",
      startDate: "2026-12-15",
      dueDate: "2026-12-15",
      currencyCode: "CNY",
      minorUnits: 2,
      batchStatus: "open",
      theme: "plain",
      template: {
        titleTemplate: DEFAULT_TEMPLATE_VALUES.titleTemplate,
        openingTemplate: DEFAULT_TEMPLATE_VALUES.openingTemplate,
        closingTemplate: DEFAULT_TEMPLATE_VALUES.closingTemplate,
        salutation: "车友",
        hideOptionalSummary: true,
      },
      members: manyMembers,
      hasQr: true,
    });

    expect(rendered.mode).toBe("text_plus_photo_reply");
    expect(rendered.text).not.toContain("本批应收");
    // Mandatory status + due date + unified period + every single member line preserved intact
    expect(rendered.text).toContain("状态：");
    expect(rendered.text).toContain("周期：<code>2026-12-15 ~ 2027-01-15</code>");
    // Period should appear once in header, not repeated on every uniform member line
    expect(rendered.text.split("2026-12-15 ~ 2027-01-15").length - 1).toBe(1);
    expect(rendered.text).toContain("⬜ 待付款 ｜ <code>18.50 CNY</code> ｜ <b>合租成员编号_28</b>");
    const chunks = splitMessageWithoutTruncation(rendered.text, 500);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("\n")).toBe(rendered.text);
  });

  it("computes backoff honoring retry_after, evaluates 09:00 local window, heartbeat staleness, and redacts bot tokens", () => {
    expect(computeOutboxBackoffSeconds(1)).toBe(60);
    expect(computeOutboxBackoffSeconds(2, 300)).toBe(300);

    // 2026-12-15T01:05:00Z = 09:05 Asia/Shanghai
    const at0905 = evaluateLocalNotifyWindow(
      "Asia/Shanghai",
      "09:00",
      new Date("2026-12-15T01:05:00Z"),
    );
    expect(at0905.localDate).toBe("2026-12-15");
    expect(at0905.windowReached).toBe(true);

    // 2026-12-15T00:30:00Z = 08:30 Asia/Shanghai
    const at0830 = evaluateLocalNotifyWindow(
      "Asia/Shanghai",
      "09:00",
      new Date("2026-12-15T00:30:00Z"),
    );
    expect(at0830.windowReached).toBe(false);

    expect(isHeartbeatStale(null)).toBe(true);
    expect(
      isHeartbeatStale(
        "2026-12-15T00:00:00Z",
        new Date("2026-12-15T02:20:00Z"),
      ),
    ).toBe(true);
    expect(
      isHeartbeatStale(
        "2026-12-15T01:00:00Z",
        new Date("2026-12-15T02:00:00Z"),
      ),
    ).toBe(false);

    const sanitized = sanitizeBotErrorMessage(
      "Failed calling https://api.telegram.org/bot123456:ABCdef_XYZ/getMe",
      "123456:ABCdef_XYZ",
    );
    expect(sanitized).not.toContain("123456:ABCdef_XYZ");
  });
});
