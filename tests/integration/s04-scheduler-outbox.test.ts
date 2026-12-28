import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { ApiSuccess, SessionStatusData } from "../../src/shared/api";
import {
  createAccount,
  createQrAsset,
  deleteQrAsset,
  listQrAssets,
} from "../../src/worker/db/accounts";
import { issueDueBills } from "../../src/worker/db/bills";
import { createCar, joinCarMember, leaveCarMember } from "../../src/worker/db/cars";
import { setAutomationPaused, setMaintenanceMode } from "../../src/worker/db/installation";
import { createMember } from "../../src/worker/db/members";
import {
  prepareOutboxStatement,
  recordBillPayment,
} from "../../src/worker/db/settlements";
import { createSubscription } from "../../src/worker/db/subscriptions";
import {
  acquireJobLease,
  createAdminBindCode,
  releaseJobLease,
  retryOutboxEvent,
  resolveOutboxEvent,
  updateNotificationRules,
  upsertCarNotificationConfig,
  upsertTelegramTarget,
} from "../../src/worker/db/telegram";
import type { WorkerBindings } from "../../src/worker/env";
import { createApp } from "../../src/worker/http/app";
import { processOutboxQueue } from "../../src/worker/scheduler/outbox";
import { claimAndEnqueueReminder, runScheduledCycle } from "../../src/worker/scheduler/runner";
import { syncBillBatchToTelegram } from "../../src/worker/telegram/batchSync";
import { TelegramApiClient, type TelegramTransport } from "../../src/worker/telegram/client";
import { handleTelegramWebhookRequest } from "../../src/worker/telegram/webhook";

type D1Migration = Parameters<typeof applyD1Migrations>[1][number];

