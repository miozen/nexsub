import {
  formatCsvDocument,
  parseSubscriptionsCsvPreview,
} from "../../domain/reporting/csv";
import { formatMinorAmount } from "../../domain/notifications/templates";
import type {
  AuditEventItem,
  CsvImportCommitResult,
  CsvImportPreviewResult,
  SanitizedDiagnosticsSummary,
} from "../../shared/api";
import { resolveRuntimeConfig, type WorkerBindings } from "../env";
import { resolveNexBotGatewayRuntimeConfig } from "../telegram/nexbotGateway";
import { prepareAuditStatement } from "./audit";
import { isOwnerInitialized } from "./auth";
import { readInstallationState } from "./installation";
import { computeFinancialReport } from "./reports";
import { readPreferences } from "./settings";
import { getOutboxCounts, listJobRuns, readTelegramConfig } from "./telegram";

async function loadImportLookups(db: D1Database) {
  const [currencies, platforms, categories, existingSubs] = await Promise.all([
    db
      .prepare(`SELECT code, minor_units FROM reference_currencies WHERE is_active = 1`)
      .all<{ code: string; minor_units: number }>(),
    db.prepare(`SELECT id, name FROM reference_platforms`).all<{ id: string; name: string }>(),
    db.prepare(`SELECT id, name FROM reference_categories`).all<{ id: string; name: string }>(),
    db
      .prepare(
        `SELECT s.name, s.business_type, s.billing_mode, cs.anchor_date
         FROM subscriptions s
         LEFT JOIN cycle_schedules cs ON cs.subject_type = 'subscription' AND cs.subject_id = s.id`,
      )
      .all<{
        name: string;
        business_type: string;
        billing_mode: string;
        anchor_date: string | null;
      }>(),
  ]);

  const currencyMinorUnits = new Map(currencies.results.map((c) => [c.code, c.minor_units]));
  const platformByName = new Map(
    platforms.results.map((p) => [p.name.trim().toLowerCase(), p.id]),
  );
  const categoryByName = new Map(
    categories.results.map((c) => [c.name.trim().toLowerCase(), c.id]),
  );
  const existingFingerprints = new Set(
    existingSubs.results.map(
      (s) =>
        `${s.name.trim().toLowerCase()}|${s.business_type}|${s.billing_mode}|${s.anchor_date ?? ""}`,
    ),
  );

  return {
    currencyMinorUnits,
    platformByName,
    categoryByName,
    existingFingerprints,
  };
}

export async function previewSubscriptionsCsvImport(
  db: D1Database,
  csvText: string,
): Promise<CsvImportPreviewResult> {
  const lookups = await loadImportLookups(db);
  const rows = parseSubscriptionsCsvPreview({
    csvText,
    currencyMinorUnits: lookups.currencyMinorUnits,
    existingFingerprints: lookups.existingFingerprints,
  });

  return {
    totalRows: rows.length,
    validCount: rows.filter((r) => r.status === "valid").length,
    duplicateCount: rows.filter((r) => r.status === "duplicate").length,
    errorCount: rows.filter((r) => r.status === "error").length,
    rows,
  };
}

/**
 * Commit validated CSV rows idempotently into `subscriptions` + `cycle_schedules`.
 * Never creates historical bills or settlements (AC-M12, D275).
 */
