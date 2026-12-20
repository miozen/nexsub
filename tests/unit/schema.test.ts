import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CURRENT_SCHEMA_VERSION,
  evaluateSchemaCompatibility,
  parseExpectedSchemaVersion,
  type InstallationState,
} from "../../src/domain/system/schema";
import {
  parseMigrationFilename,
  validateMigrationSequence,
} from "../../src/worker/db/migrations";
import { resolveRuntimeConfig } from "../../src/worker/env";

function makeInstallation(
  overrides: Partial<InstallationState> = {},
): InstallationState {
  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    runtimeEpoch: 1,
    maintenanceMode: false,
    automationPaused: false,
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
    ...overrides,
  };
}

describe("schema compatibility domain rules", () => {
  it("parses expected schema version safely", () => {
    expect(parseExpectedSchemaVersion(undefined)).toBe(CURRENT_SCHEMA_VERSION);
    expect(parseExpectedSchemaVersion("")).toBe(CURRENT_SCHEMA_VERSION);
    expect(parseExpectedSchemaVersion("abc")).toBe(CURRENT_SCHEMA_VERSION);
    expect(parseExpectedSchemaVersion("0")).toBe(CURRENT_SCHEMA_VERSION);
    expect(parseExpectedSchemaVersion("-1")).toBe(CURRENT_SCHEMA_VERSION);
    expect(parseExpectedSchemaVersion("1.5")).toBe(CURRENT_SCHEMA_VERSION);
    expect(parseExpectedSchemaVersion(" 2 ")).toBe(2);
  });

  it("marks missing installation metadata as uninitialized and non-writable", () => {
    const result = evaluateSchemaCompatibility(null, CURRENT_SCHEMA_VERSION);
    expect(result.compatible).toBe(false);
    expect(result.writable).toBe(false);
    expect(result.status).toBe("uninitialized");
    expect(result.actualVersion).toBeNull();
  });

  it("marks matching installation metadata as compatible and writable", () => {
    const result = evaluateSchemaCompatibility(
      makeInstallation(),
      CURRENT_SCHEMA_VERSION,
    );
    expect(result.compatible).toBe(true);
    expect(result.writable).toBe(true);
    expect(result.status).toBe("compatible");
    expect(result.actualVersion).toBe(CURRENT_SCHEMA_VERSION);
  });

  it("rejects mismatched schema version", () => {
    const result = evaluateSchemaCompatibility(
      makeInstallation({ schemaVersion: CURRENT_SCHEMA_VERSION + 1 }),
      CURRENT_SCHEMA_VERSION,
    );
    expect(result.compatible).toBe(false);
    expect(result.writable).toBe(false);
    expect(result.status).toBe("incompatible");
  });

  it("marks maintenance mode as compatible but non-writable", () => {
    const result = evaluateSchemaCompatibility(
      makeInstallation({ maintenanceMode: true }),
      CURRENT_SCHEMA_VERSION,
    );
    expect(result.compatible).toBe(true);
    expect(result.writable).toBe(false);
    expect(result.status).toBe("maintenance");
  });
});

describe("migration sequence validator", () => {
  it("parses valid migration filenames and detects sequence gaps", () => {
    expect(parseMigrationFilename("0001_init_system_meta.sql")).toEqual({
      sequence: 1,
      filename: "0001_init_system_meta.sql",
    });

    expect(() => parseMigrationFilename("init.sql")).toThrow();
    expect(() => parseMigrationFilename("0000_bad.sql")).toThrow();

    expect(
      validateMigrationSequence([
        "0002_next.sql",
        "0001_init_system_meta.sql",
      ]).map((item) => item.filename),
    ).toEqual(["0001_init_system_meta.sql", "0002_next.sql"]);

    expect(() =>
      validateMigrationSequence([
        "0001_init_system_meta.sql",
        "0003_gap.sql",
      ]),
    ).toThrow();
  });
});

describe("runtime config resolver", () => {
  it("provides safe defaults when bindings are missing", () => {
    expect(resolveRuntimeConfig(undefined)).toEqual({
      environment: "unknown",
      appVersion: "0.1.0",
      expectedSchemaVersion: CURRENT_SCHEMA_VERSION,
    });
  });

  it("reads configured vars without exposing secrets", () => {
    expect(
      resolveRuntimeConfig({
        APP_ENV: "production",
        APP_VERSION: "0.1.0",
        EXPECTED_SCHEMA_VERSION: "1",
      }),
    ).toEqual({
      environment: "production",
      appVersion: "0.1.0",
      expectedSchemaVersion: 1,
    });
  });

  it("REV-007: keeps wrangler.jsonc, .dev.vars.example, and migrations sequence synchronized with CURRENT_SCHEMA_VERSION", () => {
    const root = process.cwd();
    const wranglerRaw = fs.readFileSync(path.join(root, "wrangler.jsonc"), "utf8");
    const devVarsRaw = fs.readFileSync(path.join(root, ".dev.vars.example"), "utf8");
    const migrationFiles = fs
      .readdirSync(path.join(root, "migrations"))
      .filter((f) => f.endsWith(".sql"));

    const wranglerMatch = /"EXPECTED_SCHEMA_VERSION"\s*:\s*"(\d+)"/.exec(wranglerRaw);
    const devVarsMatch = /^EXPECTED_SCHEMA_VERSION=(\d+)$/m.exec(devVarsRaw);
    const seq = validateMigrationSequence(migrationFiles);

    expect(Number(wranglerMatch?.[1])).toBe(CURRENT_SCHEMA_VERSION);
    expect(Number(devVarsMatch?.[1])).toBe(CURRENT_SCHEMA_VERSION);
    expect(seq[seq.length - 1]?.sequence).toBe(CURRENT_SCHEMA_VERSION);
  });
});
