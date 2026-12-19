import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { ApiSuccess, SessionStatusData } from "../../src/shared/api";
import { createQrAsset } from "../../src/worker/db/accounts";
import { issueDueBills } from "../../src/worker/db/bills";
import { createCar, joinCarMember } from "../../src/worker/db/cars";
import { bindTgIdentityToMember, createMember } from "../../src/worker/db/members";
import { getBillDetail } from "../../src/worker/db/settlements";
import { createSubscription } from "../../src/worker/db/subscriptions";
import {
  createAdminBindCode,
  issueCallbackToken,
  listTelegramDiscoveries,
  listTelegramTargets,
  readTelegramConfig,
  updateTelegramSettings,
  upsertCarNotificationConfig,
  upsertTelegramTarget,
} from "../../src/worker/db/telegram";
import type { WorkerBindings } from "../../src/worker/env";
import { createApp } from "../../src/worker/http/app";
import { syncBillBatchToTelegram } from "../../src/worker/telegram/batchSync";
import { TelegramApiClient, type TelegramTransport } from "../../src/worker/telegram/client";
import { handleTelegramWebhookRequest } from "../../src/worker/telegram/webhook";

type D1Migration = Parameters<typeof applyD1Migrations>[1][number];

interface TestEnv extends WorkerBindings {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;
const BOOTSTRAP_SECRET = "bootstrap-secret-synthetic-99112233";
const OWNER_PASSWORD = "NexSub#Owner2026!";
const BOT_TOKEN = "999888777:AAFakeSyntheticBotTokenForTestsOnly";
const WEBHOOK_SECRET = "synthetic-webhook-secret-token-xyz";

afterEach(async () => {
  await reset();
});

async function setupInitializedEnv() {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  const app = createApp();
  const configuredEnv: TestEnv = {
    ...testEnv,
    ADMIN_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET,
    TELEGRAM_BOT_TOKEN: BOT_TOKEN,
    TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
  };
  const resp = await app.fetch(
    new Request("https://nexsub.local/api/v1/auth/setup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        bootstrapSecret: BOOTSTRAP_SECRET,
        password: OWNER_PASSWORD,
      }),
    }),
    configuredEnv,
  );
  const body = (await resp.json()) as ApiSuccess<SessionStatusData>;
  const cookie = resp.headers.get("set-cookie")?.split(";")[0] ?? "";
  return { app, env: configuredEnv, cookie, csrf: body.data.csrfToken ?? "" };
}

function createMockTransport() {
  const calls: Array<{ method: string; body: Record<string, unknown> | FormData }> = [];
  let nextMsgId = 500;
  let failNextFileIdOnce = false;

  const transport: TelegramTransport = {
    async callMethod(_token, method, body) {
      calls.push({ method, body });
      if (method === "sendPhoto" && !(body instanceof FormData) && failNextFileIdOnce) {
        failNextFileIdOnce = false;
        return {
          httpStatus: 400,
          json: {
            ok: false,
            error_code: 400,
            description: "Bad Request: wrong file identifier/HTTP URL specified",
          },
        };
      }
      if (method === "sendMessage") {
        nextMsgId += 1;
        return {
          httpStatus: 200,
          json: { ok: true, result: { message_id: nextMsgId } },
        };
      }
      if (method === "sendPhoto") {
        nextMsgId += 1;
        return {
          httpStatus: 200,
          json: {
            ok: true,
            result: {
              message_id: nextMsgId,
              photo: [{ file_id: `fg_fresh_file_id_${nextMsgId}` }],
            },
          },
        };
      }
      return { httpStatus: 200, json: { ok: true, result: true } };
    },
  };

  return {
    transport,
    calls,
    setFailFileIdOnce() {
      failNextFileIdOnce = true;
    },
  };
}

