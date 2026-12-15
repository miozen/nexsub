import type {
  AgendaKindFilter,
  AuditEventItem,
  BusinessType,
  CsvImportCommitResult,
  CsvImportPreviewResult,
  DashboardOverviewData,
  FinanceBasis,
  FinanceGranularity,
  FinancialReportData,
  SanitizedDiagnosticsSummary,
} from "../../shared/api";
import { requestJson } from "./client";

export function getDashboardOverviewApi(params: {
  windowDays?: 7 | 15 | 30;
  agendaKind?: AgendaKindFilter;
} = {}): Promise<DashboardOverviewData> {
  const qs = new URLSearchParams();
  if (params.windowDays) qs.set("windowDays", String(params.windowDays));
  if (params.agendaKind) qs.set("agendaKind", params.agendaKind);
  const query = qs.toString();
  return requestJson<DashboardOverviewData>(
    `/api/v1/reports/dashboard${query ? `?${query}` : ""}`,
  );
}

export function getFinancialReportApi(params: {
  basis?: FinanceBasis;
  granularity?: FinanceGranularity;
  startDate?: string;
  endDate?: string;
  forecastMonths?: number;
  platformId?: string;
  categoryId?: string;
  businessType?: BusinessType | "";
  accountId?: string;
} = {}): Promise<FinancialReportData> {
  const qs = new URLSearchParams();
  if (params.basis) qs.set("basis", params.basis);
  if (params.granularity) qs.set("granularity", params.granularity);
  if (params.startDate) qs.set("startDate", params.startDate);
  if (params.endDate) qs.set("endDate", params.endDate);
  if (params.forecastMonths) qs.set("forecastMonths", String(params.forecastMonths));
  if (params.platformId) qs.set("platformId", params.platformId);
  if (params.categoryId) qs.set("categoryId", params.categoryId);
  if (params.businessType) qs.set("businessType", params.businessType);
  if (params.accountId) qs.set("accountId", params.accountId);
  const query = qs.toString();
  return requestJson<FinancialReportData>(
    `/api/v1/reports/summary${query ? `?${query}` : ""}`,
  );
}

export function previewSubscriptionsCsvApi(
  csvText: string,
): Promise<CsvImportPreviewResult> {
  return requestJson<CsvImportPreviewResult>(
    "/api/v1/imports/subscriptions/preview",
    {
      method: "POST",
      body: { csvText },
    },
  );
}

export function commitSubscriptionsCsvApi(input: {
  csvText: string;
  fileName: string;
  idempotencyKey: string;
}): Promise<CsvImportCommitResult> {
  return requestJson<CsvImportCommitResult>(
    "/api/v1/imports/subscriptions/commit",
    {
      method: "POST",
      body: input,
    },
  );
}

export function listAuditEventsApi(params: {
  entityType?: string;
  action?: string;
  limit?: number;
  offset?: number;
} = {}): Promise<AuditEventItem[]> {
  const qs = new URLSearchParams();
  if (params.entityType) qs.set("entityType", params.entityType);
  if (params.action) qs.set("action", params.action);
  if (params.limit) qs.set("limit", String(params.limit));
  if (params.offset) qs.set("offset", String(params.offset));
  const query = qs.toString();
  return requestJson<AuditEventItem[]>(
    `/api/v1/ops/audit${query ? `?${query}` : ""}`,
  );
}

export function getSanitizedDiagnosticsSummaryApi(): Promise<SanitizedDiagnosticsSummary> {
  return requestJson<SanitizedDiagnosticsSummary>("/api/v1/ops/diagnostics-summary");
}

export function runShortTermCleanupApi(): Promise<{
  deletedSessions: number;
  deletedJobRuns: number;
}> {
  return requestJson("/api/v1/ops/cleanup", {
    method: "POST",
    body: {},
  });
}
