import { describe, expect, it } from "vitest";
import {
  computeCyclePeriod,
  computeInitialScheduleIndex,
  computeOccurrenceStart,
  getLocalDateInTimezone,
  isBillOverdue,
  planDueRecurringPeriods,
} from "../../src/domain/cycles/calendar";
import {
  isValidLosslessTgId,
  resolveInheritedOffsets,
  validateCarCapacity,
} from "../../src/domain/subscriptions/rules";

describe("calendar anchor arithmetic (AC-H05 / AC-M07)", () => {
  it("preserves month-end anchor across short February and restores 31st", () => {
    expect(computeOccurrenceStart("2026-01-31", "month", 1, 0)).toBe("2026-01-31");
    expect(computeOccurrenceStart("2026-01-31", "month", 1, 1)).toBe("2026-02-28");
    expect(computeOccurrenceStart("2026-01-31", "month", 1, 2)).toBe("2026-03-31");
    expect(computeOccurrenceStart("2026-01-31", "month", 1, 3)).toBe("2026-04-30");
    expect(computeOccurrenceStart("2026-01-31", "month", 1, 4)).toBe("2026-05-31");
  });

  it("preserves leap day Feb 29 on yearly cycles", () => {
    expect(computeOccurrenceStart("2024-02-29", "year", 1, 0)).toBe("2024-02-29");
    expect(computeOccurrenceStart("2024-02-29", "year", 1, 1)).toBe("2025-02-28");
    expect(computeOccurrenceStart("2024-02-29", "year", 1, 2)).toBe("2026-02-28");
    expect(computeOccurrenceStart("2024-02-29", "year", 1, 3)).toBe("2027-02-28");
    expect(computeOccurrenceStart("2024-02-29", "year", 1, 4)).toBe("2028-02-29");
  });

  it("computes issueDate, dueDate, and local-timezone overdue strictly after dueDate ends", () => {
    const period = computeCyclePeriod({
      anchorDate: "2026-12-24",
      unit: "month",
      interval: 1,
      index: 0,
      leadDays: 7,
      dueOffsetDays: 2,
    });
    expect(period.startDate).toBe("2026-12-24");
    expect(period.endDate).toBe("2027-01-24");
    expect(period.issueDate).toBe("2026-12-17");
    expect(period.dueDate).toBe("2026-12-22");

    // 2026-12-22 23:30 Asia/Shanghai is 2026-12-22 15:30Z -> still Dec 22 in Shanghai (not overdue)
    const lateEveningShanghai = new Date("2026-12-22T15:30:00.000Z");
    const shanghaiDay = getLocalDateInTimezone("Asia/Shanghai", lateEveningShanghai);
    expect(shanghaiDay).toBe("2026-12-22");
    expect(isBillOverdue(period.dueDate, "pending", shanghaiDay)).toBe(false);

    // 2026-12-23 00:05 Asia/Shanghai -> overdue
    const nextDayShanghai = getLocalDateInTimezone(
      "Asia/Shanghai",
      new Date("2026-12-22T16:05:00.000Z"),
    );
    expect(nextDayShanghai).toBe("2026-12-23");
    expect(isBillOverdue(period.dueDate, "pending", nextDayShanghai)).toBe(true);
  });

  it("advances past paid bill dates to next upcoming occurrence while preserving anchor day", () => {
    expect(
      computeInitialScheduleIndex({
        anchorDate: "2026-12-07",
        unit: "month",
        interval: 2,
        referenceToday: "2026-12-16",
        advancePastPeriods: true,
      }),
    ).toEqual({ nextIndex: 1, nextStartDate: "2027-02-07" });

    expect(
      computeInitialScheduleIndex({
        anchorDate: "2026-12-07",
        unit: "month",
        interval: 1,
        referenceToday: "2026-12-16",
        advancePastPeriods: true,
      }),
    ).toEqual({ nextIndex: 1, nextStartDate: "2027-01-07" });

    expect(
      computeInitialScheduleIndex({
        anchorDate: "2026-09-07",
        unit: "month",
        interval: 2,
        referenceToday: "2026-12-16",
        advancePastPeriods: true,
      }),
    ).toEqual({ nextIndex: 2, nextStartDate: "2027-01-07" });

    expect(
      computeInitialScheduleIndex({
        anchorDate: "2026-12-25",
        unit: "month",
        interval: 2,
        referenceToday: "2026-12-16",
        advancePastPeriods: true,
      }),
    ).toEqual({ nextIndex: 0, nextStartDate: "2026-12-25" });

    expect(
      computeInitialScheduleIndex({
        anchorDate: "2026-12-07",
        unit: "month",
        interval: 2,
        referenceToday: "2026-12-16",
        advancePastPeriods: false,
      }),
    ).toEqual({ nextIndex: 0, nextStartDate: "2026-12-07" });
  });

  it("plans missed periods up to localToday without crossing stopBeforeDate", () => {
    const periods = planDueRecurringPeriods({
      anchorDate: "2026-10-01",
      unit: "month",
      interval: 1,
      startIndex: 0,
      leadDays: 7,
      dueOffsetDays: 0,
      localToday: "2026-12-15",
      stopBeforeDate: "2026-12-01",
    });
    expect(periods.map((p) => p.startDate)).toEqual(["2026-10-01", "2026-11-01"]);
  });
});

describe("car capacity, offset inheritance, and TG ID rules", () => {
  it("derives available external seats and rejects over-allocation", () => {
    const ok = validateCarCapacity(
      {
        totalCapacity: 6,
        reservedOwnerSeats: 1,
        reservedPendingSeats: 1,
        disabledSeats: 1,
      },
      2,
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.summary.externalTotalCapacity).toBe(4);
      expect(ok.summary.availableSeats).toBe(1);
    }

    const overflow = validateCarCapacity(
      {
        totalCapacity: 6,
        reservedOwnerSeats: 1,
        reservedPendingSeats: 1,
        disabledSeats: 1,
      },
      4,
    );
    expect(overflow.ok).toBe(false);
  });

  it("resolves hierarchical lead/due offsets and validates lossless TG IDs", () => {
    const inherited = resolveInheritedOffsets({
      overrides: [
        { leadDays: null, dueOffsetDays: 2 },
        { leadDays: 10, dueOffsetDays: null },
      ],
      systemLeadDays: 7,
      systemDueOffsetDays: 0,
    });
    expect(inherited).toEqual({ ok: true, leadDays: 10, dueOffsetDays: 2 });

    const invalid = resolveInheritedOffsets({
      overrides: [{ leadDays: 1, dueOffsetDays: 5 }],
      systemLeadDays: 7,
      systemDueOffsetDays: 0,
    });
    expect(invalid.ok).toBe(false);

    expect(isValidLosslessTgId("9007199254740993123")).toBe(true);
    expect(isValidLosslessTgId("-1001234567890")).toBe(true);
    expect(isValidLosslessTgId("alice")).toBe(false);
  });
});
