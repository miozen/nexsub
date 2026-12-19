import { describe, expect, it } from "vitest";
import {
  formatCsvDocument,
  parseSubscriptionsCsvPreview,
  sanitizeCsvCell,
} from "../../src/domain/reporting/csv";
import {
  allocateAmountByOverlapDays,
  buildCalendarBuckets,
  computeCoverageRatioPercent,
} from "../../src/domain/reporting/finance";

describe("S05 Financial Accrual Amortization & Safe CSV Logic (AC-M05, AC-M12, AC-08)", () => {
  it("amortizes annual fee across 12 months by exact overlap days with zero rounding drift on last bucket", () => {
    const buckets = buildCalendarBuckets("month", "2026-01-01", "2026-12-31");
    expect(buckets).toHaveLength(12);

    // 100.00 CNY (10000 minor) annual fee over [2026-01-01, 2027-01-01) — 365 days, prime remainder
    const alloc = allocateAmountByOverlapDays({
      totalMinor: 10000,
      periodStart: "2026-01-01",
      periodEnd: "2027-01-01",
      isOneTimeOrPoint: false,
      buckets,
    });

    expect(alloc.size).toBe(12);
    const totalAllocated = Array.from(alloc.values()).reduce((a, b) => a + b, 0);
    expect(totalAllocated).toBe(10000);
    // Feb has 28 days < Jan 31 days; Dec receives rounding remainder
    expect((alloc.get("2026-02") ?? 0) < (alloc.get("2026-01") ?? 0)).toBe(true);
  });

  it("assigns one_time bills strictly to their single occurrence bucket and returns null coverage when cost is 0", () => {
    const buckets = buildCalendarBuckets("month", "2026-01-01", "2026-03-31");
    const alloc = allocateAmountByOverlapDays({
      totalMinor: 5000,
      periodStart: "2026-02-14",
      periodEnd: null,
      isOneTimeOrPoint: true,
      buckets,
    });
    expect(alloc.get("2026-01")).toBeUndefined();
    expect(alloc.get("2026-02")).toBe(5000);
    expect(alloc.get("2026-03")).toBeUndefined();

    expect(computeCoverageRatioPercent(0, 3000)).toBeNull();
    expect(computeCoverageRatioPercent(3000, 2000)).toBe(66.7);
  });

  it("defuses CSV formula injection on export and rejects malicious or duplicate import rows", () => {
    expect(sanitizeCsvCell("=CMD('calc')")).toBe("'=CMD('calc')");
    expect(sanitizeCsvCell("  +1+1")).toBe("'  +1+1");
    expect(sanitizeCsvCell("@SUM(A1:A2)")).toBe("'@SUM(A1:A2)");
    expect(sanitizeCsvCell("Normal Text")).toBe("Normal Text");

    const doc = formatCsvDocument(
      ["name", "amount", "refund", "malicious"],
      [["=1+1", "10.00", "-12.34", "-1+1"]],
    );
    expect(doc.startsWith("\uFEFF")).toBe(true);
    expect(doc).toContain("'=1+1,10.00,-12.34,'-1+1");

    const csvInput = [
      "name,businessType,billingMode,amountDecimal,currencyCode,cycleUnit,cycleInterval,anchorDate,platformName,categoryName",
      "Valid Sub,personal,recurring,15.00,CNY,month,1,2026-12-01,Google,云存储",
      "Valid Sub,personal,recurring,15.00,CNY,month,1,2026-12-01,Google,云存储",
      "=HYPERLINK(\"http://evil\"),personal,recurring,15.00,CNY,month,1,2026-12-01,Google,云存储",
      "Bad Currency,personal,recurring,10.00,ZZZ,month,1,2026-12-01,,",
    ].join("\n");

    const preview = parseSubscriptionsCsvPreview({
      csvText: csvInput,
      currencyMinorUnits: new Map([
        ["CNY", 2],
        ["USD", 2],
      ]),
      existingFingerprints: new Set(),
    });

    expect(preview).toHaveLength(4);
    expect(preview[0]?.status).toBe("valid");
    expect(preview[1]?.status).toBe("duplicate");
    expect(preview[2]?.status).toBe("error");
    expect(preview[3]?.status).toBe("error");
  });
});
