export interface ParsedMigrationName {
  sequence: number;
  filename: string;
}

const MIGRATION_NAME_PATTERN = /^(\d{4})_[a-z0-9_]+\.sql$/;

/**
 * Validate and parse a sequential SQL migration filename (e.g. 0001_init_system_meta.sql).
 */
export function parseMigrationFilename(filename: string): ParsedMigrationName {
  const match = MIGRATION_NAME_PATTERN.exec(filename);
  if (!match || !match[1]) {
    throw new Error(
      `Invalid migration filename "${filename}". Expected NNNN_description.sql`,
    );
  }
  const sequence = Number.parseInt(match[1], 10);
  if (!Number.isSafeInteger(sequence) || sequence < 1) {
    throw new Error(`Invalid migration sequence number in "${filename}"`);
  }
  return { sequence, filename };
}

/**
 * Verify that migration filenames form a strict contiguous sequence starting at 0001.
 */
export function validateMigrationSequence(filenames: readonly string[]): ParsedMigrationName[] {
  const parsed = filenames.map(parseMigrationFilename).sort((a, b) => a.sequence - b.sequence);
  for (let index = 0; index < parsed.length; index += 1) {
    const item = parsed[index];
    const expected = index + 1;
    if (!item || item.sequence !== expected) {
      throw new Error(
        `Migration sequence gap or duplicate detected at index ${index}: expected ${expected}, found ${item?.sequence ?? "none"}`,
      );
    }
  }
  return parsed;
}

/**
 * Read applied migration filenames from D1's d1_migrations table if present.
 * Never creates tables or applies migrations automatically.
 */
export async function listAppliedMigrations(db: D1Database): Promise<string[]> {
  const tableCheck = await db
    .prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'd1_migrations' LIMIT 1`,
    )
    .first<{ name: string }>();

  if (!tableCheck) {
    return [];
  }

  const rows = await db
    .prepare(`SELECT name FROM d1_migrations ORDER BY id ASC`)
    .all<{ name: string }>();

  return rows.results.map((row) => row.name);
}
