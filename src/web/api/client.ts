import type {
  ApiResponse,
  DateFormatPreference,
  OpsStatusData,
  ReferenceDataBundle,
  SessionStatusData,
  SystemPreferences,
  ThemePreference,
  TrustModePreference,
} from "../../shared/api";

let currentCsrfToken: string | null = null;
let unauthorizedHandler: (() => void) | null = null;

export function setCsrfToken(token: string | null): void {
  currentCsrfToken = token;
}

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

export function getCsrfToken(): string | null {
  return currentCsrfToken;
}

export class ApiClientError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly requestId: string;

  constructor(status: number, code: string, message: string, requestId: string) {
    super(message);
    this.name = "ApiClientError";
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

export async function requestJson<T>(
  path: string,
  options: {
    method?: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
    body?: unknown;
  } = {},
): Promise<T> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = {
    Accept: "application/json",
  };

  if (options.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  if (method !== "GET" && currentCsrfToken) {
    headers["X-CSRF-Token"] = currentCsrfToken;
  }

  const response = await fetch(path, {
    method,
    headers,
    credentials: "same-origin",
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const contentType = response.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().includes("application/json")) {
    throw new ApiClientError(
      response.status,
      "UNEXPECTED_RESPONSE",
      `服务器返回非 JSON 响应 (${response.status})`,
      "",
    );
  }

  const parsed = (await response.json()) as ApiResponse<T>;
  if (!parsed.ok) {
    if (response.status === 401 && !path.startsWith("/api/v1/auth/")) {
      setCsrfToken(null);
      unauthorizedHandler?.();
    }
    throw new ApiClientError(
      response.status,
      parsed.error.code,
      parsed.error.message,
      parsed.error.requestId,
    );
  }

  return parsed.data;
}

export async function getSessionStatus(): Promise<SessionStatusData> {
  const data = await requestJson<SessionStatusData>("/api/v1/auth/session");
  setCsrfToken(data.csrfToken);
  return data;
}

export async function submitSetup(
  bootstrapSecret: string,
  password: string,
): Promise<SessionStatusData> {
  const data = await requestJson<SessionStatusData>("/api/v1/auth/setup", {
    method: "POST",
    body: { bootstrapSecret, password },
  });
  setCsrfToken(data.csrfToken);
  return data;
}

export async function submitLogin(
  password: string,
  rememberMe = false,
): Promise<SessionStatusData> {
  const data = await requestJson<SessionStatusData>("/api/v1/auth/login", {
    method: "POST",
    body: { password, rememberMe },
  });
  setCsrfToken(data.csrfToken);
  return data;
}

export async function submitLogout(): Promise<void> {
  await requestJson<{ loggedOut: boolean }>("/api/v1/auth/logout", {
    method: "POST",
  });
  setCsrfToken(null);
}

export async function submitRecover(
  recoverySecret: string,
  newPassword: string,
): Promise<void> {
  await requestJson<{ recovered: boolean }>("/api/v1/auth/recover", {
    method: "POST",
    body: { recoverySecret, newPassword },
  });
  setCsrfToken(null);
}

export async function submitPasswordChange(
  currentPassword: string,
  newPassword: string,
): Promise<SessionStatusData> {
  const data = await requestJson<SessionStatusData>("/api/v1/auth/password", {
    method: "POST",
    body: { currentPassword, newPassword },
  });
  setCsrfToken(data.csrfToken);
  return data;
}

export async function submitRevokeAllSessions(
  currentPassword: string,
): Promise<void> {
  await requestJson<{ revokedAll: boolean }>("/api/v1/auth/sessions/revoke", {
    method: "POST",
    body: { currentPassword },
  });
  setCsrfToken(null);
}

export function getSettings(): Promise<SystemPreferences> {
  return requestJson<SystemPreferences>("/api/v1/settings");
}

export function patchSettings(payload: {
  expectedVersion: number;
  timezone?: string;
  baseCurrency?: string;
  theme?: ThemePreference;
  dateFormat?: DateFormatPreference;
  sessionTtlDays?: number;
  defaultLeadDays?: number;
  defaultDueOffsetDays?: number;
  defaultTrustMode?: TrustModePreference;
  defaultRenewalRemindDays?: number;
  defaultLowBalanceRemindDays?: number;
  defaultDailyNotifyTime?: string;
  defaultForecastDays?: number;
}): Promise<SystemPreferences> {
  return requestJson<SystemPreferences>("/api/v1/settings", {
    method: "PATCH",
    body: payload,
  });
}

export function restoreSettingsDefaults(
  currentPassword: string,
): Promise<SystemPreferences> {
  return requestJson<SystemPreferences>("/api/v1/settings/restore-defaults", {
    method: "POST",
    body: { currentPassword },
  });
}

export function getReferenceData(): Promise<ReferenceDataBundle> {
  return requestJson<ReferenceDataBundle>("/api/v1/reference-data");
}

export function seedReferenceDefaults(): Promise<{ bundle: ReferenceDataBundle }> {
  return requestJson<{ bundle: ReferenceDataBundle }>("/api/v1/reference-data/seed", {
    method: "POST",
  });
}

export function createCategoryItem(payload: {
  name: string;
  iconKey: string;
  sortOrder?: number;
}): Promise<ReferenceDataBundle> {
  return requestJson<ReferenceDataBundle>("/api/v1/reference-data/categories", {
    method: "POST",
    body: payload,
  });
}

export function updateCategoryItem(
  id: string,
  payload: { name?: string; iconKey?: string; sortOrder?: number; isActive?: boolean },
): Promise<ReferenceDataBundle> {
  return requestJson<ReferenceDataBundle>(
    `/api/v1/reference-data/categories/${encodeURIComponent(id)}`,
    { method: "PATCH", body: payload },
  );
}

export function deleteCategoryItem(id: string): Promise<ReferenceDataBundle> {
  return requestJson<ReferenceDataBundle>(
    `/api/v1/reference-data/categories/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

export function createPlatformItem(payload: {
  name: string;
  categoryId?: string | null;
  iconKey?: string | null;
  sortOrder?: number;
}): Promise<ReferenceDataBundle> {
  return requestJson<ReferenceDataBundle>("/api/v1/reference-data/platforms", {
    method: "POST",
    body: payload,
  });
}

export function updatePlatformItem(
  id: string,
  payload: {
    name?: string;
    categoryId?: string | null;
    iconKey?: string | null;
    sortOrder?: number;
    isActive?: boolean;
  },
): Promise<ReferenceDataBundle> {
  return requestJson<ReferenceDataBundle>(
    `/api/v1/reference-data/platforms/${encodeURIComponent(id)}`,
    { method: "PATCH", body: payload },
  );
}

export function deletePlatformItem(id: string): Promise<ReferenceDataBundle> {
  return requestJson<ReferenceDataBundle>(
    `/api/v1/reference-data/platforms/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

export function createCurrencyItem(payload: {
  code: string;
  name: string;
  symbol: string;
  minorUnits: number;
  sortOrder?: number;
}): Promise<ReferenceDataBundle> {
  return requestJson<ReferenceDataBundle>("/api/v1/reference-data/currencies", {
    method: "POST",
    body: payload,
  });
}

export function updateCurrencyItem(
  code: string,
  payload: { name?: string; symbol?: string; sortOrder?: number; isActive?: boolean },
): Promise<ReferenceDataBundle> {
  return requestJson<ReferenceDataBundle>(
    `/api/v1/reference-data/currencies/${encodeURIComponent(code)}`,
    { method: "PATCH", body: payload },
  );
}

export function deleteCurrencyItem(code: string): Promise<ReferenceDataBundle> {
  return requestJson<ReferenceDataBundle>(
    `/api/v1/reference-data/currencies/${encodeURIComponent(code)}`,
    { method: "DELETE" },
  );
}

export function createRegionItem(payload: {
  code: string;
  name: string;
  sortOrder?: number;
}): Promise<ReferenceDataBundle> {
  return requestJson<ReferenceDataBundle>("/api/v1/reference-data/regions", {
    method: "POST",
    body: payload,
  });
}

export function updateRegionItem(
  id: string,
  payload: { name?: string; sortOrder?: number; isActive?: boolean },
): Promise<ReferenceDataBundle> {
  return requestJson<ReferenceDataBundle>(
    `/api/v1/reference-data/regions/${encodeURIComponent(id)}`,
    { method: "PATCH", body: payload },
  );
}

export function deleteRegionItem(id: string): Promise<ReferenceDataBundle> {
  return requestJson<ReferenceDataBundle>(
    `/api/v1/reference-data/regions/${encodeURIComponent(id)}`,
    { method: "DELETE" },
  );
}

export function upsertExchangeRateItem(payload: {
  fromCurrency: string;
  toCurrency: string;
  rateDecimal: string;
  note?: string;
}): Promise<ReferenceDataBundle> {
  return requestJson<ReferenceDataBundle>("/api/v1/rates", {
    method: "POST",
    body: payload,
  });
}

export function deleteExchangeRateItem(id: string): Promise<ReferenceDataBundle> {
  return requestJson<ReferenceDataBundle>(`/api/v1/rates/${encodeURIComponent(id)}`, {
    method: "DELETE",
  });
}

export function getOpsStatus(): Promise<OpsStatusData> {
  return requestJson<OpsStatusData>("/api/v1/ops/status");
}

export function toggleMaintenanceMode(
  enabled: boolean,
  currentPassword: string,
): Promise<{ maintenanceMode: boolean }> {
  return requestJson<{ maintenanceMode: boolean }>("/api/v1/ops/maintenance", {
    method: "POST",
    body: { enabled, currentPassword },
  });
}
