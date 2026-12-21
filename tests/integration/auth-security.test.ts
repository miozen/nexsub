import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { hashPassword, verifyPassword } from "../../src/domain/auth/password";
import type { ApiErrorBody, ApiSuccess, SessionStatusData } from "../../src/shared/api";
import type { WorkerBindings } from "../../src/worker/env";
import { verifyActiveSession } from "../../src/worker/db/auth";
import { createApp } from "../../src/worker/http/app";

type D1Migration = Parameters<typeof applyD1Migrations>[1][number];

interface TestEnv extends WorkerBindings {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;
const BOOTSTRAP_SECRET = "bootstrap-secret-synthetic-99887766";
const RECOVERY_SECRET = "recovery-secret-synthetic-11223344";
const STRONG_PASS_1 = "NexSub#Owner2026!";
const STRONG_PASS_2 = "NexSub#Rotated2026!";
const STRONG_PASS_3 = "NexSub#Recovered2026!";

afterEach(async () => {
  await reset();
});

function extractCookiePair(setCookie: string | null): string {
  if (!setCookie) {
    throw new Error("Missing Set-Cookie header");
  }
  return setCookie.split(";")[0] ?? "";
}

describe("Owner Auth, Sessions, CSRF, Rate Limiting, and Recovery (AC-H07 / AC-01)", () => {
  it("runs PBKDF2-SHA256 inside workerd runtime cleanly", async () => {
    const start = performance.now();
    const record = await hashPassword(STRONG_PASS_1);
    const ok = await verifyPassword(STRONG_PASS_1, record);
    const elapsedMs = performance.now() - start;
    expect(ok).toBe(true);
    expect(elapsedMs).toBeGreaterThanOrEqual(0);
  });

  it("rejects setup without secret, with wrong secret, or with concurrent replay", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const app = createApp();

    // Missing ADMIN_BOOTSTRAP_SECRET in env
    const noSecretResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/auth/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bootstrapSecret: BOOTSTRAP_SECRET,
          password: STRONG_PASS_1,
        }),
      }),
      { ...testEnv, ADMIN_BOOTSTRAP_SECRET: undefined },
    );
    expect(noSecretResp.status).toBe(503);

    // Wrong bootstrap secret
    const wrongResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/auth/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bootstrapSecret: "wrong-secret-000000",
          password: STRONG_PASS_1,
        }),
      }),
      { ...testEnv, ADMIN_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET },
    );
    expect(wrongResp.status).toBe(403);

    // Weak password rejected
    const weakResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/auth/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bootstrapSecret: BOOTSTRAP_SECRET,
          password: "weak",
        }),
      }),
      { ...testEnv, ADMIN_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET },
    );
    expect(weakResp.status).toBe(400);

    // Concurrent setup race: only 1 may succeed
    const configuredEnv: TestEnv = {
      ...testEnv,
      ADMIN_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET,
    };
    const [r1, r2] = await Promise.all([
      app.fetch(
        new Request("https://nexsub.local/api/v1/auth/setup", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            bootstrapSecret: BOOTSTRAP_SECRET,
            password: STRONG_PASS_1,
          }),
        }),
        configuredEnv,
      ),
      app.fetch(
        new Request("https://nexsub.local/api/v1/auth/setup", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            bootstrapSecret: BOOTSTRAP_SECRET,
            password: STRONG_PASS_1,
          }),
        }),
        configuredEnv,
      ),
    ]);

    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([201, 409]);

    const winner = r1.status === 201 ? r1 : r2;
    const setCookie = winner.headers.get("set-cookie");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Secure");

    const body = (await winner.json()) as ApiSuccess<SessionStatusData>;
    expect(body.data.initialized).toBe(true);
    expect(body.data.authenticated).toBe(true);
    expect(body.data.csrfToken).toBeTruthy();
  });

  it("enforces login rate limiting, CSRF, same-origin, password rotation, and session revocation", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const app = createApp();
    const configuredEnv: TestEnv = {
      ...testEnv,
      ADMIN_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET,
    };

    const setupResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/auth/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bootstrapSecret: BOOTSTRAP_SECRET,
          password: STRONG_PASS_1,
        }),
      }),
      configuredEnv,
    );
    expect(setupResp.status).toBe(201);
    const setupBody = (await setupResp.json()) as ApiSuccess<SessionStatusData>;
    const initialCookie = extractCookiePair(setupResp.headers.get("set-cookie"));
    const initialCsrf = setupBody.data.csrfToken ?? "";

    // Unauthenticated access rejected
    const unauthSettings = await app.fetch(
      new Request("https://nexsub.local/api/v1/settings"),
      configuredEnv,
    );
    expect(unauthSettings.status).toBe(401);

    // Cross-origin state-changing request rejected even with valid cookie & CSRF
    const crossOriginResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/settings", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example",
          Cookie: initialCookie,
          "X-CSRF-Token": initialCsrf,
        },
        body: JSON.stringify({ expectedVersion: 1, theme: "dark" }),
      }),
      configuredEnv,
    );
    expect(crossOriginResp.status).toBe(403);
    const crossErr = (await crossOriginResp.json()) as ApiErrorBody;
    expect(crossErr.error.code).toBe("CSRF_FAILED");

    // Missing CSRF header rejected
    const missingCsrfResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/settings", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://nexsub.local",
          Cookie: initialCookie,
        },
        body: JSON.stringify({ expectedVersion: 1, theme: "dark" }),
      }),
      configuredEnv,
    );
    expect(missingCsrfResp.status).toBe(403);

    // Brute-force login attempts trigger 429 lockout on 5th failure
    for (let i = 1; i <= 4; i += 1) {
      const failResp = await app.fetch(
        new Request("https://nexsub.local/api/v1/auth/login", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "CF-Connecting-IP": "198.51.100.10",
          },
          body: JSON.stringify({ password: "WrongPassword#000" }),
        }),
        configuredEnv,
      );
      expect(failResp.status).toBe(401);
    }

    const lockResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.10",
        },
        body: JSON.stringify({ password: "WrongPassword#000" }),
      }),
      configuredEnv,
    );
    expect(lockResp.status).toBe(429);
    expect(Number(lockResp.headers.get("retry-after"))).toBeGreaterThan(0);

    // Even valid password from locked IP is blocked during lockout
    const blockedValidResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.10",
        },
        body: JSON.stringify({ password: STRONG_PASS_1 }),
      }),
      configuredEnv,
    );
    expect(blockedValidResp.status).toBe(429);

    // Different IP can log in cleanly and gets a second session
    const loginResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "CF-Connecting-IP": "198.51.100.20",
        },
        body: JSON.stringify({ password: STRONG_PASS_1 }),
      }),
      configuredEnv,
    );
    expect(loginResp.status).toBe(200);
    const secondCookie = extractCookiePair(loginResp.headers.get("set-cookie"));
    const secondBody = (await loginResp.json()) as ApiSuccess<SessionStatusData>;
    const secondCsrf = secondBody.data.csrfToken ?? "";

    // Change password using second session -> revokes both old sessions and rotates
    const pwdResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/auth/password", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: secondCookie,
          "X-CSRF-Token": secondCsrf,
        },
        body: JSON.stringify({
          currentPassword: STRONG_PASS_1,
          newPassword: STRONG_PASS_2,
        }),
      }),
      configuredEnv,
    );
    expect(pwdResp.status).toBe(200);
    const rotatedCookie = extractCookiePair(pwdResp.headers.get("set-cookie"));
    const rotatedBody = (await pwdResp.json()) as ApiSuccess<SessionStatusData>;
    const rotatedCsrf = rotatedBody.data.csrfToken ?? "";

    // Both old cookies are now rejected
    expect(
      (
        await app.fetch(
          new Request("https://nexsub.local/api/v1/settings", {
            headers: { Cookie: initialCookie },
          }),
          configuredEnv,
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await app.fetch(
          new Request("https://nexsub.local/api/v1/settings", {
            headers: { Cookie: secondCookie },
          }),
          configuredEnv,
        )
      ).status,
    ).toBe(401);

    // Rotated cookie works, then revoke all sessions -> rejected
    const okSettings = await app.fetch(
      new Request("https://nexsub.local/api/v1/settings", {
        headers: { Cookie: rotatedCookie },
      }),
      configuredEnv,
    );
    expect(okSettings.status).toBe(200);

    const revokeAllResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/auth/sessions/revoke", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: rotatedCookie,
          "X-CSRF-Token": rotatedCsrf,
        },
        body: JSON.stringify({ currentPassword: STRONG_PASS_2 }),
      }),
      configuredEnv,
    );
    expect(revokeAllResp.status).toBe(200);

    expect(
      (
        await app.fetch(
          new Request("https://nexsub.local/api/v1/settings", {
            headers: { Cookie: rotatedCookie },
          }),
          configuredEnv,
        )
      ).status,
    ).toBe(401);
  });

  it("enforces single-use, expiry, and concurrency protection on deployment recovery", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const app = createApp();
    const baseEnv: TestEnv = {
      ...testEnv,
      ADMIN_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET,
      ADMIN_RECOVERY_SECRET: RECOVERY_SECRET,
      ADMIN_RECOVERY_EXPIRES_AT: new Date(Date.now() + 3600_000).toISOString(),
    };

    const setupResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/auth/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bootstrapSecret: BOOTSTRAP_SECRET,
          password: STRONG_PASS_1,
        }),
      }),
      baseEnv,
    );
    expect(setupResp.status).toBe(201);
    const activeCookie = extractCookiePair(setupResp.headers.get("set-cookie"));

    // Expired recovery secret rejected
    const expiredResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/auth/recover", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          recoverySecret: RECOVERY_SECRET,
          newPassword: STRONG_PASS_3,
        }),
      }),
      {
        ...baseEnv,
        ADMIN_RECOVERY_EXPIRES_AT: new Date(Date.now() - 60_000).toISOString(),
      },
    );
    expect(expiredResp.status).toBe(403);

    // Concurrent recovery race: only 1 succeeds
    const [rec1, rec2] = await Promise.all([
      app.fetch(
        new Request("https://nexsub.local/api/v1/auth/recover", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            recoverySecret: RECOVERY_SECRET,
            newPassword: STRONG_PASS_3,
          }),
        }),
        baseEnv,
      ),
      app.fetch(
        new Request("https://nexsub.local/api/v1/auth/recover", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            recoverySecret: RECOVERY_SECRET,
            newPassword: STRONG_PASS_3,
          }),
        }),
        baseEnv,
      ),
    ]);
    expect([rec1.status, rec2.status].sort()).toEqual([200, 403]);

    // Reuse of same recovery secret rejected
    const reuseResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/auth/recover", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          recoverySecret: RECOVERY_SECRET,
          newPassword: STRONG_PASS_3,
        }),
      }),
      baseEnv,
    );
    expect(reuseResp.status).toBe(403);

    // Old session revoked and old password invalid; new password works
    expect(
      (
        await app.fetch(
          new Request("https://nexsub.local/api/v1/settings", {
            headers: { Cookie: activeCookie },
          }),
          baseEnv,
        )
      ).status,
    ).toBe(401);

    const newLoginResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: STRONG_PASS_3 }),
      }),
      baseEnv,
    );
    expect(newLoginResp.status).toBe(200);
  });

  it("issues Session Cookie with 30-minute sliding idle timeout by default and persistent Max-Age cookie when rememberMe is true", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const app = createApp();
    const configuredEnv: TestEnv = {
      ...testEnv,
      ADMIN_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET,
    };

    const setupResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/auth/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bootstrapSecret: BOOTSTRAP_SECRET,
          password: STRONG_PASS_1,
        }),
      }),
      configuredEnv,
    );
    expect(setupResp.status).toBe(201);
    const setupSetCookie = setupResp.headers.get("set-cookie") ?? "";
    expect(setupSetCookie).not.toContain("Max-Age=");

    // 1. Default login (rememberMe omitted / false) -> Session Cookie + 30 min sliding idle timeout
    const tempLoginResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: STRONG_PASS_1 }),
      }),
      configuredEnv,
    );
    expect(tempLoginResp.status).toBe(200);
    const tempSetCookie = tempLoginResp.headers.get("set-cookie") ?? "";
    expect(tempSetCookie).toContain("HttpOnly");
    expect(tempSetCookie).not.toContain("Max-Age=");
    const tempBody = (await tempLoginResp.json()) as ApiSuccess<SessionStatusData>;
    expect(tempBody.data.session?.rememberMe).toBe(false);
    expect(tempBody.data.session?.idleTimeoutSeconds).toBe(1800);

    const tempToken = extractCookiePair(tempSetCookie).split("=")[1] ?? "";
    const createdMs = Date.parse(tempBody.data.session!.createdAt);

    // Active at +20 min -> stays valid and slides expiration forward
    const activeAt20 = await verifyActiveSession(
      testEnv.DB,
      tempToken,
      new Date(createdMs + 20 * 60 * 1000),
    );
    expect(activeAt20).not.toBeNull();
    expect(activeAt20?.session.rememberMe).toBe(false);

    // Still active at +40 min (20 min after previous activity)
    const activeAt40 = await verifyActiveSession(
      testEnv.DB,
      tempToken,
      new Date(createdMs + 40 * 60 * 1000),
    );
    expect(activeAt40).not.toBeNull();

    // Idle for 31 min after +40 min (at +71 min) -> automatically expired
    const expiredAt71 = await verifyActiveSession(
      testEnv.DB,
      tempToken,
      new Date(createdMs + 71 * 60 * 1000),
    );
    expect(expiredAt71).toBeNull();

    // 2. Remembered login (rememberMe: true) -> Persistent Max-Age Cookie + survives >30 min idle
    const remLoginResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: STRONG_PASS_1, rememberMe: true }),
      }),
      configuredEnv,
    );
    expect(remLoginResp.status).toBe(200);
    const remSetCookie = remLoginResp.headers.get("set-cookie") ?? "";
    expect(remSetCookie).toContain("Max-Age=604800");
    const remBody = (await remLoginResp.json()) as ApiSuccess<SessionStatusData>;
    expect(remBody.data.session?.rememberMe).toBe(true);
    expect(remBody.data.session?.idleTimeoutSeconds).toBeNull();

    const remToken = extractCookiePair(remSetCookie).split("=")[1] ?? "";
    const remCreatedMs = Date.parse(remBody.data.session!.createdAt);
    const activeAfter2Hours = await verifyActiveSession(
      testEnv.DB,
      remToken,
      new Date(remCreatedMs + 2 * 60 * 60 * 1000),
    );
    expect(activeAfter2Hours).not.toBeNull();
    expect(activeAfter2Hours?.session.rememberMe).toBe(true);
  });
});
