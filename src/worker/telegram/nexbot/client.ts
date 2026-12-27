import { timingSafeEqualStrings } from "../../../domain/auth/password";
import type { WorkerBindings } from "../../env";
import { resolveNexBotAdminRouteKey, type ResolvedNexBotGatewayConfig } from "./config";

export type GatewayFetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export interface GatewayCallOutcome<T = unknown> {
  ok: boolean;
  status: "sent" | "retryable" | "permanent" | "unknown";
  data?: T;
  detail: string;
  retryAfterSeconds?: number;
}

async function computeHmacSha256Hex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  const bytes = new Uint8Array(sig);
  let out = "";
  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0");
  }
  return out;
}

export async function verifyNexBotInboundSignature(params: {
  secret: string;
  timestampHeader: string | null;
  signatureHeader: string | null;
  rawBody: string;
  nowMs?: number;
}): Promise<{ ok: true } | { ok: false; reason: string }> {
  const tsRaw = params.timestampHeader?.trim() ?? "";
  const sigRaw = params.signatureHeader?.trim() ?? "";
  if (!tsRaw || !sigRaw.startsWith("sha256=")) {
    return { ok: false, reason: "缺少有效的 NexBot 时间戳或 HMAC 签名头。" };
  }

  const tsSec = Number.parseInt(tsRaw, 10);
  const nowSec = Math.floor((params.nowMs ?? Date.now()) / 1000);
  if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > 300) {
    return { ok: false, reason: "NexBot 请求时间戳超出 ±300 秒防重放窗口。" };
  }

  const providedHex = sigRaw.slice("sha256=".length).toLowerCase();
  const expectedHex = await computeHmacSha256Hex(
    params.secret,
    `${tsRaw}.${params.rawBody}`,
  );
  const valid = await timingSafeEqualStrings(providedHex, expectedHex);
  if (!valid) {
    return { ok: false, reason: "NexBot HMAC 签名校验失败。" };
  }

  return { ok: true };
}

/**
 * Outbound adapter for NexSub -> NexBot `/api/gw/v1/*` (Service Binding preferred, HTTP fallback).
 */
export class NexBotGatewayAdapter {
  private readonly env: WorkerBindings;
  private readonly fetcher: GatewayFetchFn;
  private readonly serviceKey: string;
  private readonly apiToken: string;
  private readonly apiBaseUrl: string;
  readonly adminRouteKey: string;

  constructor(params: {
    env: WorkerBindings;
    resolvedConfig?: ResolvedNexBotGatewayConfig;
    gatewayFetch?: GatewayFetchFn;
  }) {
    this.env = params.env;
    this.serviceKey =
      params.resolvedConfig?.serviceKey ||
      params.env.NEXBOT_SERVICE_KEY?.trim() ||
      "nexsub";
    this.apiToken =
      params.resolvedConfig?.apiToken ??
      params.env.NEXBOT_API_TOKEN?.trim() ??
      "";
    this.apiBaseUrl = (
      params.resolvedConfig?.apiBaseUrl ??
      params.env.NEXBOT_API_BASE_URL?.trim() ??
      ""
    ).replace(/\/+$/, "");
    this.adminRouteKey =
      params.resolvedConfig?.adminRouteKey || resolveNexBotAdminRouteKey(params.env);
    this.fetcher =
      params.gatewayFetch ??
      ((input, init) => {
        if (this.env.NEXBOT_SERVICE) {
          return this.env.NEXBOT_SERVICE.fetch(input, init);
        }
        return fetch(input, init);
      });
  }

  isConfigured(): boolean {
    const hasEndpoint = Boolean(this.env.NEXBOT_SERVICE || this.apiBaseUrl);
    return hasEndpoint && this.apiToken.length > 0;
  }

  private buildUrl(path: string): string {
    if (this.env.NEXBOT_SERVICE) {
      return `https://nexbot.internal${path}`;
    }
    return `${this.apiBaseUrl}${path}`;
  }

