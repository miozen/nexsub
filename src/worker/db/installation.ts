import {
  evaluateSchemaCompatibility,
  type InstallationState,
  type SchemaCompatibilityResult,
} from "../../domain/system/schema";
import type { DatabaseHealthState } from "../../shared/api";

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
}

/**
 * Shared read-only schema/maintenance gate to be invoked by future write
 * endpoints and scheduled tasks before executing business side effects.
 */
export async function checkDatabaseWriteGate(
  db: D1Database | undefined,
  expectedVersion: number,
): Promise<DatabaseWriteGateResult> {
  const readResult = await readInstallationState(db);

  if (readResult.status === "unconfigured") {
    return {
      dbStatus: "unconfigured",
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
    compatibility: evaluateSchemaCompatibility(
      readResult.installation,
      expectedVersion,
    ),
  };
}
