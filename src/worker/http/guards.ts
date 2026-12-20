import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { timingSafeEqualStrings } from "../../domain/auth/password";
import type { InstallationState } from "../../domain/system/schema";
import type { ApiErrorCode } from "../../shared/api";
import { verifyActiveSession, type ActiveSessionRecord } from "../db/auth";
import { checkDatabaseWriteGate, fenceBusinessWrites } from "../db/installation";
import { resolveRuntimeConfig, type WorkerBindings } from "../env";
import { AppHttpError } from "./errors";
import {
  assertSameOriginRequest,
  parseCookieValue,
  SESSION_COOKIE_NAME,
} from "./security";

export interface AppVariables {
  requestId: string;
}

export type NexSubContext = Context<{
  Bindings: WorkerBindings;
  Variables: AppVariables;
}>;

export function mapFailureCodeToStatus(code: ApiErrorCode): ContentfulStatusCode {
  switch (code) {
    case "BAD_INPUT":
      return 400;
    case "UNAUTHORIZED":
      return 401;
    case "FORBIDDEN":
    case "CSRF_FAILED":
      return 403;
    case "NOT_FOUND":
      return 404;
    case "CONFLICT":
      return 409;
    case "UNPROCESSABLE_ENTITY":
      return 422;
    case "RATE_LIMITED":
      return 429;
    case "MAINTENANCE_MODE":
    case "SERVICE_UNAVAILABLE":
    case "TELEGRAM_NOT_CONFIGURED":
      return 503;
    default:
      return 500;
  }
}

export async function requireSchemaGate(
  c: NexSubContext,
  options: { allowMaintenance: boolean },
): Promise<{ db: D1Database; installation: InstallationState }> {
  const runtime = resolveRuntimeConfig(c.env);
  const gate = await checkDatabaseWriteGate(
    c.env?.DB,
    runtime.expectedSchemaVersion,
  );

  if (gate.dbStatus !== "connected" || !c.env?.DB) {
    throw new AppHttpError(
      503,
      "SERVICE_UNAVAILABLE",
      "数据库未就绪或未初始化。",
    );
  }

  if (!gate.compatibility.compatible || !gate.installation) {
    throw new AppHttpError(
      503,
      "SERVICE_UNAVAILABLE",
      gate.compatibility.reason,
    );
  }

  if (!options.allowMaintenance && gate.installation.maintenanceMode) {
    throw new AppHttpError(
      503,
      "MAINTENANCE_MODE",
      "系统处于只读维护模式，暂停配置与业务写入。",
    );
  }

  return {
    db: options.allowMaintenance ? c.env.DB : fenceBusinessWrites(c.env.DB, gate.installation.runtimeEpoch),
    installation: gate.installation,
  };
}

export async function requireAuthenticatedSession(
  c: NexSubContext,
  db: D1Database,
  options: { verifyCsrf: boolean },
): Promise<ActiveSessionRecord> {
  if (options.verifyCsrf) {
    assertSameOriginRequest(c.req.raw);
  }

  const rawCookie = parseCookieValue(
    c.req.header("Cookie"),
    SESSION_COOKIE_NAME,
  );
  const active = await verifyActiveSession(db, rawCookie);
  if (!active) {
    throw new AppHttpError(401, "UNAUTHORIZED", "未登录或会话已失效。");
  }

  if (options.verifyCsrf) {
    const csrfHeader = c.req.header("X-CSRF-Token") ?? "";
    const csrfMatch = await timingSafeEqualStrings(
      csrfHeader,
      active.csrfToken,
    );
    if (!csrfMatch) {
      throw new AppHttpError(403, "CSRF_FAILED", "CSRF 校验失败。");
    }
  }

  return active;
}
