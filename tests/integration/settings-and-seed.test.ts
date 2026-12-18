import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ApiSuccess,
  OpsStatusData,
  ReferenceDataBundle,
  SessionStatusData,
  SystemPreferences,
} from "../../src/shared/api";
import type { WorkerBindings } from "../../src/worker/env";
import { createApp } from "../../src/worker/http/app";

type D1Migration = Parameters<typeof applyD1Migrations>[1][number];

interface TestEnv extends WorkerBindings {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;
const BOOTSTRAP_SECRET = "bootstrap-secret-synthetic-99887766";
const OWNER_PASSWORD = "NexSub#Owner2026!";

afterEach(async () => {
  await reset();
});

async function setupAuthenticatedClient(app: ReturnType<typeof createApp>): Promise<{
  env: TestEnv;
  cookie: string;
  csrf: string;
}> {
  const configuredEnv: TestEnv = {
    ...testEnv,
    ADMIN_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET,
  };
  const resp = await app.fetch(
    new Request("https://nexsub.local/api/v1/auth/setup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        bootstrapSecret: BOOTSTRAP_SECRET,
        password: OWNER_PASSWORD,
      }),
    }),
    configuredEnv,
  );
  const body = (await resp.json()) as ApiSuccess<SessionStatusData>;
  const cookie = resp.headers.get("set-cookie")?.split(";")[0] ?? "";
  return {
    env: configuredEnv,
    cookie,
    csrf: body.data.csrfToken ?? "",
  };
}

