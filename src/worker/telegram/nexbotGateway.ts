import { timingSafeEqualStrings } from "../../domain/auth/password";
import {
  escapeTgHtml,
  formatMinorAmount,
  renderGroupBatchMessage,
  type BatchMemberRenderLine,
} from "../../domain/notifications/templates";
import type { ApiErrorCode, MessageTheme } from "../../shared/api";
import { getQrAssetBinary } from "../db/accounts";
import { checkDatabaseWriteGate, fenceBusinessWrites } from "../db/installation";
import { reviewPaymentClaim, submitPaymentClaim } from "../db/settlements";
import {
  readCarNotificationConfig,
  readMessageTemplate,
  readNotificationRules,
  readTelegramConfig,
  recordTelegramMemberDiscovery,
  upsertTelegramTarget,
} from "../db/telegram";
import { resolveRuntimeConfig, type WorkerBindings } from "../env";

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

export function isNexBotGatewayMode(env: WorkerBindings | undefined): boolean {
  return env?.TELEGRAM_GATEWAY_MODE?.trim().toLowerCase() === "nexbot";
}

export function resolveNexBotAdminRouteKey(env: WorkerBindings | undefined): string {
  return env?.NEXBOT_ADMIN_ROUTE_KEY?.trim() || "nexsub.admin.dm";
}

