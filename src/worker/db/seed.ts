import {
  DEFAULT_CATEGORIES,
  DEFAULT_CURRENCIES,
  DEFAULT_PLATFORMS,
  DEFAULT_REGIONS,
} from "../../domain/system/referenceSeed";

export interface SeedResult {
  categoriesAttempted: number;
  platformsAttempted: number;
  currenciesAttempted: number;
  regionsAttempted: number;
}

/**
 * Build idempotent insert-if-missing statements for all preset reference data.
 * Uses ON CONFLICT(seed_key) DO NOTHING so user modifications or deactivations
 * are never overwritten (D278, AC-L03).
 */
export function buildReferenceSeedStatements(
  db: D1Database,
  nowIso: string = new Date().toISOString(),
): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [];

  for (const cat of DEFAULT_CATEGORIES) {
    statements.push(
      db
        .prepare(
          `INSERT INTO reference_categories (
             id, seed_key, name, icon_key, sort_order, is_builtin, is_active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?)
           ON CONFLICT(seed_key) DO NOTHING`,
        )
        .bind(cat.id, cat.seedKey, cat.name, cat.iconKey, cat.sortOrder, nowIso, nowIso),
    );
  }

  for (const plat of DEFAULT_PLATFORMS) {
    statements.push(
      db
        .prepare(
          `INSERT INTO reference_platforms (
             id, seed_key, name, category_id, icon_key, sort_order, is_builtin, is_active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?)
           ON CONFLICT(seed_key) DO NOTHING`,
        )
        .bind(
          plat.id,
          plat.seedKey,
          plat.name,
          plat.categoryId,
          plat.iconKey,
          plat.sortOrder,
          nowIso,
          nowIso,
        ),
    );
  }

  for (const cur of DEFAULT_CURRENCIES) {
    statements.push(
      db
        .prepare(
          `INSERT INTO reference_currencies (
             code, seed_key, name, symbol, minor_units, sort_order, is_builtin, is_active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
           ON CONFLICT(seed_key) DO NOTHING`,
        )
        .bind(
          cur.code,
          cur.seedKey,
          cur.name,
          cur.symbol,
          cur.minorUnits,
          cur.sortOrder,
          cur.isActive ? 1 : 0,
          nowIso,
          nowIso,
        ),
    );
  }

  for (const region of DEFAULT_REGIONS) {
    statements.push(
      db
        .prepare(
          `INSERT INTO reference_regions (
             id, seed_key, code, name, sort_order, is_builtin, is_active, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, 1, 1, ?, ?)
           ON CONFLICT(seed_key) DO NOTHING`,
        )
        .bind(
          region.id,
          region.seedKey,
          region.code,
          region.name,
          region.sortOrder,
          nowIso,
          nowIso,
        ),
    );
  }

  return statements;
}

export async function seedReferenceData(db: D1Database): Promise<SeedResult> {
  const statements = buildReferenceSeedStatements(db);
  await db.batch(statements);
  return {
    categoriesAttempted: DEFAULT_CATEGORIES.length,
    platformsAttempted: DEFAULT_PLATFORMS.length,
    currenciesAttempted: DEFAULT_CURRENCIES.length,
    regionsAttempted: DEFAULT_REGIONS.length,
  };
}
