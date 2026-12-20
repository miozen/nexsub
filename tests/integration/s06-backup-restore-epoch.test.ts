import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import {
  BACKUP_FORMAT_ID,
  BACKUP_FORMAT_VERSION,
  decryptBackupArchive,
  encryptBackupArchive,
  packStoreZip,
  sha256BytesHex,
  unpackStoreZip,
} from "../../src/domain/backup/cryptoZip";
import type {
  ApiSuccess,
  BackupModuleStatusData,
  RestoreCommitResult,
  RestorePreviewResult,
  SessionStatusData,
} from "../../src/shared/api";
import {
  createAccount,
  createChannel,
  createQrAsset,
  listAccounts,
} from "../../src/worker/db/accounts";
import {
  commitEncryptedRestore,
  createEncryptedBackupSnapshot,
  previewEncryptedRestore,
  readBackupModuleStatus,
  sendEncryptedBackupToAdminDm,
} from "../../src/worker/db/backup";
import { issueDueBills } from "../../src/worker/db/bills";
import { createCar, joinCarMember } from "../../src/worker/db/cars";
import { readInstallationState } from "../../src/worker/db/installation";
import { bindTgIdentityToMember, createMember } from "../../src/worker/db/members";
import { recordBillPayment, voidBill } from "../../src/worker/db/settlements";
import { createSubscription } from "../../src/worker/db/subscriptions";
import {
  createAdminBindCode,
  issueCallbackToken,
} from "../../src/worker/db/telegram";
import type { WorkerBindings } from "../../src/worker/env";
import { createApp } from "../../src/worker/http/app";
import type { TelegramTransport } from "../../src/worker/telegram/client";
import { handleTelegramWebhookRequest } from "../../src/worker/telegram/webhook";

type D1Migration = Parameters<typeof applyD1Migrations>[1][number];

interface TestEnv extends WorkerBindings {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;
const BOOTSTRAP_SECRET = "bootstrap-secret-synthetic-99001122";
const OWNER_PASSWORD = "NexSub#Owner2026!";
const BACKUP_KEY = "SyntheticBackupSecretKey-2026-XYZ!";
const BOT_TOKEN = "999888777:AAFakeSyntheticBotTokenForTestsOnly";
const WEBHOOK_SECRET = "synthetic-webhook-secret-token-xyz";

afterEach(async () => {
  await reset();
});

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i] ?? 0);
  }
  return btoa(bin);
}

async function setupAuth() {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  const app = createApp();
  const cfgEnv: TestEnv = {
    ...testEnv,
    ADMIN_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET,
    BACKUP_ENCRYPTION_KEY: BACKUP_KEY,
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
    cfgEnv,
  );
  const body = (await resp.json()) as ApiSuccess<SessionStatusData>;
  const cookie = resp.headers.get("set-cookie")?.split(";")[0] ?? "";
  return { app, env: cfgEnv, cookie, csrf: body.data.csrfToken ?? "" };
}

async function prepareRestoreCheckpoint(testEnv: TestEnv): Promise<string> {
  await testEnv.DB.prepare("UPDATE installation SET maintenance_mode = 1, automation_paused = 1, updated_at = ? WHERE id = 1")
    .bind(new Date().toISOString()).run();
  const checkpoint = await createEncryptedBackupSnapshot({
    db: testEnv.DB, env: testEnv, backupKind: "manual_download", requestId: "restore_checkpoint",
  });
  if (!checkpoint.ok) throw new Error(checkpoint.message);
  expect(checkpoint.encryptedBytes.length).toBeGreaterThan(0);
  return checkpoint.backupId;
}