interface TestEnv extends WorkerBindings {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;
const BOOTSTRAP_SECRET = "bootstrap-secret-synthetic-77665544";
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

describe("S04 Scheduler, Lease Guards, Outbox Retries/Unknown, Overdue Limits & 30d Retention", () => {
  it("D-A: defaults to manual and excludes gift cards from inferred payments", async () => {
    const { env: cfgEnv } = await setupInitializedEnv();
    const bank = await createAccount({ db: cfgEnv.DB, name: "Bank", accountKind: "wallet", currencyCode: "CNY", balanceEnabled: true, initialBalanceMinor: 10000, requestId: "bank" });
    const gift = await createAccount({ db: cfgEnv.DB, name: "Gift", accountKind: "gift_card", currencyCode: "CNY", balanceEnabled: true, initialBalanceMinor: 10000, requestId: "gift" });
    if (!bank.ok || !gift.ok) throw new Error("account setup");
    for (const [name, id, autoRenew] of [["manual", bank.accountId, undefined], ["gift", gift.accountId, true], ["auto", bank.accountId, true]] as const) {
      const result = await createSubscription({ db: cfgEnv.DB, name, businessType: "personal", billingMode: "recurring", amountMinor: 1000,
        currencyCode: "CNY", cycleUnit: "month", cycleInterval: 1, anchorDate: "2026-12-15", autoRenew,
        defaultAccountId: id, requestId: name });
      expect(result.ok).toBe(true);
    }
    await updateNotificationRules({ db: cfgEnv.DB, patch: { globalEnabled: false }, requestId: "mute" });
    const result = await runScheduledCycle({ db: cfgEnv.DB, env: cfgEnv, runKind: "cron", asOfDate: "2026-12-15" });
    expect(result.inferredPayments).toBe(1);
    const states = await cfgEnv.DB.prepare("SELECT s.name, s.auto_renew, b.status FROM subscriptions s JOIN bills b ON b.subject_id = s.id ORDER BY s.name").all<{name: string; auto_renew: number; status: string}>();
    expect(states.results).toEqual([{name: "auto", auto_renew: 1, status: "settled"}, {name: "gift", auto_renew: 1, status: "pending"}, {name: "manual", auto_renew: 0, status: "pending"}]);
  });

  it("AC-H08 / D231 / AC-10: skips writes on maintenance or automationPaused, enforces Cron lease lock, and still generates bills when notifications are disabled", async () => {
    const { env: cfgEnv } = await setupInitializedEnv();

    const acc = await createAccount({
      db: cfgEnv.DB,
      name: "CNY Auto Wallet",
      accountKind: "wallet",
      currencyCode: "CNY",
      balanceEnabled: true,
      initialBalanceMinor: 10000,
      requestId: "req_acc",
    });
    if (!acc.ok) throw new Error(acc.message);

    // Auto-renew recurring subscription due 2026-12-15
    const sub = await createSubscription({
      db: cfgEnv.DB,
      name: "Auto Renew Cloud",
      businessType: "personal",
      billingMode: "recurring",
      amountMinor: 2500,
      currencyCode: "CNY",
      cycleUnit: "month",
      cycleInterval: 1,
      anchorDate: "2026-12-15",
      autoRenew: true,
      defaultAccountId: acc.accountId,
      requestId: "req_sub",
    });
    if (!sub.ok) throw new Error(sub.message);

    // 1) Maintenance mode -> skipped_maintenance, zero bills
    await setMaintenanceMode({ db: cfgEnv.DB, enabled: true, requestId: "req_m1" });
    const maintRes = await runScheduledCycle({
      db: cfgEnv.DB,
      env: cfgEnv,
      runKind: "cron",
      asOfDate: "2026-12-15",
    });
    expect(maintRes.status).toBe("skipped_maintenance");
    expect(maintRes.generatedBills).toBe(0);
    await setMaintenanceMode({ db: cfgEnv.DB, enabled: false, requestId: "req_m0" });

    // 2) Automation paused -> skipped_paused, zero bills
    await setAutomationPaused({ db: cfgEnv.DB, paused: true, requestId: "req_p1" });
    const pausedRes = await runScheduledCycle({
      db: cfgEnv.DB,
      env: cfgEnv,
      runKind: "cron",
      asOfDate: "2026-12-15",
    });
    expect(pausedRes.status).toBe("skipped_paused");
    expect(pausedRes.generatedBills).toBe(0);
    await setAutomationPaused({ db: cfgEnv.DB, paused: false, requestId: "req_p0" });

    // 3) Lease lock held -> skipped_lease
    const leased = await acquireJobLease({
      db: cfgEnv.DB,
      leaseKey: "cron_main",
      holderId: "other_worker",
      ttlSeconds: 120,
    });
    expect(leased).toBe(true);
    const leaseBlocked = await runScheduledCycle({
      db: cfgEnv.DB,
      env: cfgEnv,
      runKind: "cron",
      asOfDate: "2026-12-15",
    });
    expect(leaseBlocked.status).toBe("skipped_lease");
    await releaseJobLease(cfgEnv.DB, "cron_main", "other_worker");

    // 4) Disable all notifications -> Cron MUST STILL issue due bills & inferred payment!
    await updateNotificationRules({
      db: cfgEnv.DB,
      patch: { globalEnabled: false },
      requestId: "req_mute",
    });

    const activeRes = await runScheduledCycle({
      db: cfgEnv.DB,
      env: cfgEnv,
      runKind: "cron",
      asOfDate: "2026-12-15",
    });
    expect(activeRes.status).toBe("succeeded");
    expect(activeRes.generatedBills).toBe(1);
    expect(activeRes.inferredPayments).toBe(1);
    expect(activeRes.scheduledReminders).toBe(0);
  });

  it("AC-M10: handles network timeout -> unknown (no blind resend), 429 retry_after backoff, 5-attempt dead-letter, and manual retry/resolve", async () => {
    const { env: cfgEnv } = await setupInitializedEnv();

    // Bind admin DM
    const code = await createAdminBindCode({ db: cfgEnv.DB, requestId: "req_bc" });
    const okTransport: TelegramTransport = {
      async callMethod() {
        return { httpStatus: 200, json: { ok: true, result: { message_id: 100 } } };
      },
    };
    await handleTelegramWebhookRequest({
      request: new Request("https://nexsub.local/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 1,
          message: {
            message_id: 1,
            date: 1700000000,
            chat: { id: 888000111, type: "private", first_name: "Owner" },
            from: { id: 888000111, is_bot: false, first_name: "Owner" },
            text: `/bind ${code.code}`,
          },
        }),
      }),
      env: cfgEnv,
      transport: okTransport,
    });

    const nowIso = "2026-12-15T01:00:00.000Z";
    await cfgEnv.DB.batch([
      prepareOutboxStatement(cfgEnv.DB, {
        eventKey: "test_timeout_unknown",
        eventType: "admin.reminder",
        targetType: "admin",
        targetId: "t1",
        payload: { text: "Timeout test" },
        nowIso,
      }),
      prepareOutboxStatement(cfgEnv.DB, {
        eventKey: "test_429_retry",
        eventType: "admin.reminder",
        targetType: "admin",
        targetId: "t2",
        payload: { text: "Rate limit test" },
        nowIso,
      }),
    ]);

    const timeoutTransport: TelegramTransport = {
      async callMethod(_tok, method, body) {
        const txt = typeof (body as Record<string, unknown>).text === "string"
          ? ((body as Record<string, unknown>).text as string)
          : "";
        if (method === "sendMessage" && txt === "Timeout test") {
          return { httpStatus: 0, json: null, networkError: "ETIMEDOUT" };
        }
        return {
          httpStatus: 429,
          json: {
            ok: false,
            error_code: 429,
            description: "Too Many Requests: retry after 45",
            parameters: { retry_after: 45 },
          },
        };
      },
    };

    const pass1 = await processOutboxQueue({
      db: cfgEnv.DB,
      env: cfgEnv,
      runtimeEpoch: 1,
      transport: timeoutTransport,
      now: new Date("2026-12-15T01:05:00.000Z"),
    });
    expect(pass1.unknown).toBe(1);
    expect(pass1.retried).toBe(1);

    const rowUnknown = await cfgEnv.DB.prepare(
      `SELECT id, status FROM outbox_events WHERE event_key = 'test_timeout_unknown'`,
    ).first<{ id: string; status: string }>();
    const rowRetry = await cfgEnv.DB.prepare(
      `SELECT id, status, attempts, next_attempt_at FROM outbox_events WHERE event_key = 'test_429_retry'`,
    ).first<{ id: string; status: string; attempts: number; next_attempt_at: string }>();

    expect(rowUnknown?.status).toBe("unknown");
    expect(rowRetry?.status).toBe("retry");
    expect(rowRetry?.attempts).toBe(1);

    // Subsequent automatic pass MUST NOT resend `unknown`
    const pass2 = await processOutboxQueue({
      db: cfgEnv.DB,
      env: cfgEnv,
      runtimeEpoch: 1,
      transport: okTransport,
      now: new Date("2026-12-15T01:05:10.000Z"),
    });
    expect(pass2.sent).toBe(0); // Neither unknown nor 45s-delayed retry fires yet!

    // Advance attempts to 4 -> next failure hits 5 -> dead
    await cfgEnv.DB.prepare(
      `UPDATE outbox_events SET attempts = 4, next_attempt_at = '2026-12-15T01:05:00.000Z' WHERE id = ?`,
    )
      .bind(rowRetry?.id ?? "")
      .run();
    const pass3 = await processOutboxQueue({
      db: cfgEnv.DB,
      env: cfgEnv,
      runtimeEpoch: 1,
      transport: timeoutTransport,
      now: new Date("2026-12-15T01:06:00.000Z"),
    });
    expect(pass3.dead).toBe(1);

    // Admin manually resolves unknown and manually retries dead item
    await resolveOutboxEvent({
      db: cfgEnv.DB,
      outboxId: rowUnknown?.id ?? "",
      resolution: "sent",
      note: "Verified in Telegram",
      requestId: "req_res",
    });
    await retryOutboxEvent({
      db: cfgEnv.DB,
      outboxId: rowRetry?.id ?? "",
      requestId: "req_ret",
    });
    const pass4 = await processOutboxQueue({
      db: cfgEnv.DB,
      env: cfgEnv,
      runtimeEpoch: 1,
      transport: okTransport,
      now: new Date(Date.now() + 1000),
    });
    expect(pass4.sent).toBe(1);
  });

  it("AC-M07 / AC-M11: skips expired initial notifications after 2-day catchup, enforces 7-day overdue cutoff, and retains receipts/audit across 30d cleanup", async () => {
    const { env: cfgEnv } = await setupInitializedEnv();

    const sub = await createSubscription({
      db: cfgEnv.DB,
      name: "Shared Sub",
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
      title: "Catchup Car",
      totalCapacity: 3,
      reservedOwnerSeats: 1,
      reservedPendingSeats: 0,
      disabledSeats: 0,
      defaultAmountMinor: 2000,
      currencyCode: "CNY",
      requestId: "req_car",
    });
    if (!car.ok) throw new Error(car.message);

    const m = await createMember({ db: cfgEnv.DB, displayName: "Dave", requestId: "req_m" });
    if (!m.ok) throw new Error(m.message);
    await joinCarMember({
      db: cfgEnv.DB,
      carId: car.carId,
      memberId: m.member.id,
      startDate: "2026-11-15",
      anchorDate: "2026-11-01",
      joinChargeMode: "next_cycle",
      requestId: "req_j",
    });

    const targetId = await upsertTelegramTarget({
      db: cfgEnv.DB,
      chatId: "-100222333444",
      chatType: "supergroup",
      title: "Catchup Group",
      botCanSend: true,
    });
    await upsertCarNotificationConfig({
      db: cfgEnv.DB,
      carId: car.carId,
      targetId,
      qrAssetIds: [],
      themeOverride: null,
      pinBillOverride: null,
      customTitle: "",
      customOpening: "",
      customClosing: "",
      customSalutation: "",
      hideOptionalSummary: false,
      notifyEnabled: true,
      requestId: "req_cnc",
    });

    // Catchup run on 2026-12-05 catches up missed 2026-11-01 & 2026-12-01 cycles cleanly WITHOUT spamming stale initial batch notifications (AC-M07)
    const catchup = await runScheduledCycle({
      db: cfgEnv.DB,
      env: cfgEnv,
      runKind: "cron",
      asOfDate: "2026-12-05",
      now: new Date("2026-12-05T02:00:00Z"),
    });
    expect(catchup.generatedBills).toBe(2);
    const initEvents = await cfgEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM outbox_events WHERE event_type = 'bill_batch.issued'`,
    ).first<{ cnt: number }>();
    expect(initEvents?.cnt).toBe(0);

    // Insert old job_run + old command_receipt (> 30 days ago) and verify 30d cleanup removes old job_run while KEEPING command_receipts (AC-M11)
    await cfgEnv.DB.batch([
      cfgEnv.DB.prepare(
        `INSERT INTO job_runs (id, run_kind, status, started_at, finished_at)
         VALUES ('job_old_40d', 'cron', 'succeeded', '2026-10-01T00:00:00Z', '2026-10-01T00:01:00Z')`,
      ),
      cfgEnv.DB.prepare(
        `INSERT INTO command_receipts (command_key, scope, request_hash, result_json, created_at)
         VALUES ('cmd_keep_forever_31d', 'bill.payment', 'hash_1', '{}', '2026-10-01T00:00:00Z')`,
      ),
    ]);

    await runScheduledCycle({
      db: cfgEnv.DB,
      env: cfgEnv,
      runKind: "cron",
      asOfDate: "2026-12-09", // overdue +8 days (not divisible by default interval N=3)
      now: new Date("2026-12-09T02:00:00Z"),
    });

    const oldRun = await cfgEnv.DB.prepare(`SELECT id FROM job_runs WHERE id = 'job_old_40d'`).first();
    const keptReceipt = await cfgEnv.DB.prepare(
      `SELECT command_key FROM command_receipts WHERE command_key = 'cmd_keep_forever_31d'`,
    ).first();
    const od8Events = await cfgEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM outbox_events WHERE event_type = 'car_batch.reminder'`,
    ).first<{ cnt: number }>();

    expect(oldRun).toBeNull();
    expect(keptReceipt).not.toBeNull();
    expect(od8Events?.cnt).toBe(0);
  });

  it("REV-006: excludes generated composite QR from source selection, cleans up unreferenced composites, and splits/updates long Telegram member lists without truncation", async () => {
    const { env: cfgEnv } = await setupInitializedEnv();
    const pngB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

    // 1) QR generated asset management
    const src1 = await createQrAsset({
      db: cfgEnv.DB,
      label: "Source Alipay",
      contentType: "image/png",
      imageBase64: pngB64,
      requestId: "req_rev006_q1",
    });
    const src2 = await createQrAsset({
      db: cfgEnv.DB,
      label: "Source WeChat",
      contentType: "image/png",
      imageBase64: pngB64,
      requestId: "req_rev006_q2",
    });
    const gen = await createQrAsset({
      db: cfgEnv.DB,
      label: "Composite Car QR",
      contentType: "image/png",
      imageBase64: pngB64,
      isGenerated: true,
      requestId: "req_rev006_gen",
    });
    if (!src1.ok || !src2.ok || !gen.ok) throw new Error("QR creation failed");

    const allQrs = await listQrAssets(cfgEnv.DB);
    expect(allQrs.find((q) => q.id === src1.qrId)?.isGenerated).toBe(false);
    expect(allQrs.find((q) => q.id === gen.qrId)?.isGenerated).toBe(true);

    const sub = await createSubscription({
      db: cfgEnv.DB,
      name: "REV-006 Long Car Sub",
      businessType: "shared_host",
      billingMode: "recurring",
      amountMinor: 10000,
      currencyCode: "CNY",
      cycleUnit: "month",
      cycleInterval: 1,
      anchorDate: "2026-12-01",
      requestId: "req_rev006_sub",
    });
    if (!sub.ok) throw new Error(sub.message);
    const car = await createCar({
      db: cfgEnv.DB,
      subscriptionId: sub.subscriptionId,
      title: "REV-006 Mega Car",
      totalCapacity: 60,
      reservedOwnerSeats: 1,
      reservedPendingSeats: 0,
      disabledSeats: 0,
      defaultAmountMinor: 1000,
      currencyCode: "CNY",
      requestId: "req_rev006_car",
    });
    if (!car.ok) throw new Error(car.message);

    const targetId = await upsertTelegramTarget({
      db: cfgEnv.DB,
      chatId: "-1009990001",
      chatType: "supergroup",
      topicId: null,
      title: "REV-006 Group",
      botCanSend: true,
      botCanPin: true,
    });
    await cfgEnv.DB.prepare(
      `UPDATE telegram_targets SET member_visibility_confirmed = 1 WHERE id = ?`,
    )
      .bind(targetId)
      .run();

    // Reject selecting generated composite QR as a normal source QR
    const badCfg = await upsertCarNotificationConfig({
      db: cfgEnv.DB,
      carId: car.carId,
      targetId,
      qrAssetIds: [src1.qrId, gen.qrId],
      combinedQrAssetId: null,
      themeOverride: null,
      pinBillOverride: false,
      customTitle: "",
      customOpening: "",
      customClosing: "",
      customSalutation: "",
      hideOptionalSummary: false,
      notifyEnabled: true,
      requestId: "req_rev006_bad_cfg",
    });
    expect(badCfg.ok).toBe(false);

    // Saving valid sources + composite succeeds, and in-use composite cannot be deleted
    const goodCfg = await upsertCarNotificationConfig({
      db: cfgEnv.DB,
      carId: car.carId,
      targetId,
      qrAssetIds: [src1.qrId, src2.qrId],
      combinedQrAssetId: gen.qrId,
      themeOverride: null,
      pinBillOverride: false,
      customTitle: "",
      customOpening: "",
      customClosing: "",
      customSalutation: "",
      hideOptionalSummary: false,
      notifyEnabled: true,
      requestId: "req_rev006_good_cfg",
    });
    expect(goodCfg.ok).toBe(true);
    const blockedDel = await deleteQrAsset({
      db: cfgEnv.DB,
      id: gen.qrId,
      requestId: "req_rev006_del_inuse",
    });
    expect(blockedDel.ok).toBe(false);

    // Unreferenced generated composite (e.g. after save failure) can be safely cleaned up
    const orphanGen = await createQrAsset({
      db: cfgEnv.DB,
      label: "Orphan Composite",
      contentType: "image/png",
      imageBase64: pngB64,
      isGenerated: true,
      requestId: "req_rev006_orphan",
    });
    if (!orphanGen.ok) throw new Error(orphanGen.message);
    const cleanedDel = await deleteQrAsset({
      db: cfgEnv.DB,
      id: orphanGen.qrId,
      requestId: "req_rev006_del_orphan",
    });
    expect(cleanedDel.ok).toBe(true);

    // 2) Long member list (> 4000 chars -> multi-chunk split + full update without truncation)
    const memberNames: string[] = [];
    for (let i = 1; i <= 45; i += 1) {
      const name = `Member_${String(i).padStart(2, "0")}_LongDisplayNameForSplitBoundaryTest`;
      memberNames.push(name);
      const m = await createMember({
        db: cfgEnv.DB,
        displayName: name,
        requestId: `req_rev006_m_${i}`,
      });
      if (!m.ok) throw new Error(m.message);
      await joinCarMember({
        db: cfgEnv.DB,
        carId: car.carId,
        memberId: m.member.id,
        startDate: "2026-12-01",
        anchorDate: "2026-12-01",
        joinChargeMode: "full_current",
        requestId: `req_rev006_j_${i}`,
      });
    }
    await issueDueBills({ db: cfgEnv.DB, asOfDate: "2026-12-01", requestId: "req_rev006_issue" });
    const batchRow = await cfgEnv.DB.prepare(
      `SELECT id FROM bill_batches WHERE car_id = ? LIMIT 1`,
    )
      .bind(car.carId)
      .first<{ id: string }>();
    if (!batchRow) throw new Error("Missing batch");

    let nextMsgId = 1000;
    const sentMessages = new Map<string, { method: string; text: string; hasButtons: boolean }>();
    const calls: Array<{ method: string; messageId?: string; text?: string }> = [];
    const mockTransport: TelegramTransport = {
      async callMethod(_tok, method, body) {
        const b = body as Record<string, unknown>;
        if (method === "sendMessage") {
          nextMsgId += 1;
          const id = String(nextMsgId);
          const text = String(b.text ?? "");
          const markup = b.reply_markup as { inline_keyboard?: unknown[] } | undefined;
          sentMessages.set(id, {
            method,
            text,
            hasButtons: Boolean(markup?.inline_keyboard && markup.inline_keyboard.length > 0),
          });
          calls.push({ method, messageId: id, text });
          return { httpStatus: 200, json: { ok: true, result: { message_id: nextMsgId } } };
        }
        if (method === "sendPhoto") {
          nextMsgId += 1;
          const id = String(nextMsgId);
          const text = String(b.caption ?? "");
          sentMessages.set(id, { method, text, hasButtons: false });
          calls.push({ method, messageId: id, text });
          return {
            httpStatus: 200,
            json: { ok: true, result: { message_id: nextMsgId, photo: [{ file_id: "fid_rev006" }] } },
          };
        }
        if (method === "editMessageText" || method === "editMessageCaption") {
          const id = String(b.message_id ?? "");
          const text = String(method === "editMessageText" ? b.text ?? "" : b.caption ?? "");
          const markup = b.reply_markup as { inline_keyboard?: unknown[] } | undefined;
          sentMessages.set(id, {
            method,
            text,
            hasButtons: Boolean(markup?.inline_keyboard && markup.inline_keyboard.length > 0),
          });
          calls.push({ method, messageId: id, text });
          return { httpStatus: 200, json: { ok: true, result: true } };
        }
        return { httpStatus: 200, json: { ok: true, result: true } };
      },
    };
    const client = new TelegramApiClient({ botToken: BOT_TOKEN, transport: mockTransport });

    // Initial send: must split into >= 2 text chunks + 1 QR reply, with ZERO members truncated
    const initSync = await syncBillBatchToTelegram({
      db: cfgEnv.DB,
      client,
      batchId: batchRow.id,
      runtimeEpoch: 1,
    });
    expect(initSync.status).toBe("sent");

    const binding1 = await cfgEnv.DB.prepare(
      `SELECT message_id, qr_mode, template_snapshot_json FROM telegram_message_bindings WHERE bill_batch_id = ?`,
    )
      .bind(batchRow.id)
      .first<{ message_id: string; qr_mode: string; template_snapshot_json: string }>();
    expect(binding1?.qr_mode).toBe("text_split");
    const snap1 = JSON.parse(binding1?.template_snapshot_json ?? "{}") as {
      _chunkMessageIds?: string[];
    };
    expect((snap1._chunkMessageIds ?? []).length).toBeGreaterThanOrEqual(2);
    expect(binding1?.message_id).toBe(
      snap1._chunkMessageIds?.[snap1._chunkMessageIds.length - 1],
    );

    const combinedInitialText = (snap1._chunkMessageIds ?? [])
      .map((id) => sentMessages.get(id)?.text ?? "")
      .join("\n");
    for (const name of memberNames) {
      expect(combinedInitialText).toContain(name);
    }

    // Settle the first member and re-sync -> BOTH chunks are edited in place with updated status
    const firstBill = await cfgEnv.DB.prepare(
      `SELECT id FROM bills WHERE batch_id = ? ORDER BY created_at ASC LIMIT 1`,
    )
      .bind(batchRow.id)
      .first<{ id: string }>();
    if (!firstBill) throw new Error("Missing first bill");
    await recordBillPayment({
      db: cfgEnv.DB,
      billId: firstBill.id,
      billMinor: 1000,
      source: "manual_verified",
      commandKey: "cmd_rev006_pay_m1",
      requestId: "req_rev006_pay_m1",
    });

    calls.length = 0;
    const updateSync = await syncBillBatchToTelegram({
      db: cfgEnv.DB,
      client,
      batchId: batchRow.id,
      runtimeEpoch: 1,
    });
    expect(updateSync.status).toBe("sent");
    const editedIds = calls
      .filter((c) => c.method === "editMessageText")
      .map((c) => c.messageId);
    expect(editedIds).toEqual(snap1._chunkMessageIds);
    // Only the last chunk keeps inline buttons
    for (let idx = 0; idx < (snap1._chunkMessageIds ?? []).length; idx += 1) {
      const id = snap1._chunkMessageIds![idx]!;
      const isLast = idx === snap1._chunkMessageIds!.length - 1;
      expect(sentMessages.get(id)?.hasButtons).toBe(isLast);
    }

    // 3) Photo-mode binding whose text later exceeds 1024 chars transitions cleanly to text_split without truncating!
    await cfgEnv.DB.prepare(
      `UPDATE telegram_message_bindings SET qr_mode = 'photo', message_id = '9001', qr_message_id = '9001', template_snapshot_json = '{}' WHERE bill_batch_id = ?`,
    )
      .bind(batchRow.id)
      .run();
    calls.length = 0;
    const upgradeSync = await syncBillBatchToTelegram({
      db: cfgEnv.DB,
      client,
      batchId: batchRow.id,
      runtimeEpoch: 1,
    });
    expect(upgradeSync.status).toBe("sent");
    expect(calls.some((c) => c.method === "editMessageCaption" && c.messageId === "9001")).toBe(
      true,
    );
    const binding2 = await cfgEnv.DB.prepare(
      `SELECT message_id, qr_message_id, qr_mode, template_snapshot_json FROM telegram_message_bindings WHERE bill_batch_id = ?`,
    )
      .bind(batchRow.id)
      .first<{
        message_id: string;
        qr_message_id: string | null;
        qr_mode: string;
        template_snapshot_json: string;
      }>();
    expect(binding2?.qr_mode).toBe("text_split");
    expect(binding2?.qr_message_id).toBe("9001");
    expect(sentMessages.get("9001")?.hasButtons).toBe(false);
    const snap2 = JSON.parse(binding2?.template_snapshot_json ?? "{}") as {
      _chunkMessageIds?: string[];
    };
    const upgradedText = (snap2._chunkMessageIds ?? [])
      .map((id) => sentMessages.get(id)?.text ?? "")
      .join("\n");
    for (const name of memberNames) {
      expect(upgradedText).toContain(name);
    }
  });

  it("D303: defers initial car bill group push until local notify_time (09:00 default) while still issuing bills at 00:00", async () => {
    const { env: cfgEnv } = await setupInitializedEnv();
    const sub = await createSubscription({
      db: cfgEnv.DB,
      name: "D303 Notify Window Sub",
      businessType: "shared_host",
      billingMode: "recurring",
      amountMinor: 10000,
      currencyCode: "CNY",
      cycleUnit: "month",
      cycleInterval: 1,
      anchorDate: "2026-12-29",
      requestId: "req_d303_sub",
    });
    if (!sub.ok) throw new Error(sub.message);

    const car = await createCar({
      db: cfgEnv.DB,
      subscriptionId: sub.subscriptionId,
      title: "D303 早上九点车",
      totalCapacity: 3,
      reservedOwnerSeats: 1,
      reservedPendingSeats: 0,
      disabledSeats: 0,
      defaultAmountMinor: 3000,
      currencyCode: "CNY",
      requestId: "req_d303_car",
    });
    if (!car.ok) throw new Error(car.message);

    const m = await createMember({
      db: cfgEnv.DB,
      displayName: "车友甲",
      requestId: "req_d303_m",
    });
    if (!m.ok) throw new Error(m.message);

    const join = await joinCarMember({
      db: cfgEnv.DB,
      carId: car.carId,
      memberId: m.member.id,
      startDate: "2026-12-29",
      anchorDate: "2026-12-29",
      cycleUnit: "month",
      cycleInterval: 1,
      priceConfirmed: true,
      joinChargeMode: "next_cycle",
      requestId: "req_d303_join",
    });
    if (!join.ok) throw new Error(join.message);

    const targetId = await upsertTelegramTarget({
      db: cfgEnv.DB,
      chatId: "-100999303",
      chatType: "supergroup",
      title: "D303 测试群",
      botCanSend: true,
      botCanPin: true,
    });
    await upsertCarNotificationConfig({
      db: cfgEnv.DB,
      carId: car.carId,
      targetId,
      qrAssetIds: [],
      themeOverride: null,
      pinBillOverride: false,
      customTitle: "",
      customOpening: "",
      customClosing: "",
      customSalutation: "",
      hideOptionalSummary: false,
      notifyEnabled: true,
      requestId: "req_d303_cnc",
    });

    const sentTexts: string[] = [];
    const mockTransport: TelegramTransport = {
      async callMethod(_tok, method, body) {
        const b = body as Record<string, unknown>;
        if (method === "sendMessage") {
          sentTexts.push(String(b.text ?? ""));
          return { httpStatus: 200, json: { ok: true, result: { message_id: 3031 } } };
        }
        return { httpStatus: 200, json: { ok: true, result: true } };
      },
    };

    // 2026-12-22 00:00 Asia/Shanghai (2026-12-21T16:00:00Z): bill is issued, but NOT pushed to group yet
    const midnightRun = await runScheduledCycle({
      db: cfgEnv.DB,
      env: cfgEnv,
      runKind: "cron",
      asOfDate: "2026-12-22",
      now: new Date("2026-12-21T16:00:00Z"),
      transport: mockTransport,
    });
    expect(midnightRun.generatedBills).toBeGreaterThanOrEqual(1);
    expect(midnightRun.outboxSent).toBe(0);
    expect(sentTexts.length).toBe(0);

    // 2026-12-22 09:00 Asia/Shanghai (2026-12-22T01:00:00Z): initial batch push fires cleanly
    const morningRun = await runScheduledCycle({
      db: cfgEnv.DB,
      env: cfgEnv,
      runKind: "cron",
      asOfDate: "2026-12-22",
      now: new Date("2026-12-22T01:00:00Z"),
      transport: mockTransport,
    });
    expect(morningRun.outboxSent).toBe(1);
    expect(sentTexts.length).toBe(1);
    expect(sentTexts[0]).toContain("车友甲");
  });

  it("D304: leaving after pre-issue auto-closes unpaid future bills, updates group message, stops pre-due/overdue reminders, and suppresses conflict bill reminders", async () => {
    const { env: cfgEnv } = await setupInitializedEnv();
    const sub = await createSubscription({
      db: cfgEnv.DB,
      name: "D304 Leave Close Sub",
      businessType: "shared_host",
      billingMode: "recurring",
      amountMinor: 12000,
      currencyCode: "CNY",
      cycleUnit: "month",
      cycleInterval: 1,
      anchorDate: "2026-12-29",
      requestId: "req_d304_sub",
    });
    if (!sub.ok) throw new Error(sub.message);

    const car = await createCar({
      db: cfgEnv.DB,
      subscriptionId: sub.subscriptionId,
      title: "D304 下车关闭测试车",
      totalCapacity: 4,
      reservedOwnerSeats: 1,
      reservedPendingSeats: 0,
      disabledSeats: 0,
      defaultAmountMinor: 3000,
      currencyCode: "CNY",
      requestId: "req_d304_car",
    });
    if (!car.ok) throw new Error(car.message);

    const mA = await createMember({ db: cfgEnv.DB, displayName: "成员A", requestId: "req_d304_ma" });
    const mB = await createMember({ db: cfgEnv.DB, displayName: "成员B", requestId: "req_d304_mb" });
    const mC = await createMember({ db: cfgEnv.DB, displayName: "成员C", requestId: "req_d304_mc" });
    if (!mA.ok || !mB.ok || !mC.ok) throw new Error("member create failed");

    const jA = await joinCarMember({
      db: cfgEnv.DB,
      carId: car.carId,
      memberId: mA.member.id,
      startDate: "2026-11-29",
      anchorDate: "2026-12-29",
      cycleUnit: "month",
      cycleInterval: 1,
      priceConfirmed: true,
      joinChargeMode: "next_cycle",
      requestId: "req_d304_ja",
    });
    const jB = await joinCarMember({
      db: cfgEnv.DB,
      carId: car.carId,
      memberId: mB.member.id,
      startDate: "2026-11-29",
      anchorDate: "2026-12-29",
      cycleUnit: "month",
      cycleInterval: 1,
      priceConfirmed: true,
      joinChargeMode: "next_cycle",
      requestId: "req_d304_jb",
    });
    const jC = await joinCarMember({
      db: cfgEnv.DB,
      carId: car.carId,
      memberId: mC.member.id,
      startDate: "2026-11-29",
      anchorDate: "2026-12-29",
      cycleUnit: "month",
      cycleInterval: 1,
      priceConfirmed: true,
      joinChargeMode: "next_cycle",
      requestId: "req_d304_jc",
    });
    if (!jA.ok || !jB.ok || !jC.ok) throw new Error("join failed");

    const targetId = await upsertTelegramTarget({
      db: cfgEnv.DB,
      chatId: "-100999304",
      chatType: "supergroup",
      title: "D304 合租群",
      botCanSend: true,
      botCanPin: true,
    });
    await upsertCarNotificationConfig({
      db: cfgEnv.DB,
      carId: car.carId,
      targetId,
      qrAssetIds: [],
      themeOverride: null,
      pinBillOverride: false,
      customTitle: "",
      customOpening: "",
      customClosing: "",
      customSalutation: "",
      hideOptionalSummary: false,
      notifyEnabled: true,
      requestId: "req_d304_cnc",
    });

    const events: Array<{ method: string; text: string; buttonLabels: string[] }> = [];
    let nextMsgId = 4000;
    const mockTransport: TelegramTransport = {
      async callMethod(_tok, method, body) {
        const b = body as Record<string, unknown>;
        const markup = b.reply_markup as
          | { inline_keyboard?: Array<Array<{ text: string }>> }
          | undefined;
        const buttonLabels = (markup?.inline_keyboard ?? []).flat().map((btn) => btn.text);
        if (method === "sendMessage" || method === "editMessageText") {
          events.push({ method, text: String(b.text ?? ""), buttonLabels });
        }
        if (method === "sendMessage") {
          nextMsgId += 1;
          return { httpStatus: 200, json: { ok: true, result: { message_id: nextMsgId } } };
        }
        return { httpStatus: 200, json: { ok: true, result: true } };
      },
    };

    // 1) 12-22 09:00: pre-issue 12-29 bills and send to group
    await runScheduledCycle({
      db: cfgEnv.DB,
      env: cfgEnv,
      runKind: "cron",
      asOfDate: "2026-12-22",
      now: new Date("2026-12-22T01:00:00Z"),
      transport: mockTransport,
    });
    expect(events.length).toBe(1);
    expect(events[0]?.text).toContain("成员A");
    expect(events[0]?.text).toContain("成员B");
    expect(events[0]?.text).toContain("成员C");

    // 2) Record partial payment for C so C becomes a conflict-only leave bill
    const billC = await cfgEnv.DB.prepare(
      `SELECT id FROM bills WHERE subject_id = ? AND service_start_date = '2026-12-29'`,
    )
      .bind(jC.membershipId)
      .first<{ id: string }>();
    if (!billC) throw new Error("missing billC");
    await recordBillPayment({
      db: cfgEnv.DB,
      billId: billC.id,
      billMinor: 1000,
      source: "manual_verified",
      commandKey: "cmd_d304_partial_c",
      requestId: "req_d304_partial_c",
    });

    // 3) 12-25: A leaves (scheduled for 12-29), C leaves (scheduled for 12-29)
    const mshipA = await cfgEnv.DB.prepare(
      `SELECT version FROM memberships WHERE id = ?`,
    )
      .bind(jA.membershipId)
      .first<{ version: number }>();
    const mshipC = await cfgEnv.DB.prepare(
      `SELECT version FROM memberships WHERE id = ?`,
    )
      .bind(jC.membershipId)
      .first<{ version: number }>();
    if (!mshipA || !mshipC) throw new Error("missing memberships");

    const leaveA = await leaveCarMember({
      db: cfgEnv.DB,
      membershipId: jA.membershipId,
      effectiveDate: "2026-12-29",
      expectedVersion: mshipA.version,
      requestId: "req_d304_leave_a",
    });
    expect(leaveA.ok).toBe(true);
    if (!leaveA.ok) throw new Error(leaveA.message);
    expect(leaveA.closedBillCount).toBe(1);
    expect(leaveA.conflictBillCount).toBe(0);

    const leaveC = await leaveCarMember({
      db: cfgEnv.DB,
      membershipId: jC.membershipId,
      effectiveDate: "2026-12-29",
      expectedVersion: mshipC.version,
      requestId: "req_d304_leave_c",
    });
    expect(leaveC.ok).toBe(true);
    if (!leaveC.ok) throw new Error(leaveC.message);
    expect(leaveC.closedBillCount).toBe(0);
    expect(leaveC.conflictBillCount).toBe(1);

    const billAAfter = await cfgEnv.DB.prepare(
      `SELECT status, remaining_minor, leave_conflict FROM bills WHERE subject_id = ? AND service_start_date = '2026-12-29'`,
    )
      .bind(jA.membershipId)
      .first<{ status: string; remaining_minor: number; leave_conflict: number }>();
    expect(billAAfter).toEqual({ status: "voided", remaining_minor: 0, leave_conflict: 1 });

    // Dispatch outbox -> group message edited in place: A shows 已下车 and A's button is removed
    events.length = 0;
    await processOutboxQueue({
      db: cfgEnv.DB,
      env: cfgEnv,
      runtimeEpoch: 1,
      transport: mockTransport,
    });
    expect(events.length).toBe(1);
    expect(events[0]?.method).toBe("editMessageText");
    expect(events[0]?.text).toContain("🚪 已下车");
    expect(events[0]?.text).not.toContain("已下车关闭");
    expect(events[0]?.buttonLabels.some((t) => t.includes("成员A"))).toBe(false);
    expect(events[0]?.buttonLabels.some((t) => t.includes("成员B"))).toBe(true);

    // 4) D305: due-1 (12-28) does NOT fire; overdue +3 (2027-01-01, default N=3) reminds ONLY B (neither A nor conflict C)
    events.length = 0;
    await runScheduledCycle({
      db: cfgEnv.DB,
      env: cfgEnv,
      runKind: "cron",
      asOfDate: "2026-12-28",
      now: new Date("2026-12-28T01:00:00Z"),
      transport: mockTransport,
    });
    expect(events.length).toBe(0);

    events.length = 0;
    await runScheduledCycle({
      db: cfgEnv.DB,
      env: cfgEnv,
      runKind: "cron",
      asOfDate: "2027-01-01",
      now: new Date("2027-01-01T01:00:00Z"),
      transport: mockTransport,
    });
    expect(events.length).toBe(1);
    expect(events[0]?.text).toContain("逾期第 3 天付款提醒");
    expect(events[0]?.text).toContain("成员B");
    expect(events[0]?.text).not.toContain("成员A");
    expect(events[0]?.text).not.toContain("成员C");

    // 5) Next cycle (2027-01-22 09:00 for 2027-01-29): only B gets a new bill; A gets none
    events.length = 0;
    await runScheduledCycle({
      db: cfgEnv.DB,
      env: cfgEnv,
      runKind: "cron",
      asOfDate: "2027-01-22",
      now: new Date("2027-01-22T01:00:00Z"),
      transport: mockTransport,
    });
    const nextBillsA = await cfgEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM bills WHERE subject_id = ? AND service_start_date = '2027-01-29'`,
    )
      .bind(jA.membershipId)
      .first<{ cnt: number }>();
    const nextBillsB = await cfgEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM bills WHERE subject_id = ? AND service_start_date = '2027-01-29'`,
    )
      .bind(jB.membershipId)
      .first<{ cnt: number }>();
    expect(nextBillsA?.cnt).toBe(0);
    expect(nextBillsB?.cnt).toBe(1);
    expect(events.some((e) => e.text.includes("成员B") && !e.text.includes("成员A"))).toBe(true);
  });

  it("D305: marks expired leases for car_batch.reminder and admin.digest as unknown while keeping in-place edits retryable", async () => {
    const { env: cfgEnv } = await setupInitializedEnv();
    const expiredIso = "2026-12-15T00:00:00.000Z";
    const now = new Date("2026-12-15T01:00:00.000Z");

    await cfgEnv.DB.batch([
      cfgEnv.DB.prepare(
        `INSERT INTO outbox_events (id, event_key, event_type, target_type, target_id, payload_json, status, attempts, next_attempt_at, lease_until, created_at, updated_at)
         VALUES ('obx_exp_rem', 'exp_rem', 'car_batch.reminder', 'bill_batch', 'batch_1', '{}', 'leased', 1, ?, ?, ?, ?)`,
      ).bind(expiredIso, expiredIso, expiredIso, expiredIso),
      cfgEnv.DB.prepare(
        `INSERT INTO outbox_events (id, event_key, event_type, target_type, target_id, payload_json, status, attempts, next_attempt_at, lease_until, created_at, updated_at)
         VALUES ('obx_exp_dig', 'exp_dig', 'admin.digest', 'admin', '1', '{"text":"digest"}', 'leased', 1, ?, ?, ?, ?)`,
      ).bind(expiredIso, expiredIso, expiredIso, expiredIso),
      cfgEnv.DB.prepare(
        `INSERT INTO outbox_events (id, event_key, event_type, target_type, target_id, payload_json, status, attempts, next_attempt_at, lease_until, created_at, updated_at)
         VALUES ('obx_exp_edit', 'exp_edit', 'bill.payment_recorded', 'bill_batch', 'batch_1', '{}', 'leased', 1, ?, ?, ?, ?)`,
      ).bind(expiredIso, expiredIso, expiredIso, expiredIso),
    ]);

    await processOutboxQueue({
      db: cfgEnv.DB,
      env: cfgEnv,
      runtimeEpoch: 1,
      now,
      limit: 10,
      transport: {
        async callMethod() {
          return { httpStatus: 500, json: { ok: false, description: "temporary network error" } };
        },
      },
    });

    const rows = await cfgEnv.DB
      .prepare(`SELECT id, status, attempts FROM outbox_events WHERE id IN ('obx_exp_rem', 'obx_exp_dig', 'obx_exp_edit')`)
      .all<{ id: string; status: string; attempts: number }>();
    const rowById = Object.fromEntries(rows.results.map((r) => [r.id, r]));
    expect(rowById["obx_exp_rem"]?.status).toBe("unknown");
    expect(rowById["obx_exp_rem"]?.attempts).toBe(1);
    expect(rowById["obx_exp_dig"]?.status).toBe("unknown");
    expect(rowById["obx_exp_dig"]?.attempts).toBe(1);
    expect(rowById["obx_exp_edit"]?.status).not.toBe("unknown");
    expect(rowById["obx_exp_edit"]?.attempts).toBe(2);
  });

  it("D305: rolls back both reminder_dispatches and outbox_events when either batch write fails, and stays idempotent on retry", async () => {
    const { env: cfgEnv } = await setupInitializedEnv();
    const nowIso = "2026-12-15T01:00:00.000Z";

    // Case 1: Fail second statement (reminder_dispatches) -> outbox_events must also roll back
    await cfgEnv.DB.prepare(
      `CREATE TRIGGER fail_dispatch_insert
       BEFORE INSERT ON reminder_dispatches
       WHEN NEW.dispatch_key = 'atomic_fail_dispatch'
       BEGIN
         SELECT RAISE(ABORT, 'injected dispatch failure');
       END`,
    ).run();

    await expect(
      claimAndEnqueueReminder({
        db: cfgEnv.DB,
        dispatchKey: "atomic_fail_dispatch",
        ruleKind: "daily_digest",
        entityId: "1",
        localDate: "2026-12-15",
        eventType: "admin.digest",
        targetType: "admin",
        targetId: "1",
        payload: { text: "fail dispatch" },
        nowIso,
      }),
    ).rejects.toThrow();

    const obxAfterDispatchFail = await cfgEnv.DB
      .prepare(`SELECT COUNT(*) AS cnt FROM outbox_events WHERE event_key = 'atomic_fail_dispatch'`)
      .first<{ cnt: number }>();
    const dispAfterDispatchFail = await cfgEnv.DB
      .prepare(`SELECT COUNT(*) AS cnt FROM reminder_dispatches WHERE dispatch_key = 'atomic_fail_dispatch'`)
      .first<{ cnt: number }>();
    expect(obxAfterDispatchFail?.cnt).toBe(0);
    expect(dispAfterDispatchFail?.cnt).toBe(0);

    // Case 2: Fail first statement (outbox_events) -> reminder_dispatches must also roll back
    await cfgEnv.DB.prepare(
      `CREATE TRIGGER fail_outbox_insert
       BEFORE INSERT ON outbox_events
       WHEN NEW.event_key = 'atomic_fail_outbox'
       BEGIN
         SELECT RAISE(ABORT, 'injected outbox failure');
       END`,
    ).run();

    await expect(
      claimAndEnqueueReminder({
        db: cfgEnv.DB,
        dispatchKey: "atomic_fail_outbox",
        ruleKind: "daily_digest",
        entityId: "1",
        localDate: "2026-12-15",
        eventType: "admin.digest",
        targetType: "admin",
        targetId: "1",
        payload: { text: "fail outbox" },
        nowIso,
      }),
    ).rejects.toThrow();

    const obxAfterOutboxFail = await cfgEnv.DB
      .prepare(`SELECT COUNT(*) AS cnt FROM outbox_events WHERE event_key = 'atomic_fail_outbox'`)
      .first<{ cnt: number }>();
    const dispAfterOutboxFail = await cfgEnv.DB
      .prepare(`SELECT COUNT(*) AS cnt FROM reminder_dispatches WHERE dispatch_key = 'atomic_fail_outbox'`)
      .first<{ cnt: number }>();
    expect(obxAfterOutboxFail?.cnt).toBe(0);
    expect(dispAfterOutboxFail?.cnt).toBe(0);

    // Case 3: Normal atomic enqueue + idempotent duplicate run
    const first = await claimAndEnqueueReminder({
      db: cfgEnv.DB,
      dispatchKey: "atomic_ok_1",
      ruleKind: "daily_digest",
      entityId: "1",
      localDate: "2026-12-15",
      eventType: "admin.digest",
      targetType: "admin",
      targetId: "1",
      payload: { text: "ok" },
      nowIso,
    });
    const second = await claimAndEnqueueReminder({
      db: cfgEnv.DB,
      dispatchKey: "atomic_ok_1",
      ruleKind: "daily_digest",
      entityId: "1",
      localDate: "2026-12-15",
      eventType: "admin.digest",
      targetType: "admin",
      targetId: "1",
      payload: { text: "ok" },
      nowIso,
    });
    expect(first).toBe(true);
    expect(second).toBe(false);
    const okCount = await cfgEnv.DB
      .prepare(`SELECT COUNT(*) AS cnt FROM outbox_events WHERE event_key = 'atomic_ok_1'`)
      .first<{ cnt: number }>();
    expect(okCount?.cnt).toBe(1);
  });

  it("D305: fires overdue reminders on N and 2N days, skips N-1/duplicate/disabled/paid-off", async () => {
    const { env: cfgEnv } = await setupInitializedEnv();

    const sub = await createSubscription({
      db: cfgEnv.DB,
      name: "Spotify 家庭车",
      businessType: "shared_host",
      billingMode: "recurring",
      amountMinor: 3000,
      currencyCode: "CNY",
      cycleUnit: "month",
      cycleInterval: 1,
      anchorDate: "2026-12-10",
      leadDaysOverride: 0,
      autoRenew: false,
      requestId: "req_d305_sub",
    });
    if (!sub.ok) throw new Error(sub.message);

    const car = await createCar({
      db: cfgEnv.DB,
      subscriptionId: sub.subscriptionId,
      title: "Spotify 家庭车",
      totalCapacity: 4,
      reservedOwnerSeats: 1,
      reservedPendingSeats: 0,
      disabledSeats: 0,
      defaultAmountMinor: 1500,
      currencyCode: "CNY",
      requestId: "req_d305_car",
    });
    if (!car.ok) throw new Error(car.message);

    const mem = await createMember({
      db: cfgEnv.DB,
      displayName: "车友甲",
      tgUserId: "305001",
      requestId: "req_d305_mem",
    });
    if (!mem.ok) throw new Error(mem.message);

    const join = await joinCarMember({
      db: cfgEnv.DB,
      carId: car.carId,
      memberId: mem.member.id,
      startDate: "2026-12-10",
      anchorDate: "2026-12-10",
      cycleUnit: "month",
      cycleInterval: 1,
      leadDaysOverride: 0,
      priceConfirmed: true,
      joinChargeMode: "next_cycle",
      requestId: "req_d305_join",
    });
    if (!join.ok) throw new Error(join.message);

    const targetId = await upsertTelegramTarget({
      db: cfgEnv.DB,
      chatId: "-100305001",
      chatType: "supergroup",
      title: "逾期测试群",
      botCanSend: true,
      botCanPin: true,
    });
    await upsertCarNotificationConfig({
      db: cfgEnv.DB,
      carId: car.carId,
      targetId,
      qrAssetIds: [],
      themeOverride: null,
      pinBillOverride: false,
      customTitle: "",
      customOpening: "",
      customClosing: "",
      customSalutation: "",
      hideOptionalSummary: false,
      notifyEnabled: true,
      requestId: "req_d305_cfg",
    });

    // Configure interval N = 4
    await updateNotificationRules({
      db: cfgEnv.DB,
      patch: { overdueReminderEnabled: true, overdueReminderIntervalDays: 4 },
      requestId: "req_d305_rules",
    });

    const sentTexts: string[] = [];
    const mockTransport: TelegramTransport = {
      async callMethod(_tok, method, body) {
        const b = body as Record<string, unknown>;
        if (method === "sendMessage") {
          sentTexts.push(String(b.text ?? ""));
          return { httpStatus: 200, json: { ok: true, result: { message_id: 400 + sentTexts.length } } };
        }
        return { httpStatus: 200, json: { ok: true, result: true } };
      },
    };

    // Issue on due_date 2026-12-10 09:00 Asia/Shanghai -> initial bill sent
    await runScheduledCycle({
      db: cfgEnv.DB,
      env: cfgEnv,
      runKind: "cron",
      asOfDate: "2026-12-10",
      now: new Date("2026-12-10T01:00:00Z"),
      transport: mockTransport,
    });
    expect(sentTexts.length).toBe(1);

    // Day N-1 = 3 (2026-12-13): must NOT fire
    sentTexts.length = 0;
    await runScheduledCycle({
      db: cfgEnv.DB,
      env: cfgEnv,
      runKind: "cron",
      asOfDate: "2026-12-13",
      now: new Date("2026-12-13T01:00:00Z"),
      transport: mockTransport,
    });
    expect(sentTexts.length).toBe(0);

    // Day N = 4 (2026-12-14): fires once
    await runScheduledCycle({
      db: cfgEnv.DB,
      env: cfgEnv,
      runKind: "cron",
      asOfDate: "2026-12-14",
      now: new Date("2026-12-14T01:00:00Z"),
      transport: mockTransport,
    });
    expect(sentTexts.length).toBe(1);
    expect(sentTexts[0]).toContain("逾期第 4 天付款提醒");

    // Same day duplicate run (2026-12-14 10:00): must NOT fire again
    const dupRun = await runScheduledCycle({
      db: cfgEnv.DB,
      env: cfgEnv,
      runKind: "cron",
      asOfDate: "2026-12-14",
      now: new Date("2026-12-14T02:00:00Z"),
      transport: mockTransport,
    });
    expect(dupRun.scheduledReminders).toBe(0);
    expect(sentTexts.length).toBe(1);

    // Day 2N = 8 (2026-12-18) with toggle OFF: must NOT fire
    await updateNotificationRules({
      db: cfgEnv.DB,
      patch: { overdueReminderEnabled: false },
      requestId: "req_d305_off",
    });
    sentTexts.length = 0;
    await runScheduledCycle({
      db: cfgEnv.DB,
      env: cfgEnv,
      runKind: "cron",
      asOfDate: "2026-12-18",
      now: new Date("2026-12-18T01:00:00Z"),
      transport: mockTransport,
    });
    expect(sentTexts.length).toBe(0);

    // Turn toggle back ON on day 2N = 8 (2026-12-18 10:00): fires once
    await updateNotificationRules({
      db: cfgEnv.DB,
      patch: { overdueReminderEnabled: true },
      requestId: "req_d305_on",
    });
    await runScheduledCycle({
      db: cfgEnv.DB,
      env: cfgEnv,
      runKind: "cron",
      asOfDate: "2026-12-18",
      now: new Date("2026-12-18T02:00:00Z"),
      transport: mockTransport,
    });
    expect(sentTexts.length).toBe(1);
    expect(sentTexts[0]).toContain("逾期第 8 天付款提醒");

    // Mark bill as settled, then run on day 3N = 12 (2026-12-22): must NOT fire
    await cfgEnv.DB.prepare(
      `UPDATE bills SET status = 'settled', remaining_minor = 0, net_settled_minor = final_amount_minor WHERE direction = 'receivable'`,
    ).run();
    sentTexts.length = 0;
    await runScheduledCycle({
      db: cfgEnv.DB,
      env: cfgEnv,
      runKind: "cron",
      asOfDate: "2026-12-22",
      now: new Date("2026-12-22T01:00:00Z"),
      transport: mockTransport,
    });
    expect(sentTexts.length).toBe(0);
  });
});