describe("Settings, Reference Data Seed, Exchange Rates, and Maintenance Gate (AC-13 / AC-L03 / AC-H08)", () => {
  it("seeds preset reference data and never overwrites user edits on repeat seed (AC-L03)", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const app = createApp();
    const client = await setupAuthenticatedClient(app);

    const refResp1 = await app.fetch(
      new Request("https://nexsub.local/api/v1/reference-data", {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    expect(refResp1.status).toBe(200);
    const bundle1 = ((await refResp1.json()) as ApiSuccess<ReferenceDataBundle>).data;
    expect(bundle1.categories.length).toBe(10);
    expect(bundle1.platforms.length).toBe(12);
    expect(bundle1.currencies.filter((c) => c.isActive).length).toBe(10);

    // User edits YouTube name and deactivates Hami Video
    const yt = bundle1.platforms.find((p) => p.seedKey === "youtube");
    const hami = bundle1.platforms.find((p) => p.seedKey === "hami_video");
    expect(yt).toBeDefined();
    expect(hami).toBeDefined();

    await app.fetch(
      new Request(
        `https://nexsub.local/api/v1/reference-data/platforms/${yt?.id}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Cookie: client.cookie,
            "X-CSRF-Token": client.csrf,
          },
          body: JSON.stringify({ name: "YouTube Family" }),
        },
      ),
      client.env,
    );
    await app.fetch(
      new Request(
        `https://nexsub.local/api/v1/reference-data/platforms/${hami?.id}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Cookie: client.cookie,
            "X-CSRF-Token": client.csrf,
          },
          body: JSON.stringify({ isActive: false }),
        },
      ),
      client.env,
    );

    // Repeat seed must not overwrite user edits or reactivate deactivated items
    const reseedResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/reference-data/seed", {
        method: "POST",
        headers: {
          Cookie: client.cookie,
          "X-CSRF-Token": client.csrf,
        },
      }),
      client.env,
    );
    expect(reseedResp.status).toBe(200);
    const reseedBody = (
      (await reseedResp.json()) as ApiSuccess<{ bundle: ReferenceDataBundle }>
    ).data;

    const ytAfter = reseedBody.bundle.platforms.find((p) => p.seedKey === "youtube");
    const hamiAfter = reseedBody.bundle.platforms.find((p) => p.seedKey === "hami_video");
    expect(ytAfter?.name).toBe("YouTube Family");
    expect(hamiAfter?.isActive).toBe(false);
  });

  it("manages settings with optimistic version locking, restore defaults, and custom reference data", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const app = createApp();
    const client = await setupAuthenticatedClient(app);

    // Update settings
    const patchResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/settings", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Cookie: client.cookie,
          "X-CSRF-Token": client.csrf,
        },
        body: JSON.stringify({
          expectedVersion: 1,
          timezone: "Asia/Tokyo",
          baseCurrency: "USD",
          theme: "dark",
          defaultLeadDays: 10,
          defaultDueOffsetDays: 3,
        }),
      }),
      client.env,
    );
    expect(patchResp.status).toBe(200);
    const updated = ((await patchResp.json()) as ApiSuccess<SystemPreferences>).data;
    expect(updated.version).toBe(2);
    expect(updated.baseCurrency).toBe("USD");
    expect(updated.timezone).toBe("Asia/Tokyo");

    // Stale expectedVersion rejected with 409 CONFLICT
    const staleResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/settings", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Cookie: client.cookie,
          "X-CSRF-Token": client.csrf,
        },
        body: JSON.stringify({ expectedVersion: 1, theme: "light" }),
      }),
      client.env,
    );
    expect(staleResp.status).toBe(409);

    // Cannot deactivate current baseCurrency (USD)
    const disableBaseResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/reference-data/currencies/USD", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Cookie: client.cookie,
          "X-CSRF-Token": client.csrf,
        },
        body: JSON.stringify({ isActive: false }),
      }),
      client.env,
    );
    expect(disableBaseResp.status).toBe(422);

    // Add custom platform without explicit icon -> inherits category icon
    const addPlatResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/reference-data/platforms", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: client.cookie,
          "X-CSRF-Token": client.csrf,
        },
        body: JSON.stringify({
          name: "Claude Pro",
          categoryId: "cat_ai_tools",
        }),
      }),
      client.env,
    );
    expect(addPlatResp.status).toBe(201);
    const afterPlat = ((await addPlatResp.json()) as ApiSuccess<ReferenceDataBundle>).data;
    const claude = afterPlat.platforms.find((p) => p.name === "Claude Pro");
    expect(claude?.effectiveIconKey).toBe("bot");

    // Add manual exchange rate
    const rateResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/rates", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: client.cookie,
          "X-CSRF-Token": client.csrf,
        },
        body: JSON.stringify({
          fromCurrency: "USD",
          toCurrency: "CNY",
          rateDecimal: "7.25",
          note: "参考",
        }),
      }),
      client.env,
    );
    expect(rateResp.status).toBe(200);
    const afterRate = ((await rateResp.json()) as ApiSuccess<ReferenceDataBundle>).data;
    expect(afterRate.exchangeRates[0]?.rateDecimal).toBe("7.25");

    // Restore defaults requires password and preserves owner_auth + custom reference data
    const badRestore = await app.fetch(
      new Request("https://nexsub.local/api/v1/settings/restore-defaults", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: client.cookie,
          "X-CSRF-Token": client.csrf,
        },
        body: JSON.stringify({ currentPassword: "WrongPassword#1" }),
      }),
      client.env,
    );
    expect(badRestore.status).toBe(401);

    const okRestore = await app.fetch(
      new Request("https://nexsub.local/api/v1/settings/restore-defaults", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: client.cookie,
          "X-CSRF-Token": client.csrf,
        },
        body: JSON.stringify({ currentPassword: OWNER_PASSWORD }),
      }),
      client.env,
    );
    expect(okRestore.status).toBe(200);
    const restored = ((await okRestore.json()) as ApiSuccess<SystemPreferences>).data;
    expect(restored.baseCurrency).toBe("CNY");
    expect(restored.timezone).toBe("Asia/Shanghai");

    // Custom platform still intact
    const checkRef = await app.fetch(
      new Request("https://nexsub.local/api/v1/reference-data", {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    const refAfter = ((await checkRef.json()) as ApiSuccess<ReferenceDataBundle>).data;
    expect(refAfter.platforms.some((p) => p.name === "Claude Pro")).toBe(true);
  });

  it("blocks settings and reference writes during read-only maintenance mode (AC-H08)", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const app = createApp();
    const client = await setupAuthenticatedClient(app);

    const enterMaint = await app.fetch(
      new Request("https://nexsub.local/api/v1/ops/maintenance", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: client.cookie,
          "X-CSRF-Token": client.csrf,
        },
        body: JSON.stringify({
          enabled: true,
          currentPassword: OWNER_PASSWORD,
        }),
      }),
      client.env,
    );
    expect(enterMaint.status).toBe(200);

    // Ops status and read endpoints still work
    const opsResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/ops/status", {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    expect(opsResp.status).toBe(200);
    const opsData = ((await opsResp.json()) as ApiSuccess<OpsStatusData>).data;
    expect(opsData.maintenanceMode).toBe(true);

    // Writes blocked with 503 MAINTENANCE_MODE
    const blockedPatch = await app.fetch(
      new Request("https://nexsub.local/api/v1/settings", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Cookie: client.cookie,
          "X-CSRF-Token": client.csrf,
        },
        body: JSON.stringify({ expectedVersion: 1, theme: "dark" }),
      }),
      client.env,
    );
    expect(blockedPatch.status).toBe(503);

    const blockedRate = await app.fetch(
      new Request("https://nexsub.local/api/v1/rates", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: client.cookie,
          "X-CSRF-Token": client.csrf,
        },
        body: JSON.stringify({
          fromCurrency: "USD",
          toCurrency: "CNY",
          rateDecimal: "7.2",
        }),
      }),
      client.env,
    );
    expect(blockedRate.status).toBe(503);

    // Exit maintenance mode -> writes succeed again
    const exitMaint = await app.fetch(
      new Request("https://nexsub.local/api/v1/ops/maintenance", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: client.cookie,
          "X-CSRF-Token": client.csrf,
        },
        body: JSON.stringify({
          enabled: false,
          currentPassword: OWNER_PASSWORD,
        }),
      }),
      client.env,
    );
    expect(exitMaint.status).toBe(200);

    const okPatch = await app.fetch(
      new Request("https://nexsub.local/api/v1/settings", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Cookie: client.cookie,
          "X-CSRF-Token": client.csrf,
        },
        body: JSON.stringify({ expectedVersion: 1, theme: "dark" }),
      }),
      client.env,
    );
    expect(okPatch.status).toBe(200);
  });

  it("supports currency create, edit, and safe delete (blocking base/referenced currencies)", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const app = createApp();
    const client = await setupAuthenticatedClient(app);
    const headers = {
      "Content-Type": "application/json",
      Cookie: client.cookie,
      "X-CSRF-Token": client.csrf,
    };

    // Cannot delete active baseCurrency (CNY)
    const delBase = await app.fetch(
      new Request("https://nexsub.local/api/v1/reference-data/currencies/CNY", {
        method: "DELETE",
        headers,
      }),
      client.env,
    );
    expect(delBase.status).toBe(422);

    // Create KRW, edit its name/symbol/sortOrder, then delete cleanly
    const createResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/reference-data/currencies", {
        method: "POST",
        headers,
        body: JSON.stringify({
          code: "KRW",
          name: "韩国圆",
          symbol: "₩",
          minorUnits: 0,
          sortOrder: 150,
        }),
      }),
      client.env,
    );
    expect(createResp.status).toBe(201);

    const patchResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/reference-data/currencies/KRW", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ name: "韩元", sortOrder: 145 }),
      }),
      client.env,
    );
    expect(patchResp.status).toBe(200);
    const afterPatch = ((await patchResp.json()) as ApiSuccess<ReferenceDataBundle>).data;
    const krw = afterPatch.currencies.find((c) => c.code === "KRW");
    expect(krw?.name).toBe("韩元");
    expect(krw?.sortOrder).toBe(145);

    // Delete clean KRW succeeds
    const delClean = await app.fetch(
      new Request("https://nexsub.local/api/v1/reference-data/currencies/KRW", {
        method: "DELETE",
        headers,
      }),
      client.env,
    );
    expect(delClean.status).toBe(200);
    const afterDel = ((await delClean.json()) as ApiSuccess<ReferenceDataBundle>).data;
    expect(afterDel.currencies.some((c) => c.code === "KRW")).toBe(false);
  });
});
