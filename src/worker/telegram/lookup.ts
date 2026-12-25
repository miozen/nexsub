import { isValidLosslessTgId } from "../../domain/subscriptions/rules";
import type { TelegramMemberLookupResult } from "../../shared/api";
import { listTelegramTargets, resolveTelegramCredentials } from "../db/telegram";
import type { WorkerBindings } from "../env";
import { TelegramApiClient, type TelegramTransport } from "./client";
import {
  NexBotGatewayAdapter,
  resolveNexBotCarRouteKey,
  resolveNexBotGatewayRuntimeConfig,
  type GatewayFetchFn,
} from "./nexbotGateway";

export interface LookupTelegramMemberParams {
  db: D1Database;
  env: WorkerBindings;
  tgUserId: string;
  chatId?: string | null;
  transport?: TelegramTransport;
  gatewayFetch?: GatewayFetchFn;
}

export type LookupTelegramMemberOutcome =
  | { ok: true; result: TelegramMemberLookupResult }
  | { ok: false; code: "BAD_INPUT"; message: string };

export async function lookupTelegramMember(
  params: LookupTelegramMemberParams,
): Promise<LookupTelegramMemberOutcome> {
  const tgUserId = params.tgUserId.trim();
  if (!isValidLosslessTgId(tgUserId)) {
    return {
      ok: false,
      code: "BAD_INPUT",
      message: "TG User ID 必须为无损十进制整数字符串。",
    };
  }

  // 1. 查询本地 tg_identities（含是否已绑定现有成员）
  const localIdentity = await params.db
    .prepare(
      `SELECT t.member_id, t.tg_username, t.tg_display_name, t.updated_at,
              m.display_name AS member_name
       FROM tg_identities t
       LEFT JOIN members m ON m.id = t.member_id
       WHERE t.tg_user_id = ?
       LIMIT 1`,
    )
    .bind(tgUserId)
    .first<{
      member_id: string | null;
      tg_username: string | null;
      tg_display_name: string;
      updated_at: string;
      member_name: string | null;
    }>();

  // 2. 查询本地群发现记录
  const discoveryRow = await params.db
    .prepare(
      `SELECT tg_username, tg_display_name, last_seen_at
       FROM telegram_member_discoveries
       WHERE tg_user_id = ?
       LIMIT 1`,
    )
    .bind(tgUserId)
    .first<{
      tg_username: string | null;
      tg_display_name: string;
      last_seen_at: string;
    }>();

  const boundMember =
    localIdentity?.member_id && localIdentity.member_name
      ? { id: localIdentity.member_id, displayName: localIdentity.member_name }
      : null;

  const localDiscovery = discoveryRow
    ? {
        tgDisplayName: discoveryRow.tg_display_name,
        tgUsername: discoveryRow.tg_username,
        lastSeenAt: discoveryRow.last_seen_at,
      }
    : localIdentity && (localIdentity.tg_display_name || localIdentity.tg_username)
      ? {
          tgDisplayName: localIdentity.tg_display_name,
          tgUsername: localIdentity.tg_username,
          lastSeenAt: localIdentity.updated_at,
        }
      : null;

  // 3. 如处于 NexBot 网关模式则通过 NexBot `/api/gw/v1/targets/lookup-member` 核实；否则直连 Bot API
  const gwCfg = await resolveNexBotGatewayRuntimeConfig(params.db, params.env);
  const useGateway = gwCfg.mode === "nexbot";
  const creds = useGateway ? { botToken: null } : await resolveTelegramCredentials(params.db, params.env);
  const gatewayAdapter = useGateway
    ? new NexBotGatewayAdapter({
        env: params.env,
        resolvedConfig: gwCfg,
        gatewayFetch: params.gatewayFetch,
      })
    : null;
  const botConfigured = useGateway ? Boolean(gatewayAdapter?.isConfigured()) : Boolean(creds.botToken);

  let found = false;
  let inGroup = false;
  let status: string | null = null;
  let matchedChatId: string | null = null;
  let matchedChatTitle: string | null = null;
  let tgDisplayName = "";
  let tgUsername: string | null = null;

  if (gatewayAdapter && gatewayAdapter.isConfigured()) {
    const cars = await params.db
      .prepare(`SELECT id, title FROM cars ORDER BY created_at DESC LIMIT 15`)
      .all<{ id: string; title: string }>();
    for (const car of cars.results) {
      const res = await gatewayAdapter.lookupMember({
        tgUserId,
        routeKey: resolveNexBotCarRouteKey(car.id),
      });
      if (!res.ok) continue;
      const memberStatus = res.status;
      const displayName = [res.user.firstName, res.user.lastName].filter(Boolean).join(" ").trim();
      const username = res.user.username ? res.user.username.replace(/^@/, "") : null;
      const currentlyInGroup = memberStatus !== "left" && memberStatus !== "kicked";
      found = true;
      inGroup = currentlyInGroup;
      status = memberStatus;
      matchedChatId = resolveNexBotCarRouteKey(car.id);
      matchedChatTitle = car.title;
      tgDisplayName = displayName;
      tgUsername = username;
      if (currentlyInGroup) break;
    }
  } else if (creds.botToken) {
    const targets = await listTelegramTargets(params.db);
    // 按 chatId 去重（同一群可能有多个话题，getChatMember 只需按群查一次）
    const uniqueChats = new Map<string, string>();
    const preferredChatId = params.chatId?.trim() || "";
    if (preferredChatId) {
      const matchedTarget = targets.find((t) => t.chatId === preferredChatId);
      uniqueChats.set(preferredChatId, matchedTarget?.title || preferredChatId);
    }
    for (const t of targets) {
      if (!t.isActive) continue;
      if (!uniqueChats.has(t.chatId)) {
        uniqueChats.set(t.chatId, t.title || t.chatId);
      }
    }

    const client = new TelegramApiClient({
      botToken: creds.botToken,
      ...(params.transport ? { transport: params.transport } : {}),
    });

    let fallbackMatch: {
      chatId: string;
      chatTitle: string;
      status: string;
      displayName: string;
      username: string | null;
    } | null = null;

    for (const [chatId, chatTitle] of Array.from(uniqueChats.entries()).slice(0, 15)) {
      const res = await client.getChatMember(chatId, tgUserId);
      if (!res.ok || !res.result?.user) {
        continue;
      }
      const user = res.result.user;
      const memberStatus = res.result.status;
      const displayName = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();
      const username = user.username ? user.username.replace(/^@/, "") : null;
      const currentlyInGroup = memberStatus !== "left" && memberStatus !== "kicked";

      if (currentlyInGroup) {
        found = true;
        inGroup = true;
        status = memberStatus;
        matchedChatId = chatId;
        matchedChatTitle = chatTitle;
        tgDisplayName = displayName;
        tgUsername = username;
        break;
      }

      if (!fallbackMatch) {
        fallbackMatch = {
          chatId,
          chatTitle,
          status: memberStatus,
          displayName,
          username,
        };
      }
    }

    if (!found && fallbackMatch) {
      found = true;
      inGroup = false;
      status = fallbackMatch.status;
      matchedChatId = fallbackMatch.chatId;
      matchedChatTitle = fallbackMatch.chatTitle;
      tgDisplayName = fallbackMatch.displayName;
      tgUsername = fallbackMatch.username;
    }
  }

  // 若 Telegram 未查到但本地有历史记录，回填本地记录
  if (!found && localDiscovery) {
    tgDisplayName = localDiscovery.tgDisplayName;
    tgUsername = localDiscovery.tgUsername;
  }

  let message: string;
  if (found && inGroup) {
    message = `已核实：在群「${matchedChatTitle}」内${tgDisplayName ? `，昵称「${tgDisplayName}」` : ""}${tgUsername ? `（@${tgUsername}）` : ""}。`;
  } else if (found && !inGroup) {
    message = `查到历史资料（当前已不在群「${matchedChatTitle}」内）${tgDisplayName ? `，昵称「${tgDisplayName}」` : ""}${tgUsername ? `（@${tgUsername}）` : ""}。`;
  } else if (!botConfigured) {
    message = localDiscovery
      ? `未配置 Telegram Bot，已从本地记录读取昵称「${localDiscovery.tgDisplayName || tgUserId}」。`
      : "未配置 Telegram Bot，无法在线核实，仍可直接保存。";
  } else if (localDiscovery) {
    message = `未在当前合租群中查到该 ID，已从本地记录读取昵称「${localDiscovery.tgDisplayName || tgUserId}」。`;
  } else {
    message = "未在已绑定的合租群中找到该 TG ID，仍可先保存，待其点击群按钮后自动同步昵称。";
  }

  return {
    ok: true,
    result: {
      tgUserId,
      botConfigured,
      found,
      inGroup,
      status,
      tgDisplayName,
      tgUsername,
      matchedChatId,
      matchedChatTitle,
      boundMember,
      localDiscovery,
      message,
    },
  };
}