describe("S06 Encrypted Backup, Tamper Rejection, Epoch Bump, Rollback & Replace Restore (AC-H06, AC-H09, AC-14)", () => {
  it("AC-H09: exports encrypted backup excluding secrets/hashes/sessions, fails Telegram DM cleanly without false sent, and protects mid-restore failure", async () => {
    const { app, env: cfgEnv, cookie, csrf } = await setupAuth();

    // Seed synthetic data: account, QR asset, sub, car, member, bill, settlement, admin TG bind
    const acc = await createAccount({
      db: cfgEnv.DB,
      name: "Backup Wallet",
      accountKind: "wallet",
      currencyCode: "CNY",
      balanceEnabled: true,
      initialBalanceMinor: 10000,
      requestId: "req_acc",
    });
    const pngB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const qr = await createQrAsset({
      db: cfgEnv.DB,
      label: "Backup QR",
      contentType: "image/png",
      imageBase64: pngB64,
      requestId: "req_qr",
    });
    const sub = await createSubscription({
      db: cfgEnv.DB,
      name: "Backup Shared Sub",
      businessType: "shared_host",
      billingMode: "recurring",
      amountMinor: 5000,
      currencyCode: "CNY",
      cycleUnit: "month",
      cycleInterval: 1,
      anchorDate: "2026-12-01",
      defaultAccountId: acc.ok ? acc.accountId : null,
      requestId: "req_sub",
    });
    if (!acc.ok || !qr.ok || !sub.ok) throw new Error("Setup failed");

    const car = await createCar({
      db: cfgEnv.DB,
      subscriptionId: sub.subscriptionId,
      title: "Backup Car",
      totalCapacity: 4,
      reservedOwnerSeats: 1,
      reservedPendingSeats: 0,
      disabledSeats: 0,
      defaultAmountMinor: 2000,
      currencyCode: "CNY",
      requestId: "req_car",
    });
    const mem = await createMember({ db: cfgEnv.DB, displayName: "Zoe", requestId: "req_m" });
    if (!car.ok || !mem.ok) throw new Error("Car/member failed");
    await bindTgIdentityToMember({
      db: cfgEnv.DB,
      memberId: mem.member.id,
      tgUserId: "900111222333",
      tgUsername: "zoe_tg",
      tgDisplayName: "Zoe",
      requestId: "req_tg",
    });
    await joinCarMember({
      db: cfgEnv.DB,
      carId: car.carId,
      memberId: mem.member.id,
      startDate: "2026-12-01",
      anchorDate: "2026-12-01",
      joinChargeMode: "full_current",
      requestId: "req_j",
    });
    await issueDueBills({ db: cfgEnv.DB, asOfDate: "2026-12-01", requestId: "req_iss" });

    const payable = await cfgEnv.DB.prepare(
      `SELECT id, remaining_minor FROM bills WHERE direction = 'payable' LIMIT 1`,
    ).first<{ id: string; remaining_minor: number }>();
    if (!payable) throw new Error("Missing payable");
    await recordBillPayment({
      db: cfgEnv.DB,
      billId: payable.id,
      billMinor: payable.remaining_minor,
      source: "manual_verified",
      accountId: acc.accountId,
      commandKey: "cmd_bkp_unique_key",
      requestId: "req_pay",
    });

    // Export over HTTP
    const expResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/backups/export", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          "X-CSRF-Token": csrf,
        },
        body: JSON.stringify({}),
      }),
      cfgEnv,
    );
    expect(expResp.status).toBe(200);
    const encBytes = new Uint8Array(await expResp.arrayBuffer());

    // Decrypt and verify zero password hashes, sessions, or secrets inside backup payload (D205 / AC-H09)
    const zipBytes = await decryptBackupArchive(encBytes, BACKUP_KEY);
    const files = unpackStoreZip(zipBytes);
    const dataText = new TextDecoder().decode(files.get("data.json"));
    const parsedData = JSON.parse(dataText) as { tables: Record<string, unknown> };
    expect(parsedData.tables.owner_auth).toBeUndefined();
    expect(parsedData.tables.sessions).toBeUndefined();
    expect(parsedData.tables.auth_grants).toBeUndefined();
    expect(parsedData.tables.outbox_events).toBeUndefined();
    expect(dataText).not.toContain("pbkdf2-sha256");
    expect(dataText).not.toContain(BOT_TOKEN);
    expect(dataText).not.toContain(WEBHOOK_SECRET);
    expect(dataText).not.toContain(BACKUP_KEY);
    expect(dataText).toContain("cmd_bkp_unique_key");

    // Failed Telegram DM backup delivery MUST NOT mark delivery_status = 'sent' (D208)
    const bindCode = await createAdminBindCode({ db: cfgEnv.DB, requestId: "req_bc" });
    const okTr: TelegramTransport = {
      async callMethod() {
        return { httpStatus: 200, json: { ok: true, result: { message_id: 1 } } };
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
            text: `/bind ${bindCode.code}`,
          },
        }),
      }),
      env: cfgEnv,
      transport: okTr,
    });

    const failSendTr: TelegramTransport = {
      async callMethod() {
        return { httpStatus: 500, json: { ok: false, error_code: 500, description: "Telegram Down" } };
      },
    };
    const dmFail = await sendEncryptedBackupToAdminDm({
      db: cfgEnv.DB,
      env: cfgEnv,
      backupKind: "auto_telegram_dm",
      transport: failSendTr,
      requestId: "req_dm_fail",
    });
    expect(dmFail.ok).toBe(false);
    const modStat = await readBackupModuleStatus(cfgEnv.DB, cfgEnv);
    expect(modStat.backups[0]?.deliveryStatus).toBe("failed");

    // Preview via HTTP
    const b64 = bytesToBase64(encBytes);
    const prevResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/restore/preview", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          "X-CSRF-Token": csrf,
        },
        body: JSON.stringify({ backupBase64: b64 }),
      }),
      cfgEnv,
    );
    expect(prevResp.status).toBe(200);
    const preview = ((await prevResp.json()) as ApiSuccess<RestorePreviewResult>).data;
    expect(preview.counts.subscriptions).toBe(1);
    expect(preview.accountBalanceSums[0]?.ledgerSumMinor).toBe(5000);

    // Mid-restore failure keeps original data intact, sets restore_state='failed', and maintains lock (AC-H06 / AC-H09)
    const withoutCheckpoint = await commitEncryptedRestore({
      db: cfgEnv.DB, env: cfgEnv, encryptedBytes: encBytes, currentPassword: OWNER_PASSWORD,
      confirmed: true, requestId: "no-checkpoint",
    });
    expect(withoutCheckpoint.ok).toBe(false);
    const checkpointBackupId = await prepareRestoreCheckpoint(cfgEnv);
    const failRestore = await commitEncryptedRestore({
      checkpointBackupId,
      db: cfgEnv.DB,
      env: cfgEnv,
      encryptedBytes: encBytes,
      currentPassword: OWNER_PASSWORD,
      confirmed: true,
      requestId: "req_mid_fail",
      __injectMidRestoreFailure: true,
    });
    expect(failRestore.ok).toBe(false);

    const afterFailStatus = await readBackupModuleStatus(cfgEnv.DB, cfgEnv);
    expect(afterFailStatus.restoreState).toBe("failed");
    const instFail = await readInstallationState(cfgEnv.DB);
    expect(instFail.installation?.maintenanceMode).toBe(true);
    expect(instFail.installation?.automationPaused).toBe(true);
    // Original subscription untouched (zero partial wipe!)
    const subStillThere = await cfgEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM subscriptions`,
    ).first<{ cnt: number }>();
    expect(subStillThere?.cnt).toBe(1);

    // Clean restore succeeds on valid retry -> bumps epoch, clears outbox, stays in maintenance
    const okRestoreResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/restore/commit", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          "X-CSRF-Token": csrf,
        },
        body: JSON.stringify({
          backupBase64: b64,
          checkpointBackupId,
          currentPassword: OWNER_PASSWORD,
          confirmed: true,
        }),
      }),
      cfgEnv,
    );
    expect(okRestoreResp.status).toBe(200);
    const okRes = ((await okRestoreResp.json()) as ApiSuccess<RestoreCommitResult>).data;
    expect(okRes.newEpoch).toBeGreaterThan(okRes.previousEpoch);
    expect(okRes.maintenanceMode).toBe(true);
    expect(okRes.automationPaused).toBe(true);

    const statusResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/backups", {
        headers: { Cookie: cookie },
      }),
      cfgEnv,
    );
    const statusData = ((await statusResp.json()) as ApiSuccess<BackupModuleStatusData>).data;
    expect(statusData.restoreState).toBe("normal");
  });

  it("AC-H06 / AC-H09: restores into a fresh instance, bumps epoch invalidating old Telegram buttons, replays zero historical notifications, and preserves idempotency receipts", async () => {
    // 1) Create snapshot on instance 1
    const inst1 = await setupAuth();
    const acc = await createAccount({
      db: inst1.env.DB,
      name: "Migrated Wallet",
      accountKind: "wallet",
      currencyCode: "CNY",
      balanceEnabled: true,
      initialBalanceMinor: 8000,
      requestId: "req_a1",
    });
    const sub = await createSubscription({
      db: inst1.env.DB,
      name: "Migrated Sub",
      businessType: "personal",
      billingMode: "one_time",
      amountMinor: 3000,
      currencyCode: "CNY",
      anchorDate: "2026-12-15",
      defaultAccountId: acc.ok ? acc.accountId : null,
      requestId: "req_s1",
    });
    if (!acc.ok || !sub.ok) throw new Error("Setup 1 failed");
    await issueDueBills({ db: inst1.env.DB, asOfDate: "2026-12-15", requestId: "req_i1" });
    const bill = await inst1.env.DB.prepare(`SELECT id FROM bills LIMIT 1`).first<{ id: string }>();
    if (!bill) throw new Error("Missing bill");
    await recordBillPayment({
      db: inst1.env.DB,
      billId: bill.id,
      billMinor: 3000,
      source: "manual_verified",
      accountId: acc.accountId,
      commandKey: "cmd_pre_backup_paid",
      requestId: "req_p1",
    });

    const snap = await createEncryptedBackupSnapshot({
      db: inst1.env.DB,
      env: inst1.env,
      backupKind: "manual_download",
      requestId: "req_snap",
    });
    if (!snap.ok) throw new Error(snap.message);
    const exportedBytes = snap.encryptedBytes;

    // 2) Wipe local D1 cleanly to simulate a brand new Cloudflare instance initialized fresh
    await reset();
    const inst2 = await setupAuth();

    // Create an epoch-1 callback token on inst2 prior to restore
    const oldToken = await issueCallbackToken({
      db: inst2.env.DB,
      action: "pay_bill",
      targetKind: "bill",
      targetId: bill.id,
      runtimeEpoch: 1,
    });

    const restoreRes = await commitEncryptedRestore({
      checkpointBackupId: await prepareRestoreCheckpoint(inst2.env),
      db: inst2.env.DB,
      env: inst2.env,
      encryptedBytes: exportedBytes,
      currentPassword: OWNER_PASSWORD,
      confirmed: true,
      requestId: "req_restore_fresh",
    });
    expect(restoreRes.ok).toBe(true);
    if (!restoreRes.ok) throw new Error(restoreRes.message);
    expect(restoreRes.result.newEpoch).toBe(2);

    // Restored wallet balance equals 5000 (8000 - 3000) & zero outbox events replayed
    const accounts = await listAccounts(inst2.env.DB);
    expect(accounts[0]?.currentBalanceMinor).toBe(5000);
    const outboxCount = await inst2.env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM outbox_events`,
    ).first<{ cnt: number }>();
    expect(outboxCount?.cnt).toBe(0);

    // Replaying historical command_key after restore is blocked/replayed without double payment!
    const dupPay = await recordBillPayment({
      db: inst2.env.DB,
      billId: bill.id,
      billMinor: 3000,
      source: "manual_verified",
      accountId: acc.accountId,
      commandKey: "cmd_pre_backup_paid",
      requestId: "req_dup_after_restore",
    });
    expect(dupPay.ok).toBe(true);
    if (dupPay.ok) expect(dupPay.replayed).toBe(true);

    // Exit maintenance mode explicitly & verify old-epoch button is rejected immediately (AC-H06)
    await inst2.env.DB.prepare(`UPDATE installation SET maintenance_mode = 0 WHERE id = 1`).run();
    const cbAfterRestore = await handleTelegramWebhookRequest({
      request: new Request("https://nexsub.local/telegram/webhook", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Bot-Api-Secret-Token": WEBHOOK_SECRET,
        },
        body: JSON.stringify({
          update_id: 500,
          callback_query: {
            id: "cb_old_epoch",
            from: { id: 123456, is_bot: false, first_name: "Old" },
            message: { message_id: 1, date: 1700000000, chat: { id: -1001, type: "supergroup" } },
            data: oldToken,
          },
        }),
      }),
      env: inst2.env,
      transport: {
        async callMethod() {
          return { httpStatus: 200, json: { ok: true, result: true } };
        },
      },
    });
    expect(cbAfterRestore.code).toBe("CB_NOT_FOUND");
  });

  it("P0 regression: previews and restores backups containing voided bills and channel-bound QR assets without FK/invariant failures", async () => {
    const inst = await setupAuth();
    const ch = await createChannel({
      db: inst.env.DB,
      name: "Alipay Channel",
      kind: "alipay",
      requestId: "req_ch_p0",
    });
    if (!ch.ok) throw new Error(ch.message);

    const qr = await createQrAsset({
      db: inst.env.DB,
      channelId: ch.channelId,
      label: "Channel Bound QR",
      contentType: "image/png",
      imageBase64:
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      requestId: "req_qr_p0",
    });
    if (!qr.ok) throw new Error(qr.message);

    const sub = await createSubscription({
      db: inst.env.DB,
      name: "Voided Bill Sub",
      businessType: "personal",
      billingMode: "one_time",
      amountMinor: 4500,
      currencyCode: "CNY",
      anchorDate: "2026-06-01",
      requestId: "req_sub_p0",
    });
    if (!sub.ok) throw new Error(sub.message);

    await issueDueBills({ db: inst.env.DB, asOfDate: "2026-06-01", requestId: "req_iss_p0" });
    const bill = await inst.env.DB.prepare(
      `SELECT id FROM bills WHERE subject_id = ? LIMIT 1`,
    )
      .bind(sub.subscriptionId)
      .first<{ id: string }>();
    if (!bill) throw new Error("Missing bill");

    const voidRes = await voidBill({
      db: inst.env.DB,
      billId: bill.id,
      reason: "Test void before backup",
      commandKey: "cmd_void_p0",
      requestId: "req_void_p0",
    });
    expect(voidRes.ok).toBe(true);

    const snap = await createEncryptedBackupSnapshot({
      db: inst.env.DB,
      env: inst.env,
      backupKind: "manual_download",
      requestId: "req_snap_p0",
    });
    expect(snap.ok).toBe(true);
    if (!snap.ok) throw new Error(snap.message);

    const preview = await previewEncryptedRestore({
      encryptedBytes: snap.encryptedBytes,
      env: inst.env,
    });
    expect(preview.ok).toBe(true);
    if (preview.ok) {
      expect(preview.preview.billTotalsByCurrency).toHaveLength(0);
    }

    // Commit restore over existing instance that still has the channel-bound qr_assets row
    const restore = await commitEncryptedRestore({
      checkpointBackupId: await prepareRestoreCheckpoint(inst.env),
      db: inst.env.DB,
      env: inst.env,
      encryptedBytes: snap.encryptedBytes,
      currentPassword: OWNER_PASSWORD,
      confirmed: true,
      requestId: "req_restore_p0",
    });
    expect(restore.ok).toBe(true);
    if (restore.ok) {
      expect(restore.result.newEpoch).toBe(2);
    }
  });

  it("D294: supports passwordless .zip backup/restore, arbitrary short passphrase .nxbk, and clearing backup/restore logs", async () => {
    const inst = await setupAuth();
    const envWithoutBackupKey: TestEnv = {
      ...inst.env,
      BACKUP_ENCRYPTION_KEY: undefined,
    };

    // 1. Export plain .zip backup when no passphrase and no BACKUP_ENCRYPTION_KEY
    const plainSnap = await createEncryptedBackupSnapshot({
      db: envWithoutBackupKey.DB,
      env: envWithoutBackupKey,
      backupKind: "manual_download",
      keyPassphrase: "",
      requestId: "req_plain_snap",
    });
    expect(plainSnap.ok).toBe(true);
    if (!plainSnap.ok) throw new Error(plainSnap.message);
    expect(plainSnap.encrypted).toBe(false);
    expect(plainSnap.filename.endsWith(".zip")).toBe(true);

    // Preview plain .zip without password
    const plainPreview = await previewEncryptedRestore({
      encryptedBytes: plainSnap.encryptedBytes,
      env: envWithoutBackupKey,
    });
    if (!plainPreview.ok) throw new Error(`plainPreview failed: ${plainPreview.message}`);
    expect(plainPreview.preview.encrypted).toBe(false);

    // Commit restore from plain .zip without password
    const plainRestore = await commitEncryptedRestore({
      checkpointBackupId: await prepareRestoreCheckpoint(envWithoutBackupKey),
      db: envWithoutBackupKey.DB,
      env: envWithoutBackupKey,
      encryptedBytes: plainSnap.encryptedBytes,
      currentPassword: OWNER_PASSWORD,
      confirmed: true,
      requestId: "req_plain_restore",
    });
    if (!plainRestore.ok) throw new Error(`plainRestore failed: ${plainRestore.message}`);

    // Exit maintenance mode so log clear endpoint is allowed
    await envWithoutBackupKey.DB.prepare(
      `UPDATE installation SET maintenance_mode = 0 WHERE id = 1`,
    ).run();

    // 2. Export encrypted .nxbk with arbitrary short passphrase ("123")
    const shortSnap = await createEncryptedBackupSnapshot({
      db: envWithoutBackupKey.DB,
      env: envWithoutBackupKey,
      backupKind: "manual_download",
      keyPassphrase: "123",
      requestId: "req_short_snap",
    });
    if (!shortSnap.ok) throw new Error(`shortSnap failed: ${shortSnap.message}`);
    expect(shortSnap.encrypted).toBe(true);
    expect(shortSnap.filename.endsWith(".nxbk")).toBe(true);

    // Preview encrypted .nxbk without passphrase -> BAD_INPUT asking for password
    const missingPassPreview = await previewEncryptedRestore({
      encryptedBytes: shortSnap.encryptedBytes,
      env: envWithoutBackupKey,
    });
    expect(missingPassPreview.ok).toBe(false);
    if (!missingPassPreview.ok) {
      expect(missingPassPreview.code).toBe("BAD_INPUT");
    }

    // Preview encrypted .nxbk with "123" -> succeeds
    const shortPreview = await previewEncryptedRestore({
      encryptedBytes: shortSnap.encryptedBytes,
      env: envWithoutBackupKey,
      keyPassphrase: "123",
    });
    if (!shortPreview.ok) throw new Error(`shortPreview failed: ${shortPreview.message}`);
    expect(shortPreview.preview.encrypted).toBe(true);

    // 3. Clear backup & restore process logs via DELETE /api/v1/backups/logs
    const beforeClear = await readBackupModuleStatus(envWithoutBackupKey.DB, envWithoutBackupKey);
    expect(beforeClear.backups.length).toBeGreaterThan(0);
    expect(beforeClear.restores.length).toBeGreaterThan(0);

    const clearResp = await inst.app.fetch(
      new Request("https://nexsub.local/api/v1/backups/logs", {
        method: "DELETE",
        headers: {
          Cookie: inst.cookie,
          "X-CSRF-Token": inst.csrf,
        },
      }),
      envWithoutBackupKey,
    );
    expect(clearResp.status).toBe(200);
    const clearBody = (await clearResp.json()) as ApiSuccess<{
      deletedBackups: number;
      deletedRestores: number;
    }>;
    expect(clearBody.data.deletedBackups).toBe(beforeClear.backups.length);
    expect(clearBody.data.deletedRestores).toBe(beforeClear.restores.length);

    const afterClear = await readBackupModuleStatus(envWithoutBackupKey.DB, envWithoutBackupKey);
    expect(afterClear.backups).toHaveLength(0);
    expect(afterClear.restores).toHaveLength(0);
  });

  it("D295: factory resets all business data and Telegram config while preserving owner auth/session and re-seeding defaults", async () => {
    const inst = await setupAuth();
    const headers = {
      "Content-Type": "application/json",
      Cookie: inst.cookie,
      "X-CSRF-Token": inst.csrf,
    };

    // Seed some business data + QR + telegram_bot_secrets
    const sub = await createSubscription({
      db: inst.env.DB,
      name: "To Be Wiped Sub",
      businessType: "personal",
      billingMode: "one_time",
      amountMinor: 2500,
      currencyCode: "CNY",
      anchorDate: "2026-07-01",
      requestId: "req_reset_sub",
    });
    if (!sub.ok) throw new Error(sub.message);

    await createQrAsset({
      db: inst.env.DB,
      label: "To Be Wiped QR",
      contentType: "image/png",
      imageBase64:
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      requestId: "req_reset_qr",
    });

    await inst.env.DB.prepare(
      `UPDATE telegram_bot_secrets
       SET bot_token_enc = 'enc_tok', bot_token_hint = '123...456', webhook_secret_enc = 'enc_sec', updated_at = '2026-12-19T00:00:00Z'
       WHERE id = 1`,
    ).run();

    // Unconfirmed -> 400
    const badConfirm = await inst.app.fetch(
      new Request("https://nexsub.local/api/v1/system/reset", {
        method: "POST",
        headers,
        body: JSON.stringify({ currentPassword: OWNER_PASSWORD, confirmed: false }),
      }),
      inst.env,
    );
    expect(badConfirm.status).toBe(400);

    // Wrong password -> 401
    const badPwd = await inst.app.fetch(
      new Request("https://nexsub.local/api/v1/system/reset", {
        method: "POST",
        headers,
        body: JSON.stringify({ currentPassword: "WrongPassword#123", confirmed: true }),
      }),
      inst.env,
    );
    expect(badPwd.status).toBe(401);

    // Valid factory reset -> 200
    const resetResp = await inst.app.fetch(
      new Request("https://nexsub.local/api/v1/system/reset", {
        method: "POST",
        headers,
        body: JSON.stringify({ currentPassword: OWNER_PASSWORD, confirmed: true }),
      }),
      inst.env,
    );
    expect(resetResp.status).toBe(200);
    const resetBody = (await resetResp.json()) as ApiSuccess<{
      reset: boolean;
      previousEpoch: number;
      newEpoch: number;
    }>;
    expect(resetBody.data.reset).toBe(true);
    expect(resetBody.data.newEpoch).toBe(resetBody.data.previousEpoch + 1);

    // Business tables & TG secrets wiped, builtin reference data re-seeded
    const [subCnt, qrCnt, tgSecRow, curCnt] = await Promise.all([
      inst.env.DB.prepare(`SELECT COUNT(*) AS cnt FROM subscriptions`).first<{ cnt: number }>(),
      inst.env.DB.prepare(`SELECT COUNT(*) AS cnt FROM qr_assets`).first<{ cnt: number }>(),
      inst.env.DB.prepare(
        `SELECT bot_token_enc, webhook_secret_enc FROM telegram_bot_secrets WHERE id = 1`,
      ).first<{ bot_token_enc: string | null; webhook_secret_enc: string | null }>(),
      inst.env.DB.prepare(`SELECT COUNT(*) AS cnt FROM reference_currencies`).first<{ cnt: number }>(),
    ]);
    expect(subCnt?.cnt).toBe(0);
    expect(qrCnt?.cnt).toBe(0);
    expect(tgSecRow?.bot_token_enc).toBeNull();
    expect(tgSecRow?.webhook_secret_enc).toBeNull();
    expect(curCnt?.cnt).toBeGreaterThanOrEqual(10);

    // Existing owner session remains valid after reset
    const sessResp = await inst.app.fetch(
      new Request("https://nexsub.local/api/v1/auth/session", {
        headers: { Cookie: inst.cookie },
      }),
      inst.env,
    );
    expect(sessResp.status).toBe(200);
    const sessBody = (await sessResp.json()) as ApiSuccess<SessionStatusData>;
    expect(sessBody.data.authenticated).toBe(true);
  });

  it("REV-001: blocks replace-restore when pre-restore checkpoint fails restore validation or data mutates after checkpoint", async () => {
    const inst = await setupAuth();

    // 1) Export an earlier valid empty-DB backup
    const oldBackup = await createEncryptedBackupSnapshot({
      db: inst.env.DB,
      env: inst.env,
      backupKind: "manual_download",
      requestId: "req_rev001_old",
    });
    if (!oldBackup.ok) throw new Error(oldBackup.message);

    // 2) Create new subscription, bill (3000), and payment (1000)
    const sub = await createSubscription({
      db: inst.env.DB,
      name: "REV-001 Live Sub",
      businessType: "personal",
      billingMode: "one_time",
      amountMinor: 3000,
      currencyCode: "CNY",
      anchorDate: "2026-12-01",
      requestId: "req_rev001_sub",
    });
    if (!sub.ok) throw new Error(sub.message);
    await issueDueBills({ db: inst.env.DB, asOfDate: "2026-12-01", requestId: "req_rev001_issue" });
    const bill = await inst.env.DB.prepare(`SELECT id FROM bills LIMIT 1`).first<{ id: string }>();
    if (!bill) throw new Error("Missing bill");
    const pay = await recordBillPayment({
      db: inst.env.DB,
      billId: bill.id,
      billMinor: 1000,
      source: "manual_verified",
      commandKey: "cmd_rev001_pay",
      requestId: "req_rev001_pay",
    });
    expect(pay.ok).toBe(true);

    // 3) Synthesize historical inconsistency (bill projection net=0, remaining=3000 while settlement=1000)
    await inst.env.DB.prepare(
      `UPDATE bills SET net_settled_minor = 0, remaining_minor = 3000 WHERE id = ?`,
    )
      .bind(bill.id)
      .run();

    // 4) Enter maintenance mode and export pre-restore checkpoint (raw diagnostic export allowed)
    await inst.env.DB.prepare(
      `UPDATE installation SET maintenance_mode = 1, automation_paused = 1, updated_at = ? WHERE id = 1`,
    )
      .bind(new Date().toISOString())
      .run();
    const badCheckpoint = await createEncryptedBackupSnapshot({
      db: inst.env.DB,
      env: inst.env,
      backupKind: "manual_download",
      requestId: "req_rev001_bad_cp",
    });
    expect(badCheckpoint.ok).toBe(true);
    if (!badCheckpoint.ok) throw new Error(badCheckpoint.message);

    // Previewing this diagnostic export must fail validation
    const previewBad = await previewEncryptedRestore({
      encryptedBytes: badCheckpoint.encryptedBytes,
      env: inst.env,
    });
    expect(previewBad.ok).toBe(false);

    // 5) Attempting to authorize overwrite restore with the unrecoverable checkpoint MUST be rejected
    const blockedRestore = await commitEncryptedRestore({
      db: inst.env.DB,
      env: inst.env,
      encryptedBytes: oldBackup.encryptedBytes,
      currentPassword: OWNER_PASSWORD,
      confirmed: true,
      checkpointBackupId: badCheckpoint.backupId,
      requestId: "req_rev001_commit_blocked",
    });
    expect(blockedRestore.ok).toBe(false);

    // Existing subscription must remain intact
    const subCnt = await inst.env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM subscriptions`,
    ).first<{ cnt: number }>();
    expect(subCnt?.cnt).toBe(1);

    // 6) Repair synthetic inconsistency -> fresh checkpoint succeeds & validates -> but if data mutates after checkpoint, restore is blocked
    await inst.env.DB.prepare(
      `UPDATE bills SET net_settled_minor = 1000, remaining_minor = 2000 WHERE id = ?`,
    )
      .bind(bill.id)
      .run();
    const goodCheckpoint = await createEncryptedBackupSnapshot({
      db: inst.env.DB,
      env: inst.env,
      backupKind: "manual_download",
      requestId: "req_rev001_good_cp",
    });
    expect(goodCheckpoint.ok).toBe(true);
    if (!goodCheckpoint.ok) throw new Error(goodCheckpoint.message);

    // Mutate data after checkpoint was validated
    await inst.env.DB.prepare(`UPDATE subscriptions SET name = 'Mutated After Checkpoint' WHERE id = ?`)
      .bind(sub.subscriptionId)
      .run();
    const staleRestore = await commitEncryptedRestore({
      db: inst.env.DB,
      env: inst.env,
      encryptedBytes: oldBackup.encryptedBytes,
      currentPassword: OWNER_PASSWORD,
      confirmed: true,
      checkpointBackupId: goodCheckpoint.backupId,
      requestId: "req_rev001_stale_cp",
    });
    expect(staleRestore.ok).toBe(false);

    // Fresh checkpoint after final state allows clean restore
    const freshCheckpoint = await createEncryptedBackupSnapshot({
      db: inst.env.DB,
      env: inst.env,
      backupKind: "manual_download",
      requestId: "req_rev001_fresh_cp",
    });
    if (!freshCheckpoint.ok) throw new Error(freshCheckpoint.message);
    const okRestore = await commitEncryptedRestore({
      db: inst.env.DB,
      env: inst.env,
      encryptedBytes: oldBackup.encryptedBytes,
      currentPassword: OWNER_PASSWORD,
      confirmed: true,
      checkpointBackupId: freshCheckpoint.backupId,
      requestId: "req_rev001_ok",
    });
    expect(okRestore.ok).toBe(true);
  });

  it("REV-004: rejects malformed backup rows/missing tables without getting stuck in restoring state and allows safe retry", async () => {
    const inst = await setupAuth();
    const sub = await createSubscription({
      db: inst.env.DB,
      name: "REV-004 Intact Sub",
      businessType: "personal",
      billingMode: "one_time",
      amountMinor: 1500,
      currencyCode: "CNY",
      anchorDate: "2026-12-01",
      requestId: "req_rev004_sub",
    });
    if (!sub.ok) throw new Error(sub.message);

    // Take a valid baseline backup
    const validSnap = await createEncryptedBackupSnapshot({
      db: inst.env.DB,
      env: inst.env,
      backupKind: "manual_download",
      requestId: "req_rev004_valid",
    });
    if (!validSnap.ok) throw new Error(validSnap.message);

    // Helper to build a tampered-yet-checksum-valid backup archive
    const encoder = new TextEncoder();
    const buildCustomArchive = async (
      mutateTables: (tables: Record<string, unknown>) => void,
    ): Promise<Uint8Array> => {
      const zip = await decryptBackupArchive(validSnap.encryptedBytes, BACKUP_KEY);
      const files = unpackStoreZip(zip);
      const dataObj = JSON.parse(new TextDecoder().decode(files.get("data.json"))) as {
        tables: Record<string, unknown>;
      };
      const qrBytes = files.get("qr_assets.json")!;
      mutateTables(dataObj.tables);
      const dataBytes = encoder.encode(JSON.stringify(dataObj));
      const [dataHash, qrHash] = await Promise.all([
        sha256BytesHex(dataBytes),
        sha256BytesHex(qrBytes),
      ]);
      const counts: Record<string, number> = {};
      for (const [k, v] of Object.entries(dataObj.tables)) {
        if (Array.isArray(v)) counts[k] = v.length;
      }
      counts.qr_assets = (JSON.parse(new TextDecoder().decode(qrBytes)) as unknown[]).length;
      const manifest = {
        format: BACKUP_FORMAT_ID,
        formatVersion: BACKUP_FORMAT_VERSION,
        schemaVersion: validSnap.manifest.schemaVersion,
        runtimeEpoch: validSnap.manifest.runtimeEpoch,
        snapshotAt: validSnap.manifest.snapshotAt,
        counts,
        fileChecksums: {
          "data.json": dataHash,
          "qr_assets.json": qrHash,
        },
      };
      const manifestBytes = encoder.encode(JSON.stringify(manifest));
      const repacked = packStoreZip([
        { name: "manifest.json", bytes: manifestBytes },
        { name: "data.json", bytes: dataBytes },
        { name: "qr_assets.json", bytes: qrBytes },
      ]);
      return encryptBackupArchive(repacked, BACKUP_KEY);
    };

    const checkpointId = await prepareRestoreCheckpoint(inst.env);

    // Case 1: Empty object row `{}` (previously threw outside try/catch and stuck restore_state='restoring')
    const emptyRowArchive = await buildCustomArchive((tables) => {
      tables.members = [{}];
    });
    const resEmpty = await commitEncryptedRestore({
      db: inst.env.DB,
      env: inst.env,
      encryptedBytes: emptyRowArchive,
      currentPassword: OWNER_PASSWORD,
      confirmed: true,
      checkpointBackupId: checkpointId,
      requestId: "req_rev004_empty",
    });
    expect(resEmpty.ok).toBe(false);
    const statusAfterEmpty = await readBackupModuleStatus(inst.env.DB, inst.env);
    expect(statusAfterEmpty.restoreState).not.toBe("restoring");

    // Case 2: Missing required table
    const missingTableArchive = await buildCustomArchive((tables) => {
      delete tables.subscriptions;
    });
    const resMissing = await commitEncryptedRestore({
      db: inst.env.DB,
      env: inst.env,
      encryptedBytes: missingTableArchive,
      currentPassword: OWNER_PASSWORD,
      confirmed: true,
      checkpointBackupId: checkpointId,
      requestId: "req_rev004_missing",
    });
    expect(resMissing.ok).toBe(false);
    const statusAfterMissing = await readBackupModuleStatus(inst.env.DB, inst.env);
    expect(statusAfterMissing.restoreState).not.toBe("restoring");

    // Case 3: Incomplete columns (missing NOT NULL display_name)
    const badColArchive = await buildCustomArchive((tables) => {
      tables.members = [{ id: "mem_incomplete" }];
    });
    const resBadCol = await commitEncryptedRestore({
      db: inst.env.DB,
      env: inst.env,
      encryptedBytes: badColArchive,
      currentPassword: OWNER_PASSWORD,
      confirmed: true,
      checkpointBackupId: checkpointId,
      requestId: "req_rev004_badcol",
    });
    expect(resBadCol.ok).toBe(false);
    const statusAfterBadCol = await readBackupModuleStatus(inst.env.DB, inst.env);
    expect(statusAfterBadCol.restoreState).not.toBe("restoring");

    // Original data intact & safe retry with valid backup succeeds!
    const subCnt = await inst.env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM subscriptions`,
    ).first<{ cnt: number }>();
    expect(subCnt?.cnt).toBe(1);

    const retryOk = await commitEncryptedRestore({
      db: inst.env.DB,
      env: inst.env,
      encryptedBytes: validSnap.encryptedBytes,
      currentPassword: OWNER_PASSWORD,
      confirmed: true,
      checkpointBackupId: checkpointId,
      requestId: "req_rev004_retry_ok",
    });
    expect(retryOk.ok).toBe(true);
  });
});