  private baseHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      Authorization: `Bearer ${this.apiToken}`,
      "X-NexBot-Service": this.serviceKey,
      ...extra,
    };
  }

  async dispatchMessage(params: {
    idempotencyKey: string;
    routeKey?: string;
    targetChatId?: string | null;
    targetTopicId?: string | null;
    logicalMessageKey?: string | null;
    mode: "create" | "upsert" | "edit_only";
    text: string;
    parseMode?: "HTML" | "MarkdownV2" | null;
    media?: Array<{ type: "photo" | "document" | "voice"; mediaKey: string }>;
    buttons?: Array<
      Array<{
        text: string;
        action: string;
        payload: Record<string, unknown>;
        singleUse?: boolean;
        expiresInSeconds?: number;
      }>
    >;
    options?: {
      replyToLogicalMessageKey?: string | null;
      pin?: boolean;
      unpinOnUpdate?: boolean;
      disableNotification?: boolean;
    };
  }): Promise<GatewayCallOutcome<{ jobId: string; status: string; replayed: boolean }>> {
    if (!this.isConfigured()) {
      return {
        ok: false,
        status: "permanent",
        detail: "未配置 NexBot 网关端点或 NEXBOT_API_TOKEN。",
      };
    }

    try {
      const resp = await this.fetcher(this.buildUrl("/api/gw/v1/messages/dispatch"), {
        method: "POST",
        headers: this.baseHeaders({
          "Content-Type": "application/json",
          "Idempotency-Key": params.idempotencyKey,
        }),
        body: JSON.stringify({
          ...(params.routeKey ? { routeKey: params.routeKey } : {}),
          ...(params.targetChatId ? { targetChatId: params.targetChatId } : {}),
          ...(params.targetTopicId ? { targetTopicId: params.targetTopicId } : {}),
          logicalMessageKey: params.logicalMessageKey ?? null,
          mode: params.mode,
          content: {
            text: params.text,
            parseMode: params.parseMode ?? "HTML",
            disableWebPagePreview: true,
            media: params.media ?? [],
          },
          buttons: params.buttons ?? [],
          options: params.options ?? {},
        }),
      });

      const json = (await resp.json().catch(() => null)) as {
        ok?: boolean;
        data?: { jobId: string; status: string; replayed: boolean };
        error?: { code?: string; message?: string; retryable?: boolean };
      } | null;

      if (resp.ok && json?.ok && json.data) {
        return { ok: true, status: "sent", data: json.data, detail: "已交由 NexBot 网关派发。" };
      }

      const msg = json?.error?.message ?? `NexBot HTTP ${resp.status}`;
      if (resp.status === 429 || resp.status === 503 || json?.error?.retryable) {
        return { ok: false, status: "retryable", detail: msg };
      }
      if (resp.status >= 500) {
        return {
          ok: false,
          status: params.mode === "edit_only" ? "retryable" : "unknown",
          detail: msg,
        };
      }
      return { ok: false, status: "permanent", detail: msg };
    } catch (err) {
      return {
        ok: false,
        status: params.mode === "edit_only" ? "retryable" : "unknown",
        detail: err instanceof Error ? err.message : "调用 NexBot 网关网络失败",
      };
    }
  }

  async uploadMedia(params: {
    mediaKey: string;
    bytes: Uint8Array;
    contentType: string;
    filename: string;
    retention: "ephemeral" | "reusable";
  }): Promise<GatewayCallOutcome> {
    if (!this.isConfigured()) {
      return { ok: false, status: "permanent", detail: "NexBot 网关未配置。" };
    }
    try {
      const copy = new Uint8Array(params.bytes.byteLength);
      copy.set(params.bytes);
      const resp = await this.fetcher(
        this.buildUrl(`/api/gw/v1/media/${encodeURIComponent(params.mediaKey)}`),
        {
          method: "PUT",
          headers: this.baseHeaders({
            "Content-Type": params.contentType,
            "X-NexBot-Filename": params.filename,
            "X-NexBot-Retention": params.retention,
          }),
          body: copy,
        },
      );
      if (resp.ok) {
        return { ok: true, status: "sent", detail: "媒体已同步至 NexBot。" };
      }
      return {
        ok: false,
        status: resp.status >= 500 || resp.status === 429 ? "retryable" : "permanent",
        detail: `NexBot 媒体上传失败 (HTTP ${resp.status})`,
      };
    } catch (err) {
      return {
        ok: false,
        status: "retryable",
        detail: err instanceof Error ? err.message : "上传媒体网络异常",
      };
    }
  }

  async lookupMember(params: {
    tgUserId: string;
    routeKey: string;
  }): Promise<
    | {
        ok: true;
        status: string;
        user: {
          id: string;
          username: string | null;
          firstName: string;
          lastName: string | null;
          isBot: boolean;
        };
      }
    | { ok: false; detail: string }
  > {
    if (!this.isConfigured()) {
      return { ok: false, detail: "NexBot 网关未配置。" };
    }
    try {
      const qs = new URLSearchParams({
        tgUserId: params.tgUserId,
        routeKey: params.routeKey,
      }).toString();
      const resp = await this.fetcher(
        this.buildUrl(`/api/gw/v1/targets/lookup-member?${qs}`),
        {
          method: "GET",
          headers: this.baseHeaders(),
        },
      );
      const json = (await resp.json().catch(() => null)) as {
        ok?: boolean;
        data?: {
          status: string;
          user: {
            id: string;
            username: string | null;
            firstName: string;
            lastName: string | null;
            isBot: boolean;
          };
        };
        error?: { message?: string };
      } | null;

      if (resp.ok && json?.ok && json.data) {
        return { ok: true, status: json.data.status, user: json.data.user };
      }
      return { ok: false, detail: json?.error?.message ?? `HTTP ${resp.status}` };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : "查询成员失败" };
    }
  }

  async checkHealth(): Promise<
    | { ok: true; status: string; botUsername: string | null }
    | { ok: false; detail: string }
  > {
    if (!this.env.NEXBOT_SERVICE && !this.apiBaseUrl) {
      return { ok: false, detail: "尚未配置 NexBot 网关地址。" };
    }
    try {
      const resp = await this.fetcher(this.buildUrl("/api/v1/health"), {
        method: "GET",
      });
      const json = (await resp.json().catch(() => null)) as {
        ok?: boolean;
        data?: {
          status?: string;
          activeBot?: { username?: string | null } | null;
        };
        error?: { message?: string };
      } | null;
      if (resp.ok && json?.ok) {
        return {
          ok: true,
          status: json.data?.status ?? "ok",
          botUsername: json.data?.activeBot?.username ?? null,
        };
      }
      return { ok: false, detail: json?.error?.message ?? `HTTP ${resp.status}` };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : "连接 NexBot 网关失败" };
    }
  }
}
