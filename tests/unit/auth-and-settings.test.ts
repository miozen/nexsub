import { describe, expect, it } from "vitest";
import {
  KDF_ALGORITHM,
  KDF_ITERATIONS,
  hashPassword,
  timingSafeEqualStrings,
  validatePasswordStrength,
  verifyPassword,
} from "../../src/domain/auth/password";
import {
  DEFAULT_PREFERENCES,
  validatePreferencesUpdate,
  validateRateDecimal,
} from "../../src/domain/system/preferences";
import {
  DEFAULT_CATEGORIES,
  DEFAULT_CURRENCIES,
  DEFAULT_PLATFORMS,
  DEFAULT_REGIONS,
  resolvePlatformIconKey,
} from "../../src/domain/system/referenceSeed";

describe("password policy and WebCrypto PBKDF2 KDF", () => {
  it("rejects weak passwords and accepts strong ones", () => {
    expect(validatePasswordStrength("").valid).toBe(false);
    expect(validatePasswordStrength("Short1!").valid).toBe(false);
    expect(validatePasswordStrength("123456789012").valid).toBe(false);
    expect(validatePasswordStrength("password1234").valid).toBe(false);
    expect(validatePasswordStrength("onlylowercaseletters").valid).toBe(false);

    expect(validatePasswordStrength("NexSub#Owner2026!").valid).toBe(true);
    expect(validatePasswordStrength("correcthorse99batterystaple").valid).toBe(true);
  });

  it("hashes and verifies passwords with constant-time comparison", async () => {
    const record = await hashPassword("NexSub#Owner2026!");
    expect(record.algorithm).toBe(KDF_ALGORITHM);
    expect(record.iterations).toBe(KDF_ITERATIONS);
    expect(record.saltHex.length).toBe(32);
    expect(record.hashHex.length).toBe(64);

    expect(await verifyPassword("NexSub#Owner2026!", record)).toBe(true);
    expect(await verifyPassword("WrongPassword#2026", record)).toBe(false);
    expect(
      await verifyPassword("NexSub#Owner2026!", { ...record, iterations: 1000 }),
    ).toBe(false);

    expect(await timingSafeEqualStrings("abc123", "abc123")).toBe(true);
    expect(await timingSafeEqualStrings("abc123", "abc124")).toBe(false);
    expect(await timingSafeEqualStrings("abc", "abcdef")).toBe(false);
  });
});

describe("reference data seed definitions and preferences rules", () => {
  it("contains all required preset categories, platforms, currencies, and regions", () => {
    expect(DEFAULT_CATEGORIES.length).toBe(10);
    expect(DEFAULT_PLATFORMS.length).toBe(12);
    expect(DEFAULT_PLATFORMS.map((p) => p.name)).toEqual(
      expect.arrayContaining([
        "YouTube",
        "Netflix",
        "Spotify",
        "ChatGPT",
        "Apple",
        "Microsoft",
        "Google",
        "Cloudflare",
        "Disney+",
        "HBO Max",
        "Prime Video",
        "Hami Video",
      ]),
    );

    const activeCurrencyCodes = DEFAULT_CURRENCIES.filter((c) => c.isActive).map(
      (c) => c.code,
    );
    expect(activeCurrencyCodes).toEqual(
      expect.arrayContaining([
        "CNY",
        "USD",
        "PHP",
        "TRY",
        "IDR",
        "VND",
        "HKD",
        "EUR",
        "TWD",
        "INR",
      ]),
    );
    expect(DEFAULT_CURRENCIES.find((c) => c.code === "VND")?.minorUnits).toBe(0);
    expect(DEFAULT_REGIONS.length).toBeGreaterThanOrEqual(10);
  });

  it("resolves platform fallback icon from category or package", () => {
    expect(resolvePlatformIconKey("film", "music")).toBe("film");
    expect(resolvePlatformIconKey(null, "bot")).toBe("bot");
    expect(resolvePlatformIconKey(null, null)).toBe("package");
    expect(resolvePlatformIconKey("invalid-icon", null)).toBe("package");
  });

  it("validates preferences invariants (timezone, lead >= due offset, notify time)", () => {
    const base = {
      ...DEFAULT_PREFERENCES,
      version: 1,
      updatedAt: "2026-12-15T00:00:00.000Z",
    };

    const valid = validatePreferencesUpdate(base, {
      expectedVersion: 1,
      timezone: "America/Los_Angeles",
      defaultLeadDays: 10,
      defaultDueOffsetDays: 2,
      defaultDailyNotifyTime: "08:30",
    });
    expect(valid.ok).toBe(true);

    const badTz = validatePreferencesUpdate(base, {
      expectedVersion: 1,
      timezone: "Mars/Olympus",
    });
    expect(badTz.ok).toBe(false);

    const badOffsets = validatePreferencesUpdate(base, {
      expectedVersion: 1,
      defaultLeadDays: 2,
      defaultDueOffsetDays: 5,
    });
    expect(badOffsets.ok).toBe(false);

    const badTime = validatePreferencesUpdate(base, {
      expectedVersion: 1,
      defaultDailyNotifyTime: "25:99",
    });
    expect(badTime.ok).toBe(false);
  });

  it("validates fixed-point positive exchange rate strings", () => {
    expect(validateRateDecimal("7.25")).toBe("7.25");
    expect(validateRateDecimal("007.2500")).toBe("7.2500");
    expect(validateRateDecimal("0")).toBeNull();
    expect(validateRateDecimal("0.00")).toBeNull();
    expect(validateRateDecimal("-1.2")).toBeNull();
    expect(validateRateDecimal("1e5")).toBeNull();
    expect(validateRateDecimal("NaN")).toBeNull();
  });
});