export function resolveNexBotCarRouteKey(carId: string): string {
  return `nexsub.car.${carId}`;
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

  constructor(params: { env: WorkerBindings; gatewayFetch?: GatewayFetchFn }) {
    this.env = params.env;
    this.serviceKey = params.env.NEXBOT_SERVICE_KEY?.trim() || "nexsub";
    this.apiToken = params.env.NEXBOT_API_TOKEN?.trim() || "";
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
    const hasEndpoint = Boolean(
      this.env.NEXBOT_SERVICE || this.env.NEXBOT_API_BASE_URL?.trim(),
    );
    return hasEndpoint && this.apiToken.length > 0;
  }

  private buildUrl(path: string): string {
    if (this.env.NEXBOT_SERVICE) {
      return `https://nexbot.internal${path}`;
    }
    const base = (this.env.NEXBOT_API_BASE_URL ?? "").trim().replace(/\/+$/, "");
    return `${base}${path}`;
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
    routeKey: string;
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
          routeKey: params.routeKey,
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
}

/**
 * Sync a car bill batch via NexBot gateway (`mode: "upsert"`, logicalMessageKey = `nexsub:batch:<id>`).
 */
export async function syncBillBatchViaNexBot(params: {
  db: D1Database;
  adapter: NexBotGatewayAdapter;
  batchId: string;
  idempotencySuffix: string;
}): Promise<{
  status: "sent" | "skipped" | "retryable" | "permanent" | "unknown";
  detail: string;
}> {
  const [batch, billRows, globalTemplate] = await Promise.all([
    params.db
      .prepare(
        `SELECT bb.id AS batch_id, bb.car_id, c.title AS car_title, bb.start_date,
                bb.due_date, bb.currency_code, COALESCE(rc.minor_units, 2) AS minor_units,
                bb.status AS batch_status, bb.version AS batch_version
         FROM bill_batches bb
         INNER JOIN cars c ON c.id = bb.car_id
         LEFT JOIN reference_currencies rc ON rc.code = bb.currency_code
         WHERE bb.id = ? LIMIT 1`,
      )
      .bind(params.batchId)
      .first<{
        batch_id: string;
        car_id: string;
        car_title: string;
        start_date: string;
        due_date: string;
        currency_code: string;
        minor_units: number;
        batch_status: "open" | "settled" | "voided";
        batch_version: number;
      }>(),
    params.db
      .prepare(
        `SELECT b.id AS bill_id, b.subject_id, mship.member_id, b.subject_name_snapshot AS member_display_name,
                b.service_start_date, b.service_end_date, b.final_amount_minor,
                b.net_settled_minor, b.remaining_minor, b.status, b.version,
                EXISTS(SELECT 1 FROM payment_claims pc WHERE pc.bill_id = b.id AND pc.status = 'pending') AS has_pending_claim
         FROM bills b
         LEFT JOIN memberships mship ON b.subject_type = 'membership' AND mship.id = b.subject_id
         WHERE b.batch_id = ?
         ORDER BY b.subject_name_snapshot ASC, b.created_at ASC`,
      )
      .bind(params.batchId)
      .all<{
        bill_id: string;
        subject_id: string;
        member_id: string | null;
        member_display_name: string;
        service_start_date: string;
        service_end_date: string | null;
        final_amount_minor: number;
        net_settled_minor: number;
        remaining_minor: number;
        status: "pending" | "settled" | "voided";
        version: number;
        has_pending_claim: number;
      }>(),
    readMessageTemplate(params.db),
  ]);

  if (!batch) return { status: "permanent", detail: "合租账单批次不存在。" };
  if (billRows.results.length === 0) return { status: "skipped", detail: "批次内无账单明细。" };

  const carConfig = await readCarNotificationConfig(params.db, batch.car_id);
  if (!carConfig || !carConfig.notifyEnabled) {
    return { status: "skipped", detail: "该车已关闭群通知。" };
  }

  const primaryQrId = carConfig.combinedQrAssetId ?? carConfig.qrAssetIds[0] ?? null;
  const mediaList: Array<{ type: "photo"; mediaKey: string }> = [];
  if (primaryQrId) {
    const qrBinary = await getQrAssetBinary(params.db, primaryQrId);
    if (qrBinary) {
      const mediaKey = `nexsub:qr:${primaryQrId}`;
      const uploadRes = await params.adapter.uploadMedia({
        mediaKey,
        bytes: qrBinary.bytes,
        contentType: qrBinary.contentType,
        filename: `${primaryQrId}.png`,
        retention: "reusable",
      });
      if (uploadRes.ok) {
        mediaList.push({ type: "photo", mediaKey });
      }
    }
  }

  const theme: MessageTheme = carConfig.themeOverride ?? globalTemplate.defaultTheme;
  const templateSnapshot = {
    titleTemplate: carConfig.customTitle || globalTemplate.titleTemplate,
    openingTemplate: carConfig.customOpening || globalTemplate.openingTemplate,
    closingTemplate: carConfig.customClosing || globalTemplate.closingTemplate,
    salutation: carConfig.customSalutation || globalTemplate.salutation,
    hideOptionalSummary:
      carConfig.hideOptionalSummary || globalTemplate.hideOptionalSummary,
  };

  const memberLines: BatchMemberRenderLine[] = billRows.results.map((b) => ({
    billId: b.bill_id,
    memberDisplayName: b.member_display_name,
    serviceStartDate: b.service_start_date,
    serviceEndDate: b.service_end_date,
    finalAmountMinor: b.final_amount_minor,
    netSettledMinor: b.net_settled_minor,
    remainingMinor: b.remaining_minor,
    displayStatus:
      b.status === "voided"
        ? "voided"
        : b.remaining_minor === 0
          ? "settled"
          : b.net_settled_minor > 0
            ? "partial"
            : "pending",
    hasPendingClaim: b.has_pending_claim === 1,
  }));

  const rendered = renderGroupBatchMessage({
    carTitle: batch.car_title,
    startDate: batch.start_date,
    dueDate: batch.due_date,
    currencyCode: batch.currency_code,
    minorUnits: batch.minor_units,
    batchStatus: batch.batch_status,
    theme,
    template: templateSnapshot,
    members: memberLines,
    hasQr: mediaList.length > 0,
  });

  const buttons: Array<
    Array<{ text: string; action: string; payload: Record<string, unknown> }>
  > = [];
  if (!rendered.buttonsRemoved) {
    const actionable = billRows.results.filter(
      (b) => b.status === "pending" && b.remaining_minor > 0 && b.has_pending_claim !== 1,
    );
    for (const b of actionable) {
      buttons.push([
        {
          text: `✅ 我已付款 · ${b.member_display_name}`,
          action: "pay_bill",
          payload: {
            billId: b.bill_id,
            batchId: batch.batch_id,
            memberId: b.member_id,
            expectedVersion: b.version,
          },
        },
      ]);
    }
  }

  const allSettledOrClosed = rendered.buttonsRemoved;
  const dispatchRes = await params.adapter.dispatchMessage({
    idempotencyKey: `nexsub:batch:${batch.batch_id}:${params.idempotencySuffix}`,
    routeKey: resolveNexBotCarRouteKey(batch.car_id),
    logicalMessageKey: `nexsub:batch:${batch.batch_id}`,
    mode: "upsert",
    text: rendered.chunks.join("\n"),
    parseMode: "HTML",
    media: mediaList,
    buttons,
    options: {
      pin: !allSettledOrClosed,
      unpinOnUpdate: allSettledOrClosed,
      disableNotification: true,
    },
  });

  return { status: dispatchRes.status, detail: dispatchRes.detail };
}

/**
 * Dispatch a single NexSub `outbox_events` row through NexBot Gateway (NB-06).
 */
export async function dispatchOutboxRowViaNexBot(params: {
  db: D1Database;
  env: WorkerBindings;
  adapter: NexBotGatewayAdapter;
  row: {
    id: string;
    event_key: string;
    event_type: string;
    target_type: string;
    target_id: string;
    payload_json: string;
  };
  rules: Awaited<ReturnType<typeof readNotificationRules>>;
  syncedBatchesThisRun: Set<string>;
}): Promise<{
  status: "sent" | "skipped" | "retryable" | "permanent" | "unknown";
  detail: string;
  retryAfterSeconds?: number;
}> {
  const { db, env, adapter, row, rules, syncedBatchesThisRun } = params;
  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(row.payload_json) as Record<string, unknown>;
  } catch {
    // ignore malformed payload json
  }

  const adminRouteKey = resolveNexBotAdminRouteKey(env);

  if (
    row.target_type === "bill_batch" ||
    row.event_type === "bill_batch.issued" ||
    row.event_type === "bill_batch.manual_sync"
  ) {
    if (!rules.carBillEnabled && row.event_type !== "bill_batch.manual_sync") {
      return { status: "skipped", detail: "合租账单群通知已关闭。" };
    }
    const batchId = row.target_id;
    if (syncedBatchesThisRun.has(batchId)) {
      return { status: "skipped", detail: "本轮已同步过同一批次最新状态。" };
    }
    const res = await syncBillBatchViaNexBot({
      db,
      adapter,
      batchId,
      idempotencySuffix: row.id,
    });
    if (res.status === "sent" || res.status === "skipped") {
      syncedBatchesThisRun.add(batchId);
    }
    return res;
  }

  if (row.event_type === "claim.rejected") {
    const billRow = await db
      .prepare(`SELECT batch_id FROM bills WHERE id = ? LIMIT 1`)
      .bind(row.target_id)
      .first<{ batch_id: string | null }>();
    if (!billRow?.batch_id) return { status: "skipped", detail: "驳回账单无关联群批次。" };
    if (syncedBatchesThisRun.has(billRow.batch_id)) {
      return { status: "skipped", detail: "本轮已同步过同一批次。" };
    }
    const res = await syncBillBatchViaNexBot({
      db,
      adapter,
      batchId: billRow.batch_id,
      idempotencySuffix: row.id,
    });
    if (res.status === "sent" || res.status === "skipped") {
      syncedBatchesThisRun.add(billRow.batch_id);
    }
    return res;
  }

  if (row.event_type === "claim.pending_review" || row.event_type === "bill.claim_submitted") {
    const claimId = typeof payload.claimId === "string" ? payload.claimId : row.target_id;
    const claim = await db
      .prepare(
        `SELECT pc.id, pc.member_id, pc.actor_tg_user_id, pc.claimed_amount_minor,
                pc.currency_code, pc.status, b.title_snapshot, b.subject_name_snapshot,
                b.batch_id, COALESCE(rc.minor_units, 2) AS minor_units,
                ti.tg_display_name AS actor_display_name, ti.tg_username AS actor_username,
                ti.member_id AS actor_bound_member_id
         FROM payment_claims pc
         INNER JOIN bills b ON b.id = pc.bill_id
         LEFT JOIN reference_currencies rc ON rc.code = pc.currency_code
         LEFT JOIN tg_identities ti ON ti.tg_user_id = pc.actor_tg_user_id
         WHERE pc.id = ? LIMIT 1`,
      )
      .bind(claimId)
      .first<{
        id: string;
        member_id: string | null;
        actor_tg_user_id: string | null;
        claimed_amount_minor: number;
        currency_code: string;
        status: string;
        title_snapshot: string;
        subject_name_snapshot: string;
        batch_id: string | null;
        minor_units: number;
        actor_display_name: string | null;
        actor_username: string | null;
        actor_bound_member_id: string | null;
      }>();

    if (!claim) return { status: "skipped", detail: "申报记录不存在。" };
    if (claim.batch_id && !syncedBatchesThisRun.has(claim.batch_id)) {
      const syncRes = await syncBillBatchViaNexBot({
        db,
        adapter,
        batchId: claim.batch_id,
        idempotencySuffix: `${row.id}:batch`,
      });
      if (syncRes.status === "sent" || syncRes.status === "skipped") {
        syncedBatchesThisRun.add(claim.batch_id);
      }
    }
    if (claim.status !== "pending") {
      return { status: "skipped", detail: "该申报已不在待审核状态。" };
    }

    const isFirstTimeBind = Boolean(
      claim.member_id && claim.actor_tg_user_id && !claim.actor_bound_member_id,
    );
    const text = [
      isFirstTimeBind
        ? "🔔 <b>付款待审核通知（首次认领并绑定身份）</b>"
        : "🔔 <b>付款待审核通知</b>",
      `成员：<b>${escapeTgHtml(claim.subject_name_snapshot)}</b>`,
      `账单：${escapeTgHtml(claim.title_snapshot)}`,
      `申报金额：<b>${escapeTgHtml(formatMinorAmount(claim.claimed_amount_minor, claim.currency_code, claim.minor_units))}</b>`,
    ].join("\n");

    const dmRes = await adapter.dispatchMessage({
      idempotencyKey: `nexsub:claim_dm:${claim.id}:${row.id}`,
      routeKey: adminRouteKey,
      mode: "create",
      text,
      buttons: [
        [
          {
            text: isFirstTimeBind ? "✅ 绑定身份并确认收款" : "✅ 确认收款",
            action: "claim_accept",
            payload: { claimId: claim.id },
            singleUse: true,
          },
          {
            text: "❌ 驳回申报",
            action: "claim_reject",
            payload: { claimId: claim.id },
            singleUse: true,
          },
        ],
      ],
    });
    return { status: dmRes.status, detail: dmRes.detail };
  }

  if (row.event_type === "car_batch.reminder") {
    if (!rules.overdueReminderEnabled) {
      return { status: "skipped", detail: "催款提醒开关已关闭。" };
    }
    const batchRow = await db
      .prepare(`SELECT car_id FROM bill_batches WHERE id = ? LIMIT 1`)
      .bind(row.target_id)
      .first<{ car_id: string }>();
    if (!batchRow) return { status: "skipped", detail: "批次不存在。" };

    const unpaid = await db
      .prepare(
        `SELECT b.subject_name_snapshot AS member_name, b.remaining_minor, b.currency_code,
                COALESCE(rc.minor_units, 2) AS minor_units
         FROM bills b
         LEFT JOIN reference_currencies rc ON rc.code = b.currency_code
         WHERE b.batch_id = ?
           AND b.status = 'pending'
           AND b.remaining_minor > 0
           AND NOT EXISTS (SELECT 1 FROM payment_claims pc WHERE pc.bill_id = b.id AND pc.status = 'pending')`,
      )
      .bind(row.target_id)
      .all<{
        member_name: string;
        remaining_minor: number;
        currency_code: string;
        minor_units: number;
      }>();

    if (unpaid.results.length === 0) {
      return { status: "skipped", detail: "无待催款成员。" };
    }

    const reasonLabel =
      typeof payload.reasonLabel === "string" ? payload.reasonLabel : "付款提醒";
    const text = [
      `⏰ <b>${escapeTgHtml(reasonLabel)}</b>`,
      ...unpaid.results.map(
        (u) =>
          `• <b>${escapeTgHtml(u.member_name)}</b>：待付 ${escapeTgHtml(formatMinorAmount(u.remaining_minor, u.currency_code, u.minor_units))}`,
      ),
      "请直接点击原账单消息下方按钮完成确认。",
    ].join("\n");

    const remRes = await adapter.dispatchMessage({
      idempotencyKey: `nexsub:reminder:${row.id}`,
      routeKey: resolveNexBotCarRouteKey(batchRow.car_id),
      mode: "create",
      text,
      options: { replyToLogicalMessageKey: `nexsub:batch:${row.target_id}` },
    });
    return { status: remRes.status, detail: remRes.detail };
  }

  if (
    row.event_type === "admin.reminder" ||
    row.event_type === "admin.digest" ||
    row.event_type === "admin.alert"
  ) {
    const text = typeof payload.text === "string" ? payload.text : "";
    if (!text) return { status: "skipped", detail: "空消息已跳过。" };
    const dmRes = await adapter.dispatchMessage({
      idempotencyKey: `nexsub:admin:${row.id}`,
      routeKey: adminRouteKey,
      mode: "create",
      text,
    });
    return { status: dmRes.status, detail: dmRes.detail };
  }

  return { status: "skipped", detail: `忽略未处理 Outbox 事件类型: ${row.event_type}` };
}