export async function commitSubscriptionsCsvImport(params: {
  db: D1Database;
  csvText: string;
  fileName: string;
  idempotencyKey: string;
  requestId: string;
}): Promise<CsvImportCommitResult> {
  const existingBatch = await params.db
    .prepare(
      `SELECT id, created_count, skipped_count, error_count
       FROM import_batches WHERE idempotency_key = ? LIMIT 1`,
    )
    .bind(params.idempotencyKey)
    .first<{
      id: string;
      created_count: number;
      skipped_count: number;
      error_count: number;
    }>();

  if (existingBatch) {
    return {
      batchId: existingBatch.id,
      replayed: true,
      createdCount: existingBatch.created_count,
      skippedCount: existingBatch.skipped_count,
      errorCount: existingBatch.error_count,
    };
  }

  const prefs = await readPreferences(params.db);
  const lookups = await loadImportLookups(params.db);
  const rows = parseSubscriptionsCsvPreview({
    csvText: params.csvText,
    currencyMinorUnits: lookups.currencyMinorUnits,
    existingFingerprints: lookups.existingFingerprints,
  });

  const validRows = rows.filter((r) => r.status === "valid");
  const skippedCount = rows.filter((r) => r.status === "duplicate").length;
  const errorCount = rows.filter((r) => r.status === "error").length;

  const batchId = `imp_${crypto.randomUUID().slice(0, 8)}`;
  const nowIso = new Date().toISOString();
  const guardId = crypto.randomUUID();
  const stmts: D1PreparedStatement[] = [
    params.db
      .prepare(
        `INSERT INTO _d1_guards (id, must_be_one)
         SELECT ?, CASE WHEN NOT EXISTS (SELECT 1 FROM import_batches WHERE idempotency_key = ?) THEN 1 ELSE 0 END`,
      )
      .bind(guardId, params.idempotencyKey),
  ];

  for (const row of validRows) {
    const subId = `sub_${crypto.randomUUID().slice(0, 8)}`;
    const schedId = `csched_${crypto.randomUUID().slice(0, 8)}`;
    const platformId = row.platformName
      ? lookups.platformByName.get(row.platformName.trim().toLowerCase()) ?? null
      : null;
    const categoryId = row.categoryName
      ? lookups.categoryByName.get(row.categoryName.trim().toLowerCase()) ?? null
      : null;

    stmts.push(
      params.db
        .prepare(
          `INSERT INTO subscriptions (
             id, name, platform_id, category_id, business_type, billing_mode,
             plan_name, region_code, account_identifier, amount_minor, currency_code,
             payment_method_note, auto_renew, status, notes, version, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, '', NULL, '', ?, ?, '', 0, 'active', 'CSV导入', 1, ?, ?)`,
        )
        .bind(
          subId,
          row.name,
          platformId,
          categoryId,
          row.businessType,
          row.billingMode,
          row.amountMinor,
          row.currencyCode,
          nowIso,
          nowIso,
        ),
    );

    if (row.billingMode !== "free") {
      stmts.push(
        params.db
          .prepare(
            `INSERT INTO cycle_schedules (
               id, subject_type, subject_id, anchor_date, cycle_unit, cycle_interval,
               next_index, last_issued_start_date, status, timezone_snapshot,
               version, created_at, updated_at
             ) VALUES (?, 'subscription', ?, ?, ?, ?, 0, NULL, 'active', ?, 1, ?, ?)`,
          )
          .bind(
            schedId,
            subId,
            row.anchorDate,
            row.cycleUnit,
            row.cycleInterval,
            prefs.timezone,
            nowIso,
            nowIso,
          ),
      );
    }
  }

  stmts.push(
    params.db
      .prepare(
        `INSERT INTO import_batches (
           id, import_kind, idempotency_key, file_name, row_count,
           created_count, skipped_count, error_count, status, summary_json, created_at
         ) VALUES (?, 'subscriptions_csv', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        batchId,
        params.idempotencyKey,
        params.fileName.slice(0, 120),
        rows.length,
        validRows.length,
        skippedCount,
        errorCount,
        errorCount > 0 ? "partial" : "committed",
        JSON.stringify({ fileName: params.fileName.slice(0, 120) }),
        nowIso,
      ),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "import.subscriptions_csv",
      entityType: "import_batch",
      entityId: batchId,
      summary: `CSV 导入订阅：新增 ${validRows.length}，跳过重复 ${skippedCount}，错误 ${errorCount}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
    params.db.prepare(`DELETE FROM _d1_guards WHERE id = ?`).bind(guardId),
  );

  try {
    await params.db.batch(stmts);
  } catch {
    const replay = await params.db
      .prepare(
        `SELECT id, created_count, skipped_count, error_count
         FROM import_batches WHERE idempotency_key = ? LIMIT 1`,
      )
      .bind(params.idempotencyKey)
      .first<{
        id: string;
        created_count: number;
        skipped_count: number;
        error_count: number;
      }>();
    if (replay) {
      return {
        batchId: replay.id,
        replayed: true,
        createdCount: replay.created_count,
        skippedCount: replay.skipped_count,
        errorCount: replay.error_count,
      };
    }
    throw new Error("CSV 导入事务冲突。");
  }

  return {
    batchId,
    replayed: false,
    createdCount: validRows.length,
    skippedCount,
    errorCount,
  };
}

export type ExportDatasetKind =
  | "subscriptions"
  | "memberships"
  | "bills"
  | "settlements"
  | "ledger"
  | "finance_summary";

export async function exportCsvDataset(
  db: D1Database,
  dataset: ExportDatasetKind,
  filters: { startDate?: string; endDate?: string } = {},
): Promise<{ filename: string; csv: string }> {
  const currencies = await db
    .prepare(`SELECT code, minor_units FROM reference_currencies`)
    .all<{ code: string; minor_units: number }>();
  const minorMap = new Map(currencies.results.map((c) => [c.code, c.minor_units]));
  const fmtPlain = (minor: number, cur: string) =>
    formatMinorAmount(minor, cur, minorMap.get(cur) ?? 2).replace(` ${cur}`, "");

  if (dataset === "subscriptions") {
    const rows = await db
      .prepare(
        `SELECT s.id, s.name, s.business_type, s.billing_mode, s.amount_minor, s.currency_code,
                s.status, cs.cycle_unit, cs.cycle_interval, cs.anchor_date,
                rp.name AS platform_name, rc.name AS category_name, s.created_at
         FROM subscriptions s
         LEFT JOIN cycle_schedules cs ON cs.subject_type = 'subscription' AND cs.subject_id = s.id
         LEFT JOIN reference_platforms rp ON rp.id = s.platform_id
         LEFT JOIN reference_categories rc ON rc.id = s.category_id
         ORDER BY s.created_at DESC LIMIT 1000`,
      )
      .all<{
        id: string;
        name: string;
        business_type: string;
        billing_mode: string;
        amount_minor: number;
        currency_code: string;
        status: string;
        cycle_unit: string | null;
        cycle_interval: number | null;
        anchor_date: string | null;
        platform_name: string | null;
        category_name: string | null;
        created_at: string;
      }>();

    return {
      filename: "nexsub-subscriptions.csv",
      csv: formatCsvDocument(
        [
          "id",
          "name",
          "businessType",
          "billingMode",
          "amount",
          "currency",
          "status",
          "cycle",
          "anchorDate",
          "platform",
          "category",
          "createdAtUtc",
        ],
        rows.results.map((r) => [
          r.id,
          r.name,
          r.business_type,
          r.billing_mode,
          fmtPlain(r.amount_minor, r.currency_code),
          r.currency_code,
          r.status,
          r.cycle_unit ? `${r.cycle_interval ?? 1} ${r.cycle_unit}` : "",
          r.anchor_date ?? "",
          r.platform_name ?? "",
          r.category_name ?? "",
          r.created_at,
        ]),
      ),
    };
  }

  if (dataset === "memberships") {
    const rows = await db
      .prepare(
        `SELECT mship.id, c.title AS car_title, m.display_name, mship.status,
                COALESCE(mship.price_minor_override, c.default_amount_minor) AS eff_minor,
                COALESCE(mship.currency_override, c.currency_code) AS eff_cur,
                mship.start_date, mship.leave_effective_date
         FROM memberships mship
         INNER JOIN cars c ON c.id = mship.car_id
         INNER JOIN members m ON m.id = mship.member_id
         ORDER BY mship.created_at DESC LIMIT 1000`,
      )
      .all<{
        id: string;
        car_title: string;
        display_name: string;
        status: string;
        eff_minor: number;
        eff_cur: string;
        start_date: string;
        leave_effective_date: string | null;
      }>();

    return {
      filename: "nexsub-memberships.csv",
      csv: formatCsvDocument(
        ["id", "car", "member", "status", "amount", "currency", "startDate", "leaveEffectiveDate"],
        rows.results.map((r) => [
          r.id,
          r.car_title,
          r.display_name,
          r.status,
          fmtPlain(r.eff_minor, r.eff_cur),
          r.eff_cur,
          r.start_date,
          r.leave_effective_date ?? "",
        ]),
      ),
    };
  }

  if (dataset === "bills") {
    const rows = await db
      .prepare(
        `SELECT id, direction, title_snapshot, subject_name_snapshot,
                final_amount_minor, net_settled_minor, remaining_minor, currency_code,
                status, service_start_date, service_end_date, due_date, timezone_snapshot
         FROM bills
         WHERE (? IS NULL OR due_date >= ?) AND (? IS NULL OR due_date <= ?)
         ORDER BY due_date DESC LIMIT 2000`,
      )
      .bind(
        filters.startDate ?? null,
        filters.startDate ?? null,
        filters.endDate ?? null,
        filters.endDate ?? null,
      )
      .all<{
        id: string;
        direction: string;
        title_snapshot: string;
        subject_name_snapshot: string;
        final_amount_minor: number;
        net_settled_minor: number;
        remaining_minor: number;
        currency_code: string;
        status: string;
        service_start_date: string;
        service_end_date: string | null;
        due_date: string;
        timezone_snapshot: string;
      }>();

    return {
      filename: "nexsub-bills.csv",
      csv: formatCsvDocument(
        [
          "id",
          "direction",
          "title",
          "subject",
          "finalAmount",
          "netSettled",
          "remaining",
          "currency",
          "status",
          "serviceStart",
          "serviceEnd",
          "dueDate",
          "timezone",
        ],
        rows.results.map((r) => [
          r.id,
          r.direction,
          r.title_snapshot,
          r.subject_name_snapshot,
          fmtPlain(r.final_amount_minor, r.currency_code),
          fmtPlain(r.net_settled_minor, r.currency_code),
          fmtPlain(r.remaining_minor, r.currency_code),
          r.currency_code,
          r.status,
          r.service_start_date,
          r.service_end_date ?? "",
          r.due_date,
          r.timezone_snapshot,
        ]),
      ),
    };
  }

  if (dataset === "settlements") {
    const rows = await db
      .prepare(
        `SELECT st.id, st.bill_id, st.kind, st.signed_bill_minor, st.bill_currency_code,
                st.source, st.verification_status, st.occurred_at,
                pa.name AS account_name, ca.signed_account_minor, ca.account_currency_code,
                ca.base_cost_minor, ca.base_cost_currency_code
         FROM settlements st
         LEFT JOIN cash_allocations ca ON ca.settlement_id = st.id
         LEFT JOIN payment_accounts pa ON pa.id = ca.account_id
         ORDER BY st.occurred_at DESC LIMIT 2000`,
      )
      .all<{
        id: string;
        bill_id: string;
        kind: string;
        signed_bill_minor: number;
        bill_currency_code: string;
        source: string;
        verification_status: string;
        occurred_at: string;
        account_name: string | null;
        signed_account_minor: number | null;
        account_currency_code: string | null;
        base_cost_minor: number | null;
        base_cost_currency_code: string | null;
      }>();

    return {
      filename: "nexsub-settlements.csv",
      csv: formatCsvDocument(
        [
          "id",
          "billId",
          "kind",
          "billAmount",
          "billCurrency",
          "source",
          "verificationStatus",
          "account",
          "accountAmount",
          "accountCurrency",
          "baseCost",
          "baseCurrency",
          "occurredAtUtc",
        ],
        rows.results.map((r) => [
          r.id,
          r.bill_id,
          r.kind,
          fmtPlain(r.signed_bill_minor, r.bill_currency_code),
          r.bill_currency_code,
          r.source,
          r.verification_status,
          r.account_name ?? "",
          r.signed_account_minor !== null && r.account_currency_code
            ? fmtPlain(r.signed_account_minor, r.account_currency_code)
            : "",
          r.account_currency_code ?? "",
          r.base_cost_minor !== null && r.base_cost_currency_code
            ? fmtPlain(r.base_cost_minor, r.base_cost_currency_code)
            : "",
          r.base_cost_currency_code ?? "",
          r.occurred_at,
        ]),
      ),
    };
  }

  if (dataset === "ledger") {
    const rows = await db
      .prepare(
        `SELECT l.id, pa.name AS account_name, l.kind, l.signed_minor, l.currency_code,
                l.purchase_cost_minor, l.purchase_cost_currency_code, l.note, l.occurred_at
         FROM account_ledger l
         INNER JOIN payment_accounts pa ON pa.id = l.account_id
         ORDER BY l.occurred_at DESC LIMIT 2000`,
      )
      .all<{
        id: string;
        account_name: string;
        kind: string;
        signed_minor: number;
        currency_code: string;
        purchase_cost_minor: number | null;
        purchase_cost_currency_code: string | null;
        note: string;
        occurred_at: string;
      }>();

    return {
      filename: "nexsub-account-ledger.csv",
      csv: formatCsvDocument(
        [
          "id",
          "account",
          "kind",
          "amount",
          "currency",
          "purchaseCost",
          "purchaseCostCurrency",
          "note",
          "occurredAtUtc",
        ],
        rows.results.map((r) => [
          r.id,
          r.account_name,
          r.kind,
          fmtPlain(r.signed_minor, r.currency_code),
          r.currency_code,
          r.purchase_cost_minor !== null && r.purchase_cost_currency_code
            ? fmtPlain(r.purchase_cost_minor, r.purchase_cost_currency_code)
            : "",
          r.purchase_cost_currency_code ?? "",
          r.note,
          r.occurred_at,
        ]),
      ),
    };
  }

  const report = await computeFinancialReport(db, {
    basis: "accrual",
    granularity: "month",
    startDate: filters.startDate,
    endDate: filters.endDate,
  });

  return {
    filename: "nexsub-finance-summary.csv",
    csv: formatCsvDocument(
      [
        "bucket",
        "basis",
        "startDate",
        "endDate",
        "baseCurrency",
        "costVerified",
        "costSelfReported",
        "costInferred",
        "costTotal",
        "netIncomeTotal",
        "selfCost",
        "coveragePercent",
        "rechargeCashflow",
        "incompleteConversion",
      ],
      report.buckets.map((b) => [
        b.bucketKey,
        report.basis,
        b.startDate,
        b.endDate,
        b.baseCurrency,
        fmtPlain(b.costBase.verifiedMinor, b.baseCurrency),
        fmtPlain(b.costBase.selfReportedMinor, b.baseCurrency),
        fmtPlain(b.costBase.inferredMinor, b.baseCurrency),
        fmtPlain(b.costBase.totalMinor, b.baseCurrency),
        fmtPlain(b.netIncomeBase.totalMinor, b.baseCurrency),
        b.selfCostBaseMinor !== null ? fmtPlain(b.selfCostBaseMinor, b.baseCurrency) : "不完整",
        b.coverageRatioPercent !== null ? String(b.coverageRatioPercent) : "不适用",
        fmtPlain(b.rechargeBaseMinor, b.baseCurrency),
        b.incompleteConversion ? "yes" : "no",
      ]),
    ),
  };
}

export async function listAuditEvents(
  db: D1Database,
  params: { entityType?: string; action?: string; limit?: number; offset?: number } = {},
): Promise<AuditEventItem[]> {
  const limit = Math.min(Math.max(params.limit ?? 50, 1), 100);
  const offset = Math.max(params.offset ?? 0, 0);
  const rows = await db
    .prepare(
      `SELECT id, actor, action, entity_type, entity_id, summary, request_id, created_at
       FROM audit_events
       WHERE (? IS NULL OR entity_type = ?)
         AND (? IS NULL OR action LIKE ?)
       ORDER BY created_at DESC
       LIMIT ? OFFSET ?`,
    )
    .bind(
      params.entityType || null,
      params.entityType || null,
      params.action ? `%${params.action}%` : null,
      params.action ? `%${params.action}%` : null,
      limit,
      offset,
    )
    .all<{
      id: string;
      actor: "owner" | "system";
      action: string;
      entity_type: string;
      entity_id: string;
      summary: string;
      request_id: string;
      created_at: string;
    }>();

  return rows.results.map((r) => ({
    id: r.id,
    actor: r.actor,
    action: r.action,
    entityType: r.entity_type,
    entityId: r.entity_id,
    summary: r.summary,
    requestId: r.request_id,
    createdAt: r.created_at,
  }));
}

/**
 * Build a desensitized operational diagnostics export containing ZERO tokens, hashes,
 * secrets, QR payloads, or private account notes (D226, D232, AC-M11).
 */
export async function buildSanitizedDiagnosticsSummary(
  db: D1Database,
  env: WorkerBindings,
): Promise<SanitizedDiagnosticsSummary> {
  const runtime = resolveRuntimeConfig(env);
  const [install, initialized, tgCfg, gwCfg, outboxCounts, jobRuns, audits] = await Promise.all([
    readInstallationState(db),
    isOwnerInitialized(db),
    readTelegramConfig(db, env),
    resolveNexBotGatewayRuntimeConfig(db, env),
    getOutboxCounts(db),
    listJobRuns(db, 10),
    listAuditEvents(db, { limit: 20 }),
  ]);

  const inst = install.status === "connected" ? install.installation : null;
  const isNexBotMode = gwCfg.mode === "nexbot";
  const telegramSecretsConfigured = isNexBotMode
    ? Boolean((env.NEXBOT_SERVICE || gwCfg.apiBaseUrl) && gwCfg.apiToken && gwCfg.callbackSecret.length >= 16)
    : tgCfg.botTokenConfigured && tgCfg.webhookSecretConfigured;
  const adminTelegramBound = isNexBotMode
    ? Boolean(gwCfg.adminRouteKey && (env.NEXBOT_SERVICE || gwCfg.apiBaseUrl) && gwCfg.apiToken)
    : tgCfg.adminBound;

  return {
    exportedAt: new Date().toISOString(),
    appVersion: runtime.appVersion,
    environment: runtime.environment,
    schemaVersion: inst?.schemaVersion ?? 0,
    expectedSchemaVersion: runtime.expectedSchemaVersion,
    runtimeEpoch: inst?.runtimeEpoch ?? 0,
    maintenanceMode: inst?.maintenanceMode ?? false,
    automationPaused: inst?.automationPaused ?? false,
    initialized,
    telegramSecretsConfigured,
    adminTelegramBound,
    outboxCounts,
    recentJobRuns: jobRuns,
    recentAuditErrors: audits,
  };
}

/**
 * Clean up expired sessions & 30-day short-lived logs ONLY.
 * Never deletes command_receipts, bills, settlements, ledger, or audit_events (AC-M11 / D274).
 */
export async function runManualShortTermCleanup(
  db: D1Database,
  requestId: string,
): Promise<{ deletedSessions: number; deletedJobRuns: number }> {
  const now = new Date();
  const nowIso = now.toISOString();
  const cutoff30d = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString();

  const [sessRes, jobsRes] = await db.batch([
    db
      .prepare(
        `DELETE FROM sessions
         WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR expires_at < ?`,
      )
      .bind(cutoff30d, nowIso),
    db
      .prepare(
        `DELETE FROM job_runs
         WHERE finished_at IS NOT NULL
           AND finished_at < ?
           AND status IN ('succeeded', 'skipped_paused', 'skipped_maintenance', 'skipped_lease')`,
      )
      .bind(cutoff30d),
    prepareAuditStatement(db, {
      actor: "owner",
      action: "ops.cleanup.short_term",
      entityType: "system",
      entityId: "1",
      summary: "清理过期会话与超过 30 天已完结短期任务日志（保留长期业务与防重记录）",
      requestId,
      createdAt: nowIso,
    }),
  ]);

  return {
    deletedSessions: sessRes?.meta.changes ?? 0,
    deletedJobRuns: jobsRes?.meta.changes ?? 0,
  };
}
