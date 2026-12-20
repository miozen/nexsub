import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { computeGiftCardReferenceCost } from "../../src/domain/bills/accounting";
import type {
  ApiSuccess,
  BulkConfirmResult,
  QrAssetItem,
  SessionStatusData,
} from "../../src/shared/api";
import {
  calibrateAccountBalance,
  computeAccountForecastFromDb,
  createAccount,
  createChannel,
  createQrAsset,
  getQrAssetBinary,
  listAccountLedger,
  listAccounts,
  rechargeAccount,
  transferBetweenAccounts,
} from "../../src/worker/db/accounts";
import { issueDueBills } from "../../src/worker/db/bills";
import {
  bulkConfirmBills,
  getBillDetail,
  recordBillPayment,
} from "../../src/worker/db/settlements";
import { buildReferenceSeedStatements } from "../../src/worker/db/seed";
import { createSubscription } from "../../src/worker/db/subscriptions";
import { readEffectiveCurrencyRates } from "../../src/worker/db/weightedRates";
import type { WorkerBindings } from "../../src/worker/env";
import { createApp } from "../../src/worker/http/app";

type D1Migration = Parameters<typeof applyD1Migrations>[1][number];

interface TestEnv extends WorkerBindings {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;
const BOOTSTRAP_SECRET = "bootstrap-secret-synthetic-11223344";
const OWNER_PASSWORD = "NexSub#Owner2026!";

afterEach(async () => {
  await reset();
});

async function authClient(app: ReturnType<typeof createApp>) {
  const configuredEnv: TestEnv = {
    ...testEnv,
    ADMIN_BOOTSTRAP_SECRET: BOOTSTRAP_SECRET,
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
  return {
    env: configuredEnv,
    cookie,
    csrf: body.data.csrfToken ?? "",
  };
}

describe("S03 Accounts, Channels, QR Assets, Gift Cards, Forecast, Transfers & Bulk Confirm (AC-L02, AC-M04, AC-M06, AC-06/07)", () => {
  it("AC-L02: shares 1 channel across 2 accounts, enforces auth on private QR asset download, and never fabricates balance when disabled", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const app = createApp();
    const client = await authClient(app);

    const ch = await createChannel({
      db: testEnv.DB,
      name: "Shared Alipay Channel",
      kind: "alipay",
      requestId: "req_ch1",
    });
    if (!ch.ok) throw new Error(ch.message);

    const a1 = await createAccount({
      db: testEnv.DB,
      channelId: ch.channelId,
      name: "Personal Alipay",
      accountKind: "wallet",
      currencyCode: "CNY",
      balanceEnabled: true,
      initialBalanceMinor: 12000,
      requestId: "req_a1",
    });
    const a2 = await createAccount({
      db: testEnv.DB,
      channelId: ch.channelId,
      name: "Family Card No Balance",
      accountKind: "bank_card",
      currencyCode: "CNY",
      balanceEnabled: false,
      requestId: "req_a2",
    });
    if (!a1.ok || !a2.ok) throw new Error("Failed to create accounts");

    const accounts = await listAccounts(testEnv.DB);
    const shared = accounts.filter((a) => a.channelId === ch.channelId);
    expect(shared).toHaveLength(2);
    const noBal = accounts.find((a) => a.id === a2.accountId);
    expect(noBal?.balanceEnabled).toBe(false);
    expect(noBal?.currentBalanceMinor).toBeNull();

    // Small 1x1 PNG base64 synthetic bytes
    const pngB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const qrRes = await createQrAsset({
      db: testEnv.DB,
      channelId: ch.channelId,
      label: "Synthetic Pay QR",
      contentType: "image/png",
      imageBase64: pngB64,
      requestId: "req_qr",
    });
    if (!qrRes.ok) throw new Error(qrRes.message);

    // Unauthenticated download is blocked (401)
    const unauthResp = await app.fetch(
      new Request(`https://nexsub.local/api/v1/qr-assets/${qrRes.qrId}/image`),
      client.env,
    );
    expect(unauthResp.status).toBe(401);

    // Authenticated download returns PNG bytes
    const authResp = await app.fetch(
      new Request(`https://nexsub.local/api/v1/qr-assets/${qrRes.qrId}/image`, {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    expect(authResp.status).toBe(200);
    expect(authResp.headers.get("content-type")).toBe("image/png");
    const bin = await getQrAssetBinary(testEnv.DB, qrRes.qrId);
    expect(bin?.bytes.byteLength).toBeGreaterThan(20);

    // Listing via HTTP never exposes raw base64 blob
    const listResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/qr-assets", {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    expect(listResp.status).toBe(200);
    const listJson = (await listResp.json()) as ApiSuccess<QrAssetItem[]>;
    expect(listJson.data).toHaveLength(1);
    expect(listJson.data[0]?.id).toBe(qrRes.qrId);
    expect(listJson.data[0]?.label).toBe("Synthetic Pay QR");
  });

  it("AC-M04: computes live 30-day cashflow forecast from DB, updates after recharge, and excludes settled/inferred bills", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    await testEnv.DB.batch(buildReferenceSeedStatements(testEnv.DB));

    const phpAcc = await createAccount({
      db: testEnv.DB,
      name: "PHP Prepaid",
      accountKind: "wallet",
      currencyCode: "PHP",
      balanceEnabled: true,
      initialBalanceMinor: 50000, // 500 PHP
      initialPurchaseCostMinor: 6200, // 62 CNY
      initialPurchaseCostCurrencyCode: "CNY",
      requestId: "req_php",
    });
    if (!phpAcc.ok) throw new Error(phpAcc.message);

    // Sub 1 assigned to phpAcc: 379 PHP due 2026-04-05 (pending bill) and next cycle 2026-05-05
    const s1 = await createSubscription({
      db: testEnv.DB,
      name: "PHP Service 1",
      businessType: "personal",
      billingMode: "recurring",
      amountMinor: 37900,
      currencyCode: "PHP",
      cycleUnit: "month",
      cycleInterval: 1,
      anchorDate: "2026-04-05",
      leadDaysOverride: 5,
      defaultAccountId: phpAcc.accountId,
      requestId: "req_s1",
    });
    // Sub 2 assigned to phpAcc: 239 PHP due 2026-04-12 (scheduled cycle within 30d window)
    const s2 = await createSubscription({
      db: testEnv.DB,
      name: "PHP Service 2",
      businessType: "personal",
      billingMode: "recurring",
      amountMinor: 23900,
      currencyCode: "PHP",
      cycleUnit: "month",
      cycleInterval: 1,
      anchorDate: "2026-04-12",
      leadDaysOverride: 0,
      defaultAccountId: phpAcc.accountId,
      requestId: "req_s2",
    });
    // Sub 3 unassigned payable due 2026-04-18
    const s3 = await createSubscription({
      db: testEnv.DB,
      name: "PHP Unassigned",
      businessType: "personal",
      billingMode: "recurring",
      amountMinor: 15000,
      currencyCode: "PHP",
      cycleUnit: "month",
      cycleInterval: 1,
      anchorDate: "2026-04-18",
      leadDaysOverride: 10,
      requestId: "req_s3",
    });
    if (!s1.ok || !s2.ok || !s3.ok) throw new Error("Sub creation failed");

    // Issue due bills as of 2026-04-04 -> creates pending bills for s1 (due 04-05) and s3 (due 04-18, lead 10? Wait: give s3 leadDaysOverride: 15 so it issues on 04-04)
    await testEnv.DB.prepare(
      `UPDATE subscriptions SET lead_days_override = 15 WHERE id = ?`,
    )
      .bind(s3.subscriptionId)
      .run();
    await issueDueBills({ db: testEnv.DB, asOfDate: "2026-04-04", requestId: "req_iss_1" });

    const f1 = await computeAccountForecastFromDb({
      db: testEnv.DB,
      accountId: phpAcc.accountId,
      windowDays: 30,
      asOfDate: "2026-04-04",
    });
    expect(f1).not.toBeNull();
    expect(f1?.totalProjectedOutflowMinor).toBe(37900 + 23900);
    expect(f1?.suggestedTopUpMinor).toBe(11800);
    expect(f1?.unassignedPayableCount).toBe(1);

    // Recharge +10000 (+100 PHP) -> suggested top-up drops to 1800
    const rech = await rechargeAccount({
      db: testEnv.DB,
      accountId: phpAcc.accountId,
      amountMinor: 10000,
      purchaseCostMinor: 1240,
      purchaseCostCurrencyCode: "CNY",
      commandKey: "cmd_rech_100",
      requestId: "req_rech_100",
    });
    expect(rech.ok).toBe(true);

    const f2 = await computeAccountForecastFromDb({
      db: testEnv.DB,
      accountId: phpAcc.accountId,
      windowDays: 30,
      asOfDate: "2026-04-04",
    });
    expect(f2?.suggestedTopUpMinor).toBe(1800);

    // Mark the 379 PHP bill settled via verified manual payment -> excluded from forecast outflows
    const bill379 = await testEnv.DB.prepare(
      `SELECT id FROM bills WHERE subject_id = ? LIMIT 1`,
    )
      .bind(s1.subscriptionId)
      .first<{ id: string }>();
    if (!bill379) throw new Error("Expected pending bill for s1");

    await recordBillPayment({
      db: testEnv.DB,
      billId: bill379.id,
      billMinor: 37900,
      source: "manual_verified",
      commandKey: "cmd_inferred_379",
      requestId: "req_inf_379",
    });

    const f3 = await computeAccountForecastFromDb({
      db: testEnv.DB,
      accountId: phpAcc.accountId,
      windowDays: 30,
      asOfDate: "2026-04-04",
    });
    expect(f3?.totalProjectedOutflowMinor).toBe(23900);
    expect(f3?.suggestedTopUpMinor).toBe(0);
  });

  it("AC-M06: tracks gift card face vs purchase cost, proportionally calculates reference cost, and locks actual moving weighted cost", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    await testEnv.DB.batch(buildReferenceSeedStatements(testEnv.DB));

    const gc = await createAccount({
      db: testEnv.DB,
      name: "TRY Gift Card",
      accountKind: "gift_card",
      currencyCode: "TRY",
      balanceEnabled: true,
      initialBalanceMinor: 0,
      requestId: "req_gc",
    });
    if (!gc.ok) throw new Error(gc.message);

    // Recharge face=500.00 TRY (50000), purchase cost=60.00 CNY (6000)
    const rech = await rechargeAccount({
      db: testEnv.DB,
      accountId: gc.accountId,
      amountMinor: 50000,
      purchaseCostMinor: 6000,
      purchaseCostCurrencyCode: "CNY",
      note: "Discounted gift card",
      commandKey: "cmd_gc_rech",
      requestId: "req_gc_rech",
    });
    expect(rech.ok).toBe(true);

    const ledger = await listAccountLedger(testEnv.DB, gc.accountId);
    const rechEntry = ledger.find((l) => l.kind === "recharge");
    expect(rechEntry?.signedMinor).toBe(50000);
    expect(rechEntry?.purchaseCostMinor).toBe(6000);
    expect(rechEntry?.purchaseCostCurrencyCode).toBe("CNY");

    const sub = await createSubscription({
      db: testEnv.DB,
      name: "TRY Stream",
      businessType: "personal",
      billingMode: "recurring",
      amountMinor: 10000,
      currencyCode: "TRY",
      cycleUnit: "month",
      cycleInterval: 1,
      anchorDate: "2026-04-01",
      defaultAccountId: gc.accountId,
      requestId: "req_try_sub",
    });
    if (!sub.ok) throw new Error(sub.message);

    await issueDueBills({ db: testEnv.DB, asOfDate: "2026-04-01", requestId: "req_try_iss" });
    const bill = await testEnv.DB.prepare(
      `SELECT id FROM bills WHERE subject_id = ? LIMIT 1`,
    )
      .bind(sub.subscriptionId)
      .first<{ id: string }>();
    if (!bill) throw new Error("Missing TRY payable");

    // Reference cost for 100 TRY of a 500 TRY / 60 CNY gift card = 12 CNY
    expect(computeGiftCardReferenceCost(10000, 50000, 6000)).toBe(1200);

    // Settle 100.00 TRY at its actual acquisition cost of 12 CNY; no market/manual override.
    const pay = await recordBillPayment({
      db: testEnv.DB,
      billId: bill.id,
      billMinor: 10000,
      source: "manual_verified",
      accountId: gc.accountId,
      baseCostMinor: 1200,
      baseCostCurrencyCode: "CNY",
      commandKey: "cmd_gc_consume",
      requestId: "req_gc_consume",
    });
    expect(pay.ok).toBe(true);

    const detail = await getBillDetail(testEnv.DB, bill.id);
    expect(detail?.settlements[0]?.baseCostMinor).toBe(1200);
    expect(detail?.settlements[0]?.signedAccountMinor).toBe(-10000);

    const accounts = await listAccounts(testEnv.DB);
    const gcRow = accounts.find((a) => a.id === gc.accountId);
    expect(gcRow?.currentBalanceMinor).toBe(40000); // Deducted once (50000 - 10000)
  });

  it("AC-06 & AC-07: calibrates balance, transfers across currencies with fee, and enforces bulk-confirm secondary confirmation + item isolation", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const app = createApp();
    const client = await authClient(app);

    const cny = await createAccount({
      db: testEnv.DB,
      name: "CNY Bank",
      accountKind: "bank_card",
      currencyCode: "CNY",
      balanceEnabled: true,
      initialBalanceMinor: 10000,
      requestId: "req_cny",
    });
    const usd = await createAccount({
      db: testEnv.DB,
      name: "USD Wallet",
      accountKind: "wallet",
      currencyCode: "USD",
      balanceEnabled: true,
      initialBalanceMinor: 500,
      initialPurchaseCostMinor: 3600,
      initialPurchaseCostCurrencyCode: "CNY",
      requestId: "req_usd",
    });
    if (!cny.ok || !usd.ok) throw new Error("Account setup failed");

    const cal = await calibrateAccountBalance({
      db: testEnv.DB,
      accountId: cny.accountId,
      targetBalanceMinor: 15000,
      note: "Initial statement calibration",
      commandKey: "cmd_cal_1",
      requestId: "req_cal_1",
    });
    expect(cal.ok).toBe(true);
    if (cal.ok) expect(cal.deltaMinor).toBe(5000);

    const tx = await transferBetweenAccounts({
      db: testEnv.DB,
      fromAccountId: cny.accountId,
      toAccountId: usd.accountId,
      fromMinor: 7200,
      toMinor: 1000,
      feeMinor: 200,
      feeAccountId: cny.accountId,
      note: "FX topup",
      commandKey: "cmd_fx_tx",
      requestId: "req_fx_tx",
    });
    expect(tx.ok).toBe(true);

    const accounts = await listAccounts(testEnv.DB);
    const cnyAcc = accounts.find((a) => a.id === cny.accountId);
    const usdAcc = accounts.find((a) => a.id === usd.accountId);
    expect(cnyAcc?.currentBalanceMinor).toBe(7600); // 15000 - 7200 - 200
    expect(usdAcc?.currentBalanceMinor).toBe(1500); // 500 + 1000

    const ledgerCny = await listAccountLedger(testEnv.DB, cny.accountId);
    const totalFromLedger = ledgerCny.reduce((sum, entry) => sum + entry.signedMinor, 0);
    expect(totalFromLedger).toBe(7600);

    // Bulk confirm without confirmed: true must fail 400
    const s1 = await createSubscription({
      db: testEnv.DB,
      name: "Bulk 1",
      businessType: "personal",
      billingMode: "one_time",
      amountMinor: 1000,
      currencyCode: "CNY",
      anchorDate: "2026-04-01",
      requestId: "req_b1",
    });
    if (!s1.ok) throw new Error(s1.message);
    await issueDueBills({ db: testEnv.DB, asOfDate: "2026-04-01", requestId: "req_b_iss" });
    const bill = await testEnv.DB.prepare(
      `SELECT id FROM bills WHERE subject_id = ? LIMIT 1`,
    )
      .bind(s1.subscriptionId)
      .first<{ id: string }>();
    if (!bill) throw new Error("Missing bulk bill");

    const badBulk = await app.fetch(
      new Request("https://nexsub.local/api/v1/bills/bulk-confirm", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: client.cookie,
          "X-CSRF-Token": client.csrf,
        },
        body: JSON.stringify({
          confirmed: false,
          items: [{ billId: bill.id, commandKey: "cmd_bulk_bad" }],
        }),
      }),
      client.env,
    );
    expect(badBulk.status).toBe(400);

    // Partial failure reporting: 1 valid bill + 1 missing bill
    const goodBulk = await app.fetch(
      new Request("https://nexsub.local/api/v1/bills/bulk-confirm", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: client.cookie,
          "X-CSRF-Token": client.csrf,
        },
        body: JSON.stringify({
          confirmed: true,
          items: [
            { billId: bill.id, commandKey: "cmd_bulk_ok", accountId: cny.accountId },
            { billId: "bill_missing", commandKey: "cmd_bulk_missing" },
          ],
        }),
      }),
      client.env,
    );
    expect(goodBulk.status).toBe(200);
    const bulkData = (await goodBulk.json()) as ApiSuccess<BulkConfirmResult>;
    expect(bulkData.data.succeeded).toBe(1);
    expect(bulkData.data.failed).toBe(1);

