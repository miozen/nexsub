import type { Context } from "hono";
import { AppHttpError } from "./errors";

export const SESSION_COOKIE_NAME = "nexsub_session";

export function parseCookieValue(
  cookieHeader: string | undefined,
  name: string,
): string | undefined {
  if (!cookieHeader) {
    return undefined;
  }
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const key = part.slice(0, eqIdx).trim();
    if (key === name) {
      return part.slice(eqIdx + 1).trim();
    }
  }
  return undefined;
}

export function isHttpsRequest(request: Request): boolean {
  try {
    const url = new URL(request.url);
    return url.protocol === "https:";
  } catch {
    return true;
  }
}

export function buildSessionCookie(
  token: string,
  maxAgeSeconds: number | null,
  isHttps: boolean,
): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (maxAgeSeconds !== null) {
    parts.push(`Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`);
  }
  if (isHttps) {
    parts.push("Secure");
  }
  return parts.join("; ");
}

export function buildClearSessionCookie(isHttps: boolean): string {
  return buildSessionCookie("", 0, isHttps);
}

/**
 * Reject cross-origin state-changing requests (D195, D260, AC-H07).
 */
export function assertSameOriginRequest(request: Request): void {
  const origin = request.headers.get("Origin");
  if (origin !== null) {
    let requestOrigin: string;
    let headerOrigin: string;
    try {
      requestOrigin = new URL(request.url).origin;
      headerOrigin = new URL(origin).origin;
    } catch {
      throw new AppHttpError(403, "CSRF_FAILED", "无效的请求来源 (Origin)。");
    }
    if (headerOrigin !== requestOrigin) {
      throw new AppHttpError(403, "CSRF_FAILED", "拒绝跨站请求。");
    }
  }

  const fetchSite = request.headers.get("Sec-Fetch-Site");
  if (fetchSite !== null) {
    const normalized = fetchSite.trim().toLowerCase();
    if (normalized === "cross-site") {
      throw new AppHttpError(403, "CSRF_FAILED", "拒绝跨站请求 (Sec-Fetch-Site)。");
    }
  }
}

export function getClientIp(request: Request): string {
  const cfIp = request.headers.get("CF-Connecting-IP");
  if (cfIp && cfIp.trim().length > 0) {
    return cfIp.trim();
  }
  const forwarded = request.headers.get("X-Forwarded-For");
  if (forwarded && forwarded.trim().length > 0) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) {
      return first;
    }
  }
  return "local";
}

export async function parseJsonObject(
  c: Context,
): Promise<Record<string, unknown>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new AppHttpError(400, "BAD_INPUT", "请求体必须为合法的 JSON 对象。");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new AppHttpError(400, "BAD_INPUT", "请求体必须为 JSON 对象。");
  }
  return body as Record<string, unknown>;
}

export function readRequiredString(
  obj: Record<string, unknown>,
  key: string,
  label: string,
): string {
  const value = obj[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new AppHttpError(400, "BAD_INPUT", `缺少有效字段：${label}。`);
  }
  return value;
}

export function readOptionalString(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new AppHttpError(400, "BAD_INPUT", `字段 ${key} 必须为字符串。`);
  }
  return value;
}

export function readOptionalNullableString(
  obj: Record<string, unknown>,
  key: string,
): string | null | undefined {
  const value = obj[key];
  if (value === undefined || value === null) {
    return value;
  }
  if (typeof value !== "string") {
    throw new AppHttpError(400, "BAD_INPUT", `字段 ${key} 必须为字符串或 null。`);
  }
  return value;
}

export function readOptionalInt(
  obj: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new AppHttpError(400, "BAD_INPUT", `字段 ${key} 必须为整数。`);
  }
  return value;
}

export function readOptionalBoolean(
  obj: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = obj[key];
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "boolean") {
    throw new AppHttpError(400, "BAD_INPUT", `字段 ${key} 必须为布尔值。`);
  }
  return value;
}