interface NexBotInboundPayload {
  protocolVersion?: string;
  eventId?: string;
  eventType?: string;
  route?: {
    routeKey?: string | null;
    chatType?: string | null;
    chatId?: string | null;
    topicId?: string | null;
  };
  actor?: {
    tgUserId: string;
    tgUsername?: string | null;
    tgDisplayName?: string;
    isAdmin?: boolean;
  } | null;
  message?: {
    messageId?: string;
    text?: string;
    command?: string | null;
  } | null;
  callback?: {
    callbackQueryId?: string;
    token?: string;
    action?: string;
    payload?: Record<string, unknown>;
  } | null;
}

export type NexBotInboundHandleResult =
  | {
      httpStatus: 200;
      ok: true;
      body: {
        ok: true;
        callbackAnswer?: { text: string; showAlert?: boolean };
        reply?: { mode?: "reply_or_edit" | "reply" | "edit"; text: string; parseMode?: "HTML" };
        consumeToken?: boolean;
      };
    }
  | {
      httpStatus: 400 | 401 | 503;
      ok: false;
      code: ApiErrorCode;
      message: string;
    };

/**
 * Inbound event handler for `POST /api/v1/nexbot/inbound` (HMAC-SHA256 verified).
 * Preserves NexSub's `command_receipts` idempotency so duplicate gateway deliveries never double-settle!
 */