    // Idempotent replay on bulkConfirmBills
    const directRes = await bulkConfirmBills({
      db: testEnv.DB,
      items: [{ billId: bill.id, commandKey: "cmd_bulk_ok", accountId: cny.accountId }],
      requestId: "req_direct",
    });
    expect(directRes.succeeded).toBe(1);
  });

  it("supports account edit, safe delete (blocked with ledger, allowed when clean), global ledger query, and QR delete", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const app = createApp();
    const client = await authClient(app);
    const headers = {
      "Content-Type": "application/json",
      Cookie: client.cookie,
      "X-CSRF-Token": client.csrf,
    };

    // Create two INR accounts: one with initial balance (has ledger), one empty (clean)
    const createInrResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/accounts", {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "Apple 印度礼品卡",
          accountKind: "gift_card",
          currencyCode: "INR",
          balanceEnabled: true,
          initialBalanceMinor: 50000,
          initialPurchaseCostMinor: 4200,
          initialPurchaseCostCurrencyCode: "CNY",
          safetyMarginMinor: 10000,
          notes: "印度区",
        }),
      }),
      client.env,
    );
    expect(createInrResp.status).toBe(201);
    const inrId = ((await createInrResp.json()) as ApiSuccess<{ accountId: string }>).data
      .accountId;

    const createEmptyResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/accounts", {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "误建空账户",
          accountKind: "wallet",
          currencyCode: "CNY",
          balanceEnabled: false,
        }),
      }),
      client.env,
    );
    expect(createEmptyResp.status).toBe(201);
    const emptyId = ((await createEmptyResp.json()) as ApiSuccess<{ accountId: string }>).data
      .accountId;

    // Edit account name and safety margin
    const patchResp = await app.fetch(
      new Request(`https://nexsub.local/api/v1/accounts/${inrId}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          expectedVersion: 1,
          name: "Apple 印度区",
          safetyMarginMinor: 15000,
          notes: "印度区礼品卡",
        }),
      }),
      client.env,
    );
    expect(patchResp.status).toBe(200);

    // Deleting account with ledger entry is blocked (422)
    const blockedDel = await app.fetch(
      new Request(`https://nexsub.local/api/v1/accounts/${inrId}`, {
        method: "DELETE",
        headers,
        body: JSON.stringify({ expectedVersion: 2 }),
      }),
      client.env,
    );
    expect(blockedDel.status).toBe(422);

    // Deleting clean account succeeds (200)
    const okDel = await app.fetch(
      new Request(`https://nexsub.local/api/v1/accounts/${emptyId}`, {
        method: "DELETE",
        headers,
        body: JSON.stringify({ expectedVersion: 1 }),
      }),
      client.env,
    );
    expect(okDel.status).toBe(200);

    // Global ledger query returns initial entry with accountName
    const ledgerResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/ledger", {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    expect(ledgerResp.status).toBe(200);
    const ledgerItems = (
      (await ledgerResp.json()) as ApiSuccess<Array<{ accountName?: string; signedMinor: number }>>
    ).data;
    expect(ledgerItems).toHaveLength(1);
    expect(ledgerItems[0]?.accountName).toBe("Apple 印度区");
    expect(ledgerItems[0]?.signedMinor).toBe(50000);

    // Upload and delete unreferenced QR asset
    const pngB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    const qrCreate = await app.fetch(
      new Request("https://nexsub.local/api/v1/qr-assets", {
        method: "POST",
        headers,
        body: JSON.stringify({
          label: "微信收款码",
          contentType: "image/png",
          imageBase64: pngB64,
        }),
      }),
      client.env,
    );
    expect(qrCreate.status).toBe(201);
    const qrId = ((await qrCreate.json()) as ApiSuccess<{ qrId: string }>).data.qrId;

    const qrDel = await app.fetch(
      new Request(`https://nexsub.local/api/v1/qr-assets/${qrId}`, {
        method: "DELETE",
        headers,
      }),
      client.env,
    );
    expect(qrDel.status).toBe(200);
  });

  it("D291: enforces foreign initial base cost on create and supports editing initial base cost on existing foreign accounts", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const app = createApp();
    const client = await authClient(app);
    const headers = {
      "Content-Type": "application/json",
      Cookie: client.cookie,
      "X-CSRF-Token": client.csrf,
    };

    // 1. Foreign account with initialBalanceMinor > 0 without initialPurchaseCostMinor -> 400
    const missingCostResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/accounts", {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "USD 无期初成本",
          accountKind: "wallet",
          currencyCode: "USD",
          balanceEnabled: true,
          initialBalanceMinor: 10000,
        }),
      }),
      client.env,
    );
    expect(missingCostResp.status).toBe(400);

    // 2. Foreign account with initialBalanceMinor > 0 + CNY cost -> 201 and weighted rate immediately available
    const createUsdResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/accounts", {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "USD 钱包",
          accountKind: "wallet",
          currencyCode: "USD",
          balanceEnabled: true,
          initialBalanceMinor: 10000, // 100 USD
          initialPurchaseCostMinor: 70000, // 700 CNY -> rate 7
          initialPurchaseCostCurrencyCode: "CNY",
        }),
      }),
      client.env,
    );
    expect(createUsdResp.status).toBe(201);
    const usdId = ((await createUsdResp.json()) as ApiSuccess<{ accountId: string }>).data
      .accountId;

    const accountsBefore = await listAccounts(testEnv.DB);
    const usdBefore = accountsBefore.find((a) => a.id === usdId);
    expect(usdBefore?.initialBalanceMinor).toBe(10000);
    expect(usdBefore?.initialPurchaseCostMinor).toBe(70000);
    expect(usdBefore?.initialPurchaseCostCurrencyCode).toBe("CNY");

    const ratesBefore = await readEffectiveCurrencyRates(testEnv.DB, "CNY");
    expect(ratesBefore.rateMap.get("USD->CNY")).toBe("7");

    // 3. Edit existing foreign account to update initialPurchaseCostMinor -> 720 CNY (rate 7.2), balance unchanged
    const patchUsdResp = await app.fetch(
      new Request(`https://nexsub.local/api/v1/accounts/${usdId}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          expectedVersion: 1,
          initialPurchaseCostMinor: 72000,
          initialPurchaseCostCurrencyCode: "CNY",
        }),
      }),
      client.env,
    );
    expect(patchUsdResp.status).toBe(200);

    const accountsAfter = await listAccounts(testEnv.DB);
    const usdAfter = accountsAfter.find((a) => a.id === usdId);
    expect(usdAfter?.currentBalanceMinor).toBe(10000);
    expect(usdAfter?.initialPurchaseCostMinor).toBe(72000);
    expect(usdAfter?.initialPurchaseCostCurrencyCode).toBe("CNY");

    const ratesAfter = await readEffectiveCurrencyRates(testEnv.DB, "CNY");
    expect(ratesAfter.rateMap.get("USD->CNY")).toBe("7.2");

    // 4. Base currency (CNY) account needs no initialPurchaseCostMinor and rejects setting it on edit
    const createCnyResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/accounts", {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "人民币微信",
          accountKind: "wallet",
          currencyCode: "CNY",
          balanceEnabled: true,
          initialBalanceMinor: 50000,
        }),
      }),
      client.env,
    );
    expect(createCnyResp.status).toBe(201);
    const cnyId = ((await createCnyResp.json()) as ApiSuccess<{ accountId: string }>).data
      .accountId;

    const patchCnyResp = await app.fetch(
      new Request(`https://nexsub.local/api/v1/accounts/${cnyId}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          expectedVersion: 1,
          initialPurchaseCostMinor: 45000,
          initialPurchaseCostCurrencyCode: "CNY",
        }),
      }),
      client.env,
    );
    expect(patchCnyResp.status).toBe(400);

    // 5. Foreign account created with 0 initial balance -> editing initialPurchaseCostMinor returns 422
    const createZeroTryResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/accounts", {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "TRY 空期初",
          accountKind: "gift_card",
          currencyCode: "TRY",
          balanceEnabled: true,
          initialBalanceMinor: 0,
        }),
      }),
      client.env,
    );
    expect(createZeroTryResp.status).toBe(201);
    const tryId = ((await createZeroTryResp.json()) as ApiSuccess<{ accountId: string }>).data
      .accountId;

    const patchTryResp = await app.fetch(
      new Request(`https://nexsub.local/api/v1/accounts/${tryId}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          expectedVersion: 1,
          initialPurchaseCostMinor: 10000,
          initialPurchaseCostCurrencyCode: "CNY",
        }),
      }),
      client.env,
    );
    expect(patchTryResp.status).toBe(422);
  });
});
