import {
  evaluateSchemaCompatibility,
  CURRENT_SCHEMA_VERSION,
  type InstallationState,
  type SchemaCompatibilityResult,
} from "../../domain/system/schema";
import type { DatabaseHealthState } from "../../shared/api";
import { prepareAuditStatement } from "./audit";

interface InstallationRow {
  id: number;
  schema_version: number;
  runtime_epoch: number;
  maintenance_mode: number;
  automation_paused: number;
  created_at: string;
  updated_at: string;
}

export type DatabaseReadResult =
  | { status: "connected"; installation: InstallationState | null }
  | { status: "unconfigured"; installation: null }
  | {
      status: "error";
      reason: "missing_schema" | "query_failed";
      installation: null;
    };

function mapInstallationRow(row: InstallationRow): InstallationState {
  return {
    schemaVersion: row.schema_version,
    runtimeEpoch: row.runtime_epoch,
    maintenanceMode: row.maintenance_mode === 1,
    automationPaused: row.automation_paused === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Read singleton installation metadata without ever modifying schema or
 * auto-migrating from an HTTP request.
 */
export async function readInstallationState(
  db: D1Database | undefined,
): Promise<DatabaseReadResult> {
  if (!db) {
    return { status: "unconfigured", installation: null };
  }

  try {
    const row = await db
      .prepare(
        `SELECT
           id,
           schema_version,
           runtime_epoch,
           maintenance_mode,
           automation_paused,
           created_at,
           updated_at
         FROM installation
         WHERE id = 1
         LIMIT 1`,
      )
      .first<InstallationRow>();

    return {
      status: "connected",
      installation: row ? mapInstallationRow(row) : null,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message.toLowerCase() : "";
    if (message.includes("no such table")) {
      return {
        status: "error",
        reason: "missing_schema",
        installation: null,
      };
    }
    return {
      status: "error",
      reason: "query_failed",
      installation: null,
    };
  }
}

export interface DatabaseWriteGateResult {
  dbStatus: DatabaseHealthState;
  compatibility: SchemaCompatibilityResult;
  installation: InstallationState | null;
}

/**
 * Shared read-only schema/maintenance gate invoked before business or settings
 * mutations and scheduled tasks.
 */
export async function checkDatabaseWriteGate(
  db: D1Database | undefined,
  expectedVersion: number,
): Promise<DatabaseWriteGateResult> {
  const readResult = await readInstallationState(db);

  if (readResult.status === "unconfigured") {
    return {
      dbStatus: "unconfigured",
      installation: null,
      compatibility: {
        compatible: false,
        writable: false,
        status: "uninitialized",
        reason: "Database binding DB is not configured.",
        actualVersion: null,
        expectedVersion,
      },
    };
  }

  if (readResult.status === "error") {
    return {
      dbStatus: "error",
      installation: null,
      compatibility: {
        compatible: false,
        writable: false,
        status: "uninitialized",
        reason:
          readResult.reason === "missing_schema"
            ? "Database schema has not been initialized."
            : "Database metadata query failed.",
        actualVersion: null,
        expectedVersion,
      },
    };
  }

  return {
    dbStatus: "connected",
    installation: readResult.installation,
    compatibility: evaluateSchemaCompatibility(
      readResult.installation,
      expectedVersion,
    ),
  };
}

export async function setMaintenanceMode(params: {
  db: D1Database;
  enabled: boolean;
  requestId: string;
}): Promise<InstallationState | null> {
  if (!params.enabled) {
    const row = await params.db.prepare("SELECT restore_state FROM installation WHERE id = 1").first<{restore_state: string}>();
    if (row?.restore_state !== "normal") throw new Error("恢复尚未完成，不能退出维护模式。");
  }
  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db
      .prepare(
        `UPDATE installation
         SET maintenance_mode = ?, updated_at = ?
         WHERE id = 1 AND (? = 1 OR restore_state = 'normal')`,
      )
      .bind(params.enabled ? 1 : 0, nowIso, params.enabled ? 1 : 0),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "ops.maintenance.toggle",
      entityType: "installation",
      entityId: "1",
      summary: params.enabled ? "启用只读维护模式" : "退出只读维护模式",
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);

  const after = await readInstallationState(params.db);
  return after.status === "connected" ? after.installation : null;
}

export async function setAutomationPaused(params: {
  db: D1Database;
  paused: boolean;
  requestId: string;
}): Promise<InstallationState | null> {
  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db
      .prepare(
        `UPDATE installation
         SET automation_paused = ?, updated_at = ?
         WHERE id = 1`,
      )
      .bind(params.paused ? 1 : 0, nowIso),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "ops.automation.toggle",
      entityType: "installation",
      entityId: "1",
      summary: params.paused ? "暂停自动化出账与通知调度" : "恢复自动化出账与通知调度",
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);

  const after = await readInstallationState(params.db);
  return after.status === "connected" ? after.installation : null;
}

/** Fence business writes at commit time, including requests admitted before maintenance. */
export function fenceBusinessWrites(db: D1Database, epoch: number): D1Database {
  const statements = new WeakMap<D1PreparedStatement, { raw: D1PreparedStatement; write: boolean }>();
  async function guardedBatch<T>(items: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const raw = items.map(item => statements.get(item)?.raw ?? item);
    if (items.every(item => statements.get(item)?.write === false)) return db.batch<T>(raw);
    const id = crypto.randomUUID();
    const result = await db.batch<T>([
      db.prepare(`INSERT INTO _d1_guards (id, must_be_one)
        SELECT ?, CASE WHEN runtime_epoch = ? AND schema_version = ? AND maintenance_mode = 0 AND restore_state = 'normal' THEN 1 ELSE 0 END
        FROM installation WHERE id = 1`).bind(id, epoch, CURRENT_SCHEMA_VERSION),
      ...raw,
      db.prepare("DELETE FROM _d1_guards WHERE id = ?").bind(id),
    ]);
    return result.slice(1, -1);
  }
  function wrap(raw: D1PreparedStatement, write: boolean): D1PreparedStatement {
    const proxy = new Proxy(raw, {
      get(target, key) {
        if (key === "bind") return (...values: unknown[]) => wrap(target.bind(...values), write);
        if (key === "run" && write) return async () => (await guardedBatch([proxy]))[0];
        const method = Reflect.get(target, key);
        return typeof method === "function" ? method.bind(target) : method;
      },
    });
    statements.set(proxy, { raw, write });
    return proxy;
  }
  return new Proxy(db, {
    get(target, key) {
      if (key === "prepare") return (sql: string) => wrap(target.prepare(sql), !/^\s*(SELECT|PRAGMA)\b/i.test(sql));
      if (key === "batch") return guardedBatch;
      const method = Reflect.get(target, key);
      return typeof method === "function" ? method.bind(target) : method;
    },
  });
}
