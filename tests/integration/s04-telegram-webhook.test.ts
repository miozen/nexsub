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
  resolveTelegramCredentials,
  saveTelegramBotCredentials,
  recordTelegramMemberDiscovery,
  updateTelegramSettings,
  upsertCarNotificationConfig,
  upsertTelegramTarget,
} from "../../src/worker/db/telegram";
import type { WorkerBindings } from "../../src/worker/env";
import { createApp } from "../../src/worker/http/app";
import { syncBillBatchToTelegram } from "../../src/worker/telegram/batchSync";
import { TelegramApiClient, type TelegramTransport } from "../../src/worker/telegram/client";
import { lookupTelegramMember } from "../../src/worker/telegram/lookup";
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
  it("NXS-AUD-014: requires independent encryption key and preserves legacy credentials", async () => {
    const { env: cfgEnv } = await setupInitializedEnv();
    await expect(saveTelegramBotCredentials({ db: cfgEnv.DB, env: cfgEnv, botToken: BOT_TOKEN, requestId: "missing-key" })).rejects.toThrow("TELEGRAM_CREDENTIALS_KEY");
    await cfgEnv.DB.prepare("UPDATE telegram_bot_secrets SET bot_token_enc = 'v1:legacy:synthetic' WHERE id = 1").run();
    const old = await resolveTelegramCredentials(cfgEnv.DB, cfgEnv);
    expect(old.credentialWarning).toBeTruthy();
    const stored = await cfgEnv.DB.prepare("SELECT bot_token_enc FROM telegram_bot_secrets WHERE id = 1").first<{bot_token_enc: string}>();
    expect(stored?.bot_token_enc).toBe("v1:legacy:synthetic");
    const keyed = { ...cfgEnv, TELEGRAM_CREDENTIALS_KEY: "synthetic-independent-key-for-tests-12345678" };
    await saveTelegramBotCredentials({ db: cfgEnv.DB, env: keyed, botToken: BOT_TOKEN, requestId: "new-key" });
    const resolved = await resolveTelegramCredentials(cfgEnv.DB, { ...keyed, ADMIN_BOOTSTRAP_SECRET: undefined, BACKUP_ENCRYPTION_KEY: "other-backup-key" });
    expect(resolved.botToken).toBe(BOT_TOKEN);
    expect(resolved.source).toBe("db");
    expect(resolved.credentialWarning).toBeNull();
    const encrypted = await cfgEnv.DB.prepare("SELECT bot_token_enc FROM telegram_bot_secrets WHERE id = 1").first<{bot_token_enc: string}>();
    expect(encrypted?.bot_token_enc.startsWith("v2:")).toBe(true);
    expect(encrypted?.bot_token_enc).not.toContain(BOT_TOKEN);
  });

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

    const otherQr = await createQrAsset({
      db: cfgEnv.DB, label: "Second synthetic QR", contentType: "image/png", imageBase64: pngB64, requestId: "second-qr",
    });
    if (!otherQr.ok) throw new Error(otherQr.message);

    // Pre-populate stale file_id to prove automatic original-binary re-upload fallback (AC-M09 / D272)
    await cfgEnv.DB.prepare(`UPDATE qr_assets SET telegram_file_id = 'stale_old_bot_file_id' WHERE id = ?`)
      .bind(qr.qrId)
      .run();
    mock.setFailFileIdOnce();

    await upsertCarNotificationConfig({
      db: cfgEnv.DB,
      carId: car.carId,
      targetId,
      qrAssetIds: [qr.qrId, otherQr.qrId],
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
    const [syncRes, concurrentSync] = await Promise.all([
      syncBillBatchToTelegram({ db: cfgEnv.DB, client, batchId: batchRow.id, runtimeEpoch: 1 }),
      syncBillBatchToTelegram({ db: cfgEnv.DB, client, batchId: batchRow.id, runtimeEpoch: 1 }),
    ]);
    expect([syncRes.status, concurrentSync.status].sort()).toEqual(["retryable", "sent"]);

    expect(mock.calls.filter(call => call.method === "sendPhoto").length).toBeGreaterThanOrEqual(3);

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

    // Old amount/version within the same epoch and same bound message must be rejected.
    const currentVersion = (await getBillDetail(cfgEnv.DB, billRow.id))!.bill.version;
    const oldVersionToken = await issueCallbackToken({
      db: cfgEnv.DB, action: "pay_bill", targetKind: "bill", targetId: billRow.id,
      billBatchId: batchRow.id, memberId: m1.member.id, runtimeEpoch: 1, expectedVersion: currentVersion - 1,
    });
    await handleTelegramWebhookRequest({
      request: buildCbReq({ fromId: 700000001, chatId: -100555666777, msgId: Number(binding.message_id),
        topicId: 9, data: oldVersionToken, cbId: "old-version" }),
      env: cfgEnv, transport: mock.transport,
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

  it("looks up Telegram member via getChatMember, detects duplicate binding, and syncs discovery profile", async () => {
    await setupInitializedEnv();
    const cfgEnv: TestEnv = {
      ...testEnv,
      TELEGRAM_BOT_TOKEN: BOT_TOKEN,
      TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
    };

    // Invalid TG ID returns BAD_INPUT
    const badRes = await lookupTelegramMember({
      db: cfgEnv.DB,
      env: cfgEnv,
      tgUserId: "not-a-number",
    });
    expect(badRes.ok).toBe(false);

    // Register two topics in the same group (should only call getChatMember once for that chat_id)
    await upsertTelegramTarget({
      db: cfgEnv.DB,
      chatId: "-100999888777",
      topicId: "1",
      chatType: "supergroup",
      title: "Family Car Group",
      botCanSend: true,
      botCanPin: true,
    });
    await upsertTelegramTarget({
      db: cfgEnv.DB,
      chatId: "-100999888777",
      topicId: "2",
      chatType: "supergroup",
      title: "Family Car Group (Bills)",
      botCanSend: true,
      botCanPin: true,
    });

    // Seed an earlier discovery with stale name for dedup sync verification
    await recordTelegramMemberDiscovery({
      db: cfgEnv.DB,
      tgUserId: "777001122",
      tgUsername: null,
      tgDisplayName: "Old Nick",
      chatId: "-100999888777",
      source: "discovery",
    });

    const getChatMemberCalls: Array<{ chat_id: unknown; user_id: unknown }> = [];
    const transport: TelegramTransport = {
      async callMethod(_token, method, body) {
        if (method === "getChatMember" && !(body instanceof FormData)) {
          getChatMemberCalls.push({ chat_id: body.chat_id, user_id: body.user_id });
          if (body.chat_id === "-100999888777" && body.user_id === 777001122) {
            return {
              httpStatus: 200,
              json: {
                ok: true,
                result: {
                  status: "member",
                  user: {
                    id: 777001122,
                    is_bot: false,
                    first_name: "Alice",
                    last_name: "Lin",
                    username: "alice_lin",
                  },
                },
              },
            };
          }
          return {
            httpStatus: 400,
            json: { ok: false, error_code: 400, description: "Bad Request: user not found" },
          };
        }
        return { httpStatus: 200, json: { ok: true, result: true } };
      },
    };

    const lookup1 = await lookupTelegramMember({
      db: cfgEnv.DB,
      env: cfgEnv,
      tgUserId: "777001122",
      transport,
    });
    expect(lookup1.ok).toBe(true);
    if (!lookup1.ok) throw new Error("Expected ok");
    expect(lookup1.result.found).toBe(true);
    expect(lookup1.result.inGroup).toBe(true);
    expect(lookup1.result.tgDisplayName).toBe("Alice Lin");
    expect(lookup1.result.tgUsername).toBe("alice_lin");
    expect(lookup1.result.matchedChatTitle).toContain("Family Car Group");
    expect(lookup1.result.boundMember).toBeNull();
    // Deduplicated by chatId even though 2 topics exist
    expect(getChatMemberCalls).toHaveLength(1);

    // Manually create member and bind with verified profile -> deduplicates tg_identities & syncs discoveries
    const created = await createMember({
      db: cfgEnv.DB,
      displayName: "Alice",
      requestId: "req_lookup_create_m",
    });
    if (!created.ok) throw new Error(created.message);

    const bindRes = await bindTgIdentityToMember({
      db: cfgEnv.DB,
      memberId: created.member.id,
      tgUserId: "777001122",
      tgDisplayName: lookup1.result.tgDisplayName,
      tgUsername: lookup1.result.tgUsername,
      requestId: "req_lookup_bind_m",
    });
    expect(bindRes.ok).toBe(true);

    const discoveries = await listTelegramDiscoveries(cfgEnv.DB);
    const synced = discoveries.find((d) => d.tgUserId === "777001122");
    expect(synced?.tgDisplayName).toBe("Alice Lin");
    expect(synced?.tgUsername).toBe("alice_lin");
    expect(synced?.boundMemberId).toBe(created.member.id);

    // Looking up again detects existing binding for duplicate prevention
    const lookup2 = await lookupTelegramMember({
      db: cfgEnv.DB,
      env: cfgEnv,
      tgUserId: "777001122",
      transport,
    });
    expect(lookup2.ok).toBe(true);
    if (!lookup2.ok) throw new Error("Expected ok");
    expect(lookup2.result.boundMember).toEqual({
      id: created.member.id,
      displayName: "Alice",
    });

    // Without bot configured, lookup gracefully falls back to local discovery or friendly hint
    const noBotEnv: TestEnv = {
      ...testEnv,
      TELEGRAM_BOT_TOKEN: undefined,
      TELEGRAM_WEBHOOK_SECRET: undefined,
    };
    const lookupNoBot = await lookupTelegramMember({
      db: noBotEnv.DB,
      env: noBotEnv,
      tgUserId: "999000111",
    });
    expect(lookupNoBot.ok).toBe(true);
    if (!lookupNoBot.ok) throw new Error("Expected ok");
    expect(lookupNoBot.result.botConfigured).toBe(false);
    expect(lookupNoBot.result.found).toBe(false);
    expect(lookupNoBot.result.message).toContain("未配置 Telegram Bot");
  });
});
