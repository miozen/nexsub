import { SUBSCRIPTIONS_CSV_TEMPLATE } from "../../domain/reporting/csv";
import type {
  AgendaKindFilter,
  BusinessType,
  FinanceBasis,
  FinanceGranularity,
} from "../../shared/api";
import {
  buildSanitizedDiagnosticsSummary,
  commitSubscriptionsCsvImport,
  exportCsvDataset,
  listAuditEvents,
  previewSubscriptionsCsvImport,
  runManualShortTermCleanup,
  type ExportDatasetKind,
} from "../db/csvData";
import { computeFinancialReport, getDashboardOverview } from "../db/reports";
import { AppHttpError, successEnvelope } from "./errors";
import { requireAuthenticatedSession, requireSchemaGate } from "./guards";
import type { NexSubHonoApp } from "./routesAuth";
import {
  parseJsonObject,
  readOptionalString,
  readRequiredString,
} from "./security";

export function registerReportsDataAndOpsRoutes(app: NexSubHonoApp): void {
  app.get("/api/v1/reports/dashboard", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const rawWin = c.req.query("windowDays");
    const winNum = rawWin ? Number.parseInt(rawWin, 10) : 30;
    const windowDays: 7 | 15 | 30 =
      winNum === 7 ? 7 : winNum === 15 ? 15 : 30;
    const rawKind = (c.req.query("agendaKind") ?? "all") as AgendaKindFilter;
    const agendaKind: AgendaKindFilter =
      rawKind === "renewal" || rawKind === "receivable" || rawKind === "member_change"
        ? rawKind
        : "all";

    const data = await getDashboardOverview(db, c.env, { windowDays, agendaKind });
    return c.json(successEnvelope(data, c.get("requestId")), 200);
  });

  app.get("/api/v1/reports/summary", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });

    const basisRaw = c.req.query("basis");
    const basis: FinanceBasis = basisRaw === "cash" ? "cash" : "accrual";
    const granRaw = c.req.query("granularity");
    const granularity: FinanceGranularity =
      granRaw === "quarter" ? "quarter" : granRaw === "year" ? "year" : "month";
    const fmRaw = c.req.query("forecastMonths");
    const forecastMonths = fmRaw ? Number.parseInt(fmRaw, 10) : 6;

    const bizRaw = c.req.query("businessType") as BusinessType | undefined;
    const businessType =
      bizRaw === "personal" || bizRaw === "shared_host" || bizRaw === "shared_participant"
        ? bizRaw
        : null;

    const report = await computeFinancialReport(db, {
      basis,
      granularity,
      startDate: c.req.query("startDate") || undefined,
      endDate: c.req.query("endDate") || undefined,
      forecastMonths: Number.isFinite(forecastMonths) ? forecastMonths : 6,
      platformId: c.req.query("platformId") || null,
      categoryId: c.req.query("categoryId") || null,
      businessType,
      accountId: c.req.query("accountId") || null,
    });

    return c.json(successEnvelope(report, c.get("requestId")), 200);
  });

  app.get("/api/v1/imports/subscriptions/template", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    return new Response(SUBSCRIPTIONS_CSV_TEMPLATE, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="nexsub-subscriptions-template.csv"',
        "Cache-Control": "no-store",
      },
    });
  });

  app.post("/api/v1/imports/subscriptions/preview", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const csvText = readRequiredString(body, "csvText", "csvText");
    if (csvText.length > 512 * 1024) {
      throw new AppHttpError(400, "BAD_INPUT", "CSV 体积超过 512 KiB 上限。");
    }
    const result = await previewSubscriptionsCsvImport(db, csvText);
    return c.json(successEnvelope(result, c.get("requestId")), 200);
  });

  app.post("/api/v1/imports/subscriptions/commit", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const csvText = readRequiredString(body, "csvText", "csvText");
    if (csvText.length > 512 * 1024) {
      throw new AppHttpError(400, "BAD_INPUT", "CSV 体积超过 512 KiB 上限。");
    }
    const idempotencyKey = readRequiredString(body, "idempotencyKey", "idempotencyKey");
    const fileName = readOptionalString(body, "fileName") ?? "import.csv";

    const result = await commitSubscriptionsCsvImport({
      db,
      csvText,
      fileName,
      idempotencyKey,
      requestId: c.get("requestId"),
    });
    return c.json(successEnvelope(result, c.get("requestId")), 200);
  });

  app.get("/api/v1/exports/csv", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const rawDataset = (c.req.query("dataset") ?? "bills") as ExportDatasetKind;
    const valid = new Set<ExportDatasetKind>([
      "subscriptions",
      "memberships",
      "bills",
      "settlements",
      "ledger",
      "finance_summary",
    ]);
    if (!valid.has(rawDataset)) {
      throw new AppHttpError(400, "BAD_INPUT", "不支持的导出数据集类型。");
    }

    const { filename, csv } = await exportCsvDataset(db, rawDataset, {
      startDate: c.req.query("startDate") || undefined,
      endDate: c.req.query("endDate") || undefined,
    });

    return new Response(csv, {
      status: 200,
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
      },
    });
  });

  app.get("/api/v1/ops/audit", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const limitRaw = c.req.query("limit");
    const offsetRaw = c.req.query("offset");
    const items = await listAuditEvents(db, {
      entityType: c.req.query("entityType") || undefined,
      action: c.req.query("action") || undefined,
      limit: limitRaw ? Number.parseInt(limitRaw, 10) : 50,
      offset: offsetRaw ? Number.parseInt(offsetRaw, 10) : 0,
    });
    return c.json(successEnvelope(items, c.get("requestId")), 200);
  });

  app.get("/api/v1/ops/diagnostics-summary", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const summary = await buildSanitizedDiagnosticsSummary(db, c.env);
    return c.json(successEnvelope(summary, c.get("requestId")), 200);
  });

  app.post("/api/v1/ops/cleanup", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const res = await runManualShortTermCleanup(db, c.get("requestId"));
    return c.json(successEnvelope(res, c.get("requestId")), 200);
  });
}
