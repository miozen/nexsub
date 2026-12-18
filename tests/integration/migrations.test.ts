import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { CURRENT_SCHEMA_VERSION } from "../../src/domain/system/schema";
import {
  checkDatabaseWriteGate,
  readInstallationState,
} from "../../src/worker/db/installation";
import { listAppliedMigrations } from "../../src/worker/db/migrations";
import type { WorkerBindings } from "../../src/worker/env";

type D1Migration = Parameters<typeof applyD1Migrations>[1][number];

interface TestEnv extends WorkerBindings {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;

afterEach(async () => {
  await reset();
});

describe("D1 migrations and installation metadata", () => {
  it("reports missing_schema before migrations without auto-creating tables", async () => {
    const before = await readInstallationState(testEnv.DB);
    expect(before.status).toBe("error");
    if (before.status === "error") {
      expect(before.reason).toBe("missing_schema");
    }

    const appliedBefore = await listAppliedMigrations(testEnv.DB);
    expect(appliedBefore).toEqual([]);
  });

  it("applies sequential migrations idempotently without overwriting existing metadata", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);

    const firstState = await readInstallationState(testEnv.DB);
    expect(firstState.status).toBe("connected");
    expect(firstState.installation).not.toBeNull();
    expect(firstState.installation?.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(firstState.installation?.runtimeEpoch).toBe(1);
    expect(firstState.installation?.maintenanceMode).toBe(false);
    expect(firstState.installation?.automationPaused).toBe(false);

    // Mutate runtime_epoch & maintenance_mode to simulate live installation state
    await testEnv.DB.prepare(
      `UPDATE installation SET runtime_epoch = 7, maintenance_mode = 1 WHERE id = 1`,
    ).run();

    // Re-running applyD1Migrations must not fail or reset existing row
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);

    // Also verify re-running the idempotent INSERT from 0001 does not overwrite
    await testEnv.DB.prepare(
      `INSERT INTO installation (id, schema_version, runtime_epoch, maintenance_mode, automation_paused, created_at, updated_at)
       VALUES (1, 1, 1, 0, 0, '2000-01-01T00:00:00.000Z', '2000-01-01T00:00:00.000Z')
       ON CONFLICT(id) DO NOTHING`,
    ).run();

    const afterState = await readInstallationState(testEnv.DB);
    expect(afterState.installation?.runtimeEpoch).toBe(7);
    expect(afterState.installation?.maintenanceMode).toBe(true);
    expect(afterState.installation?.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);

    const appliedNames = await listAppliedMigrations(testEnv.DB);
    expect(appliedNames).toEqual([
      "0001_init_system_meta.sql",
      "0002_s01_2_auth_settings_seed.sql",
      "0003_s02_subscriptions_cars_cycles.sql",
      "0004_s03_billing_payments_accounts_outbox.sql",
      "0005_s04_telegram_notifications_scheduler.sql",
      "0006_s05_csv_import_batches.sql",
      "0007_s06_backup_restore.sql",
      "0008_s07_car_default_cycle.sql",
      "0009_s07_car_anchor_date.sql",
      "0010_s08_telegram_bot_secrets.sql",
    ]);
  });

  it("enforces schema compatibility and maintenance write gates", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);

    const okGate = await checkDatabaseWriteGate(
      testEnv.DB,
      CURRENT_SCHEMA_VERSION,
    );
    expect(okGate.dbStatus).toBe("connected");
    expect(okGate.compatibility.compatible).toBe(true);
    expect(okGate.compatibility.writable).toBe(true);

    const versionMismatch = await checkDatabaseWriteGate(
      testEnv.DB,
      CURRENT_SCHEMA_VERSION + 1,
    );
    expect(versionMismatch.compatibility.compatible).toBe(false);
    expect(versionMismatch.compatibility.writable).toBe(false);
    expect(versionMismatch.compatibility.status).toBe("incompatible");

    await testEnv.DB.prepare(
      `UPDATE installation SET maintenance_mode = 1 WHERE id = 1`,
    ).run();

    const maintenanceGate = await checkDatabaseWriteGate(
      testEnv.DB,
      CURRENT_SCHEMA_VERSION,
    );
    expect(maintenanceGate.compatibility.compatible).toBe(true);
    expect(maintenanceGate.compatibility.writable).toBe(false);
    expect(maintenanceGate.compatibility.status).toBe("maintenance");
  });
});
