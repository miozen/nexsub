import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { ApiSuccess, SessionStatusData } from "../../src/shared/api";
import { createAccount } from "../../src/worker/db/accounts";
import { createCar, joinCarMember } from "../../src/worker/db/cars";
import { setAutomationPaused, setMaintenanceMode } from "../../src/worker/db/installation";
import { createMember } from "../../src/worker/db/members";
import { prepareOutboxStatement } from "../../src/worker/db/settlements";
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
import { runScheduledCycle } from "../../src/worker/scheduler/runner";
import type { TelegramTransport } from "../../src/worker/telegram/client";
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
      asOfDate: "2026-12-09", // overdue +8 days (> day 7 cutoff: no new overdue reminder)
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
});