export async function handleNexBotInboundRequest(params: {
  request: Request;
  env: WorkerBindings;
}): Promise<NexBotInboundHandleResult> {
  const { request, env } = params;
  if (!env.DB) {
    return { httpStatus: 503, ok: false, code: "MAINTENANCE_MODE", message: "数据库未绑定。" };
  }

  const secret = env.NEXBOT_CALLBACK_SECRET?.trim() ?? "";
  if (secret.length < 16) {
    return {
      httpStatus: 503,
      ok: false,
      code: "TELEGRAM_NOT_CONFIGURED",
      message: "未配置 NEXBOT_CALLBACK_SECRET。",
    };
  }

  const rawBody = await request.text();
  const sigCheck = await verifyNexBotInboundSignature({
    secret,
    timestampHeader: request.headers.get("X-NexBot-Timestamp"),
    signatureHeader: request.headers.get("X-NexBot-Signature"),
    rawBody,
  });
  if (!sigCheck.ok) {
    return { httpStatus: 401, ok: false, code: "UNAUTHORIZED", message: sigCheck.reason };
  }

  const runtime = resolveRuntimeConfig(env);
  const gate = await checkDatabaseWriteGate(env.DB, runtime.expectedSchemaVersion);
  if (!gate.compatibility.writable || !gate.installation) {
    return { httpStatus: 503, ok: false, code: "MAINTENANCE_MODE", message: "系统处于维护模式。" };
  }

  let payload: NexBotInboundPayload;
  try {
    payload = JSON.parse(rawBody) as NexBotInboundPayload;
  } catch {
    return { httpStatus: 400, ok: false, code: "BAD_INPUT", message: "无效 JSON。" };
  }

  const db = fenceBusinessWrites(env.DB, gate.installation.runtimeEpoch);
  const eventId = payload.eventId?.trim() || crypto.randomUUID();
  const actor = payload.actor ?? null;
  const chatId = payload.route?.chatId ?? null;
  const topicId = payload.route?.topicId ?? null;

  // 1. Member discovery events
  if (
    (payload.eventType === "chat_member" || payload.eventType === "my_chat_member") &&
    chatId
  ) {
    const chatType =
      payload.route?.chatType === "supergroup" ? "supergroup" : "group";
    await upsertTelegramTarget({ db, chatId, topicId, chatType, title: "" });
    if (payload.eventType === "chat_member" && actor) {
      await recordTelegramMemberDiscovery({
        db,
        tgUserId: actor.tgUserId,
        tgUsername: actor.tgUsername ?? null,
        tgDisplayName: actor.tgDisplayName ?? "",
        chatId,
        topicId,
        source: "discovery",
      });
    }
    return { httpStatus: 200, ok: true, body: { ok: true } };
  }

  // 2. Commands (/register, /start)
  if (payload.eventType === "command" && actor && chatId) {
    const cmd = payload.message?.command?.toLowerCase() ?? "";
    if (cmd === "register" || cmd === "start") {
      await recordTelegramMemberDiscovery({
        db,
        tgUserId: actor.tgUserId,
        tgUsername: actor.tgUsername ?? null,
        tgDisplayName: actor.tgDisplayName ?? "",
        chatId,
        topicId,
        source: "registration",
      });
      return {
        httpStatus: 200,
        ok: true,
        body: {
          ok: true,
          reply: {
            mode: "reply",
            text: "👋 已登记您的 Telegram 身份。",
            parseMode: "HTML",
          },
        },
      };
    }
    return { httpStatus: 200, ok: true, body: { ok: true } };
  }

  // 3. Callback queries
  if (payload.eventType === "callback_query" && payload.callback && actor) {
    const action = payload.callback.action ?? "";
    const cbPayload = payload.callback.payload ?? {};
    const cbToken = payload.callback.token ?? eventId;

    if (action === "register_member" && chatId) {
      await recordTelegramMemberDiscovery({
        db,
        tgUserId: actor.tgUserId,
        tgUsername: actor.tgUsername ?? null,
        tgDisplayName: actor.tgDisplayName ?? "",
        chatId,
        topicId,
        source: "registration",
      });
      return {
        httpStatus: 200,
        ok: true,
        body: { ok: true, callbackAnswer: { text: "✅ 登记成功" } },
      };
    }

    if (action === "pay_bill") {
      const billId = String(cbPayload.billId ?? "");
      const batchId = String(cbPayload.batchId ?? "");
      const memberId = cbPayload.memberId ? String(cbPayload.memberId) : null;
      const expectedVersion = Number(cbPayload.expectedVersion ?? 1);

      const [identity, memberBoundRow] = await Promise.all([
        db
          .prepare(`SELECT member_id FROM tg_identities WHERE tg_user_id = ? LIMIT 1`)
          .bind(actor.tgUserId)
          .first<{ member_id: string | null }>(),
        memberId
          ? db
              .prepare(`SELECT tg_user_id FROM tg_identities WHERE member_id = ? LIMIT 1`)
              .bind(memberId)
              .first<{ tg_user_id: string }>()
          : Promise.resolve(null),
      ]);

      const isMatchedBoundActor = Boolean(
        identity?.member_id && memberId && identity.member_id === memberId,
      );
      const isFirstTimeUnboundClaim = Boolean(
        !identity?.member_id && memberId && !memberBoundRow,
      );

      if (!isMatchedBoundActor && !isFirstTimeUnboundClaim) {
        return {
          httpStatus: 200,
          ok: true,
          body: {
            ok: true,
            callbackAnswer: {
              text: "仅账单对应成员本人可点击此付款按钮（未绑定或他人按钮不可代点）。",
              showAlert: true,
            },
          },
        };
      }

      if (isFirstTimeUnboundClaim && chatId) {
        await recordTelegramMemberDiscovery({
          db,
          tgUserId: actor.tgUserId,
          tgUsername: actor.tgUsername ?? null,
          tgDisplayName: actor.tgDisplayName ?? "",
          chatId,
          topicId,
          source: "interaction",
        });
      }

      const claimRes = await submitPaymentClaim({
        db,
        billId,
        memberId,
        actorTgUserId: actor.tgUserId,
        source: "member_self_report",
        forceReviewMode: isFirstTimeUnboundClaim,
        expectedBillVersion: expectedVersion,
        expectedBatchId: batchId || undefined,
        commandKey: `nexbot_pay:${cbToken}`,
        requestId: `nb_${eventId}`,
      });

      if (!claimRes.ok) {
        return {
          httpStatus: 200,
          ok: true,
          body: {
            ok: true,
            callbackAnswer: { text: claimRes.message, showAlert: true },
          },
        };
      }

      const toast = claimRes.replayed
        ? "已收到您的确认记录，无需重复点击。"
        : isFirstTimeUnboundClaim
          ? "✅ 已收到付款确认，等待管理员核实关联。"
          : claimRes.mode === "trust"
            ? "✅ 已确认付款"
            : "⏳ 已提交付款申报，等待管理员审核确认。";

      return {
        httpStatus: 200,
        ok: true,
        body: {
          ok: true,
          callbackAnswer: { text: toast, showAlert: false },
          consumeToken: true,
        },
      };
    }

    if (action === "claim_accept" || action === "claim_reject") {
      const tgConfig = await readTelegramConfig(db, env);
      const isAuthorizedAdmin =
        Boolean(actor.isAdmin) ||
        (tgConfig.adminBound && tgConfig.adminTgUserId === actor.tgUserId);

      if (!isAuthorizedAdmin) {
        return {
          httpStatus: 200,
          ok: true,
          body: {
            ok: true,
            callbackAnswer: { text: "仅管理员可审核付款申报。", showAlert: true },
          },
        };
      }

      const claimId = String(cbPayload.claimId ?? "");
      const decision = action === "claim_accept" ? "accept" : "reject";
      const reviewRes = await reviewPaymentClaim({
        db,
        claimId,
        decision,
        reviewNote: "NexBot 网关管理员私聊审核",
        commandKey: `nexbot_rev:${cbToken}`,
        requestId: `nb_${eventId}`,
      });

      if (!reviewRes.ok) {
        return {
          httpStatus: 200,
          ok: true,
          body: {
            ok: true,
            callbackAnswer: { text: reviewRes.message, showAlert: true },
          },
        };
      }

      const doneText =
        decision === "accept"
          ? "✅ <b>已确认收款</b>，群账单将同步更新。"
          : "❌ <b>已驳回申报</b>，账单保持待付。";

      return {
        httpStatus: 200,
        ok: true,
        body: {
          ok: true,
          callbackAnswer: { text: decision === "accept" ? "✅ 已确认收款" : "❌ 已驳回申报" },
          reply: { mode: "edit", text: doneText, parseMode: "HTML" },
          consumeToken: true,
        },
      };
    }
  }

  return { httpStatus: 200, ok: true, body: { ok: true } };
}
