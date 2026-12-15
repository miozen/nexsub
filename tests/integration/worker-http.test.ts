import {
  SELF,
  applyD1Migrations,
  createExecutionContext,
  createScheduledController,
  env,
  reset,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { CURRENT_SCHEMA_VERSION } from "../../src/domain/system/schema";
import type { ApiErrorBody, ApiSuccess, HealthStatusData } from "../../src/shared/api";
import { createApp } from "../../src/worker/http/app";
import type { WorkerBindings } from "../../src/worker/env";
import { handleScheduled } from "../../src/worker/scheduler";

type D1Migration = Parameters<typeof applyD1Migrations>[1][number];

interface TestEnv extends WorkerBindings {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;

afterEach(async () => {
  await reset();
});

describe("Worker HTTP and scheduled runtime loop", () => {
  it("returns degraded 503 health safely when DB schema is uninitialized", async () => {
    const response = await SELF.fetch("https://nexsub.local/api/v1/health");
    expect(response.status).toBe(503);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe("no-store");

    const body = (await response.json()) as ApiSuccess<HealthStatusData>;
    expect(body.ok).toBe(true);
    expect(body.requestId).toBeTruthy();
    expect(body.data.service).toBe("nexsub");
    expect(body.data.status).toBe("degraded");
    expect(body.data.checks.database).toBe("error");
    expect(body.data.checks.schema).toBe("uninitialized");
    expect(body.data.checks.schemaVersion).toBeNull();

    // Uninitialized DB must reject /api/v1/auth/session cleanly with 503
    const sessionResp = await SELF.fetch("https://nexsub.local/api/v1/auth/session");
    expect(sessionResp.status).toBe(503);
  });

  it("handles missing DB binding safely without crashing", async () => {
    const app = createApp();
    const response = await app.fetch(
      new Request("https://nexsub.local/api/v1/health"),
      {},
    );
    expect(response.status).toBe(503);

    const body = (await response.json()) as ApiSuccess<HealthStatusData>;
    expect(body.ok).toBe(true);
    expect(body.data.status).toBe("degraded");
    expect(body.data.checks.database).toBe("unconfigured");
    expect(body.data.checks.schema).toBe("unknown");
  });

  it("returns healthy 200 JSON after migrations and distinguishes API vs Telegram vs non-API routes", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);

    const healthResp = await SELF.fetch("https://nexsub.local/api/v1/health");
    expect(healthResp.status).toBe(200);
    const healthBody = (await healthResp.json()) as ApiSuccess<HealthStatusData>;
    expect(healthBody.ok).toBe(true);
    expect(healthBody.data.status).toBe("ok");
    expect(healthBody.data.checks.database).toBe("connected");
    expect(healthBody.data.checks.schema).toBe("compatible");
    expect(healthBody.data.checks.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(healthBody.data.checks.maintenanceMode).toBe(false);

    // Unknown API route must return structured 404 JSON, never HTML
    const missingApi = await SELF.fetch("https://nexsub.local/api/v1/unknown");
    expect(missingApi.status).toBe(404);
    expect(missingApi.headers.get("content-type")).toContain("application/json");
    const errBody = (await missingApi.json()) as ApiErrorBody;
    expect(errBody.ok).toBe(false);
    expect(errBody.error.code).toBe("NOT_FOUND");
    expect(errBody.error.requestId).toBeTruthy();

    // Telegram boundary route must return 503 JSON rather than falling back to SPA
    const tgResp = await SELF.fetch("https://nexsub.local/telegram/webhook", {
      method: "POST",
    });
    expect(tgResp.status).toBe(503);
    const tgBody = (await tgResp.json()) as ApiErrorBody;
    expect(tgBody.ok).toBe(false);
    expect(tgBody.error.code).toBe("TELEGRAM_NOT_CONFIGURED");
  });

  it("runs scheduled handler cleanly with zero business side effects", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);

    const controller = createScheduledController({ cron: "0 * * * *" });
    const ctx = createExecutionContext();
    const summary = await handleScheduled(controller, testEnv, ctx);
    await waitOnExecutionContext(ctx);

    expect(summary.cron).toBe("0 * * * *");
    expect(summary.dbStatus).toBe("connected");
    expect(summary.schemaStatus).toBe("compatible");
    expect(summary.writable).toBe(true);

    // Ensure scheduled handler creates zero business rows or premature S04+ tables
    const billCount = await testEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM bills`,
    ).first<{ cnt: number }>();
    const subCount = await testEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM subscriptions`,
    ).first<{ cnt: number }>();
    const settlementCount = await testEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM settlements`,
    ).first<{ cnt: number }>();
    const outboxCount = await testEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM outbox_events`,
    ).first<{ cnt: number }>();
    expect(billCount?.cnt).toBe(0);
    expect(subCount?.cnt).toBe(0);
    expect(settlementCount?.cnt).toBe(0);
    expect(outboxCount?.cnt).toBe(0);

    const backupCount = await testEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM backup_records`,
    ).first<{ cnt: number }>();
    const restoreCount = await testEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM restore_jobs`,
    ).first<{ cnt: number }>();
    expect(backupCount?.cnt).toBe(0);
    expect(restoreCount?.cnt).toBe(0);

    const tables = await testEnv.DB.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC`,
    ).all<{ name: string }>();
    const names = tables.results.map((r) => r.name);
    expect(names).toContain("backup_records");
    expect(names).toContain("restore_jobs");
  });
});