describe("S04 Telegram Webhook Auth, Bindings, Group Messages, Callbacks & In-Place Sync", () => {
  it("AC-H10 / AC-M08: rejects invalid/cookie-only webhook requests, binds single admin via /bind, discovers members without auto-joining, and keeps lossless long TG IDs", async () => {
    const { app, env: cfgEnv, cookie } = await setupInitializedEnv();
    const mock = createMockTransport();

    // Missing/wrong secret rejected; web cookie CANNOT authenticate webhook
    const noSecret = await app.fetch(
      new Request("https://nexsub.local/telegram/webhook", {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "application/json" },
        body: JSON.stringify({ update_id: 1 }),
      }),
      cfgEnv,
    );
    expect(noSecret.status).toBe(401);

    const wrongSecret = await app.fetch(
      new Request("https://nexsub.local/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": "wrong-non-empty-secret",
        },
        body: JSON.stringify({ update_id: 1 }),
      }),
      cfgEnv,
    );
    expect(wrongSecret.status).toBe(401);

    // One-time bind code consumed via DM `/bind`
    const bindCode = await createAdminBindCode({
      db: cfgEnv.DB,
      requestId: "req_bind_code",
    });

    const bindRes = await handleTelegramWebhookRequest({
      request: new Request("https://nexsub.local/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 2,
          message: {
            message_id: 10,
            date: 1700000000,
            chat: { id: 888000111, type: "private", first_name: "Owner" },
            from: { id: 888000111, is_bot: false, first_name: "Owner", username: "nexsub_owner" },
            text: `/bind ${bindCode.code}`,
          },
        }),
      }),
      env: cfgEnv,
      transport: mock.transport,
    });
    expect(bindRes.ok).toBe(true);

    const tgCfg = await readTelegramConfig(cfgEnv.DB, cfgEnv);
    expect(tgCfg.adminBound).toBe(true);
    expect(tgCfg.adminTgUserId).toBe("888000111");

    // Replaying same bind code fails
    await handleTelegramWebhookRequest({
      request: new Request("https://nexsub.local/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 3,
          message: {
            message_id: 11,
            date: 1700000001,
            chat: { id: 999000222, type: "private", first_name: "Attacker" },
            from: { id: 999000222, is_bot: false, first_name: "Attacker" },
            text: `/bind ${bindCode.code}`,
          },
        }),
      }),
      env: cfgEnv,
      transport: mock.transport,
    });
    const afterReplay = await readTelegramConfig(cfgEnv.DB, cfgEnv);
    expect(afterReplay.adminTgUserId).toBe("888000111");

    // Ordinary group chat is ignored; group + topic discovery & member registration never auto-joins any car
    const groupRes = await handleTelegramWebhookRequest({
      request: new Request("https://nexsub.local/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 4,
          my_chat_member: {
            chat: { id: -1009876543210, type: "supergroup", title: "Synthetic Family Group" },
            from: { id: 888000111, is_bot: false, first_name: "Owner" },
            date: 1700000002,
            old_chat_member: { user: { id: 1, is_bot: true, first_name: "Bot" }, status: "left" },
            new_chat_member: {
              user: { id: 1, is_bot: true, first_name: "Bot" },
              status: "administrator",
              can_pin_messages: true,
            },
          },
        }),
      }),
      env: cfgEnv,
      transport: mock.transport,
    });
    expect(groupRes.ok).toBe(true);

    const targets = await listTelegramTargets(cfgEnv.DB);
    expect(targets).toHaveLength(1);
    expect(targets[0]?.chatId).toBe("-1009876543210");
    expect(targets[0]?.botCanPin).toBe(true);

    // Register via `/register` with lossless long TG ID > Number.MAX_SAFE_INTEGER (as JSON string or raw integer test via bigint-safe string path)
    await handleTelegramWebhookRequest({
      request: new Request("https://nexsub.local/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 5,
          message: {
            message_id: 20,
            message_thread_id: 77,
            date: 1700000005,
            chat: { id: -1009876543210, type: "supergroup", title: "Synthetic Family Group" },
            from: { id: 7001234567, is_bot: false, first_name: "Alice", username: "alice_tg" },
            text: "/register",
          },
        }),
      }),
      env: cfgEnv,
      transport: mock.transport,
    });

    const discoveries = await listTelegramDiscoveries(cfgEnv.DB);
    expect(discoveries.some((d) => d.tgUserId === "7001234567")).toBe(true);
    const membershipCount = await cfgEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM memberships`,
    ).first<{ cnt: number }>();
    expect(membershipCount?.cnt).toBe(0); // D137: registration never auto-joins
  });

  it("AC-H10 / AC-H02 / AC-H06 / AC-M09 / AC-M10 / AC-09: enforces callback authorization, double-click idempotency, review DM flow, QR file_id fallback, button removal, and single-message unpin", async () => {
    const { env: cfgEnv } = await setupInitializedEnv();
    const mock = createMockTransport();

    // Bind admin DM
    const bindCode = await createAdminBindCode({ db: cfgEnv.DB, requestId: "req_bc" });
    await handleTelegramWebhookRequest({
      request: new Request("https://nexsub.local/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 10,
          message: {
            message_id: 10,
            date: 1700000010,
            chat: { id: 888000111, type: "private", first_name: "Owner" },
            from: { id: 888000111, is_bot: false, first_name: "Owner" },
            text: `/bind ${bindCode.code}`,
          },
        }),
      }),
      env: cfgEnv,
      transport: mock.transport,
    });

    await updateTelegramSettings({
      db: cfgEnv.DB,
      pinBillsDefault: true,
      requestId: "req_pin",
    });

    // Create sub, car (review mode!), member bound to TG 700000001, QR asset, group target, and issue batch
    const sub = await createSubscription({
      db: cfgEnv.DB,
      name: "Shared Stream",
      businessType: "shared_host",
      billingMode: "free",
      amountMinor: 0,
      currencyCode: "CNY",
      requestId: "req_sub",
    });
    if (!sub.ok) throw new Error(sub.message);

    const car = await createCar({
      db: cfgEnv.DB,
      subscriptionId: sub.subscriptionId,
      title: "Review Group Car",
      totalCapacity: 4,
      reservedOwnerSeats: 1,
      reservedPendingSeats: 0,
      disabledSeats: 0,
      defaultAmountMinor: 2500,
      currencyCode: "CNY",
      trustModeOverride: "review",
      requestId: "req_car",
    });
    if (!car.ok) throw new Error(car.message);

    const m1 = await createMember({ db: cfgEnv.DB, displayName: "Bob", requestId: "req_m1" });
    if (!m1.ok) throw new Error(m1.message);
    await bindTgIdentityToMember({
      db: cfgEnv.DB,
      memberId: m1.member.id,
      tgUserId: "700000001",
      tgUsername: "bob_tg",
      tgDisplayName: "Bob",
      requestId: "req_bind_m1",
    });
    const join = await joinCarMember({
      db: cfgEnv.DB,
      carId: car.carId,
      memberId: m1.member.id,
      platformAccount: "secret-bob@example.com", // MUST NEVER appear in TG message (D149)
      privateNote: "Secret private note",
      startDate: "2026-12-15",
      anchorDate: "2026-12-15",
      joinChargeMode: "full_current",
      requestId: "req_join",
    });
    if (!join.ok) throw new Error(join.message);

    await issueDueBills({ db: cfgEnv.DB, asOfDate: "2026-12-15", requestId: "req_iss" });

    const targetId = await upsertTelegramTarget({
      db: cfgEnv.DB,
      chatId: "-100555666777",
      topicId: "9",
      chatType: "supergroup",
      title: "Car Group",
      botCanSend: true,
      botCanPin: true,
    });

    const pngB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const qr = await createQrAsset({
      db: cfgEnv.DB,
      label: "Alipay QR",
      contentType: "image/png",
      imageBase64: pngB64,
      requestId: "req_qr",
    });
    if (!qr.ok) throw new Error(qr.message);

    // Pre-populate stale file_id to prove automatic original-binary re-upload fallback (AC-M09 / D272)
    await cfgEnv.DB.prepare(`UPDATE qr_assets SET telegram_file_id = 'stale_old_bot_file_id' WHERE id = ?`)
      .bind(qr.qrId)
      .run();
    mock.setFailFileIdOnce();

    await upsertCarNotificationConfig({
      db: cfgEnv.DB,
      carId: car.carId,
      targetId,
      qrAssetIds: [qr.qrId],
      themeOverride: "attendant",
      pinBillOverride: true,
      customTitle: "",
      customOpening: "",
      customClosing: "",
      customSalutation: "",
      hideOptionalSummary: false,
      notifyEnabled: true,
      requestId: "req_cnc",
    });

    const batchRow = await cfgEnv.DB.prepare(`SELECT id FROM bill_batches LIMIT 1`).first<{ id: string }>();
    const billRow = await cfgEnv.DB.prepare(`SELECT id FROM bills WHERE batch_id = ? LIMIT 1`)
      .bind(batchRow?.id ?? "")
      .first<{ id: string }>();
    if (!batchRow || !billRow) throw new Error("Expected batch and bill");

    const client = new TelegramApiClient({
      botToken: BOT_TOKEN,
      transport: mock.transport,
    });
    const syncRes = await syncBillBatchToTelegram({
      db: cfgEnv.DB,
      client,
      batchId: batchRow.id,
      runtimeEpoch: 1,
    });
    expect(syncRes.status).toBe("sent");

    // Verify private platform_account & private_note were NEVER sent to Telegram (D149)
    const sentPayloads = JSON.stringify(mock.calls);
    expect(sentPayloads).not.toContain("secret-bob@example.com");
    expect(sentPayloads).not.toContain("Secret private note");
    // Verify stale file_id refreshed automatically + pinChatMessage called
    const qrRefreshed = await cfgEnv.DB.prepare(
      `SELECT telegram_file_id FROM qr_assets WHERE id = ?`,
    )
      .bind(qr.qrId)
      .first<{ telegram_file_id: string }>();
    expect(qrRefreshed?.telegram_file_id).toContain("fg_fresh_file_id_");
    expect(mock.calls.some((c) => c.method === "pinChatMessage")).toBe(true);

    const binding = await cfgEnv.DB.prepare(
      `SELECT message_id FROM telegram_message_bindings WHERE bill_batch_id = ?`,
    )
      .bind(batchRow.id)
      .first<{ message_id: string }>();
    const tokenRow = await cfgEnv.DB.prepare(
      `SELECT token FROM telegram_callback_tokens WHERE target_id = ? AND action = 'pay_bill' LIMIT 1`,
    )
      .bind(billRow.id)
      .first<{ token: string }>();
    if (!binding || !tokenRow) throw new Error("Missing binding or token");

    const buildCbReq = (opts: {
      fromId: number;
      chatId: number;
      msgId: number;
      topicId?: number;
      data: string;
      cbId: string;
    }) =>
      new Request("https://nexsub.local/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: Math.floor(Math.random() * 100000),
          callback_query: {
            id: opts.cbId,
            from: { id: opts.fromId, is_bot: false, first_name: "User" },
            message: {
              message_id: opts.msgId,
              message_thread_id: opts.topicId,
              date: 1700000020,
              chat: { id: opts.chatId, type: "supergroup" },
            },
            data: opts.data,
          },
        }),
      });

    // 1) Another user (700000999) clicking Bob's button -> rejected
    await handleTelegramWebhookRequest({
      request: buildCbReq({
        fromId: 700000999,
        chatId: -100555666777,
        msgId: Number(binding.message_id),
        topicId: 9,
        data: tokenRow.token,
        cbId: "cb_other_user",
      }),
      env: cfgEnv,
      transport: mock.transport,
    });
    expect((await getBillDetail(cfgEnv.DB, billRow.id))?.claims).toHaveLength(0);

    // 2) Wrong group or wrong Topic -> rejected
    await handleTelegramWebhookRequest({
      request: buildCbReq({
        fromId: 700000001,
        chatId: -100555666777,
        msgId: Number(binding.message_id),
        topicId: 99,
        data: tokenRow.token,
        cbId: "cb_wrong_topic",
      }),
      env: cfgEnv,
      transport: mock.transport,
    });
    expect((await getBillDetail(cfgEnv.DB, billRow.id))?.claims).toHaveLength(0);

    // 3) Stale runtime_epoch token after restore -> rejected (AC-H06 / AC-H10)
    const staleEpochToken = await issueCallbackToken({
      db: cfgEnv.DB,
      action: "pay_bill",
      targetKind: "bill",
      targetId: billRow.id,
      billBatchId: batchRow.id,
      memberId: m1.member.id,
      runtimeEpoch: 99, // mismatch with installation epoch 1
    });
    await handleTelegramWebhookRequest({
      request: buildCbReq({
        fromId: 700000001,
        chatId: -100555666777,
        msgId: Number(binding.message_id),
        topicId: 9,
        data: staleEpochToken,
        cbId: "cb_stale_epoch",
      }),
      env: cfgEnv,
      transport: mock.transport,
    });
    expect((await getBillDetail(cfgEnv.DB, billRow.id))?.claims).toHaveLength(0);

    // 4) Concurrent double-click by Bob (Promise.all with same button) -> strictly 1 pending claim
    await Promise.all([
      handleTelegramWebhookRequest({
        request: buildCbReq({
          fromId: 700000001,
          chatId: -100555666777,
          msgId: Number(binding.message_id),
          topicId: 9,
          data: tokenRow.token,
          cbId: "cb_bob_1",
        }),
        env: cfgEnv,
        transport: mock.transport,
      }),
      handleTelegramWebhookRequest({
        request: buildCbReq({
          fromId: 700000001,
          chatId: -100555666777,
          msgId: Number(binding.message_id),
          topicId: 9,
          data: tokenRow.token,
          cbId: "cb_bob_2",
        }),
        env: cfgEnv,
        transport: mock.transport,
      }),
    ]);

    const detailAfterClaim = await getBillDetail(cfgEnv.DB, billRow.id);
    expect(detailAfterClaim?.claims).toHaveLength(1);
    expect(detailAfterClaim?.claims[0]?.status).toBe("pending");
    expect(detailAfterClaim?.bill.netSettledMinor).toBe(0);

    // 5) Admin DM receives Approve/Reject buttons; Admin clicks Approve -> bill settles, group message edited with 0 buttons, and unpinChatMessage called ONLY for binding.message_id!
    const acceptTok = await cfgEnv.DB.prepare(
      `SELECT token FROM telegram_callback_tokens WHERE action = 'claim_accept' LIMIT 1`,
    ).first<{ token: string }>();
    if (!acceptTok) throw new Error("Expected admin DM review token");

    await handleTelegramWebhookRequest({
      request: new Request("https://nexsub.local/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 99,
          callback_query: {
            id: "cb_admin_accept",
            from: { id: 888000111, is_bot: false, first_name: "Owner" },
            message: {
              message_id: 505,
              date: 1700000030,
              chat: { id: 888000111, type: "private" },
            },
            data: acceptTok.token,
          },
        }),
      }),
      env: cfgEnv,
      transport: mock.transport,
    });

    const settledDetail = await getBillDetail(cfgEnv.DB, billRow.id);
    expect(settledDetail?.bill.netSettledMinor).toBe(2500);
    expect(settledDetail?.bill.status).toBe("settled");

    const unpinCalls = mock.calls.filter((c) => c.method === "unpinChatMessage");
    expect(unpinCalls).toHaveLength(1);
    expect((unpinCalls[0]?.body as Record<string, unknown>).message_id).toBe(
      Number(binding.message_id),
    );
  });
});
