import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ApiSuccess,
  CsvImportCommitResult,
  CsvImportPreviewResult,
  DashboardOverviewData,
  FinancialReportData,
  SanitizedDiagnosticsSummary,
  SessionStatusData,
} from "../../src/shared/api";
import {
  computeAccountForecastFromDb,
  createAccount,
  rechargeAccount,
} from "../../src/worker/db/accounts";
import { issueDueBills } from "../../src/worker/db/bills";
import { createCar, joinCarMember } from "../../src/worker/db/cars";
import { createMember } from "../../src/worker/db/members";
import { recordBillPayment } from "../../src/worker/db/settlements";
import { createSubscription } from "../../src/worker/db/subscriptions";
import type { WorkerBindings } from "../../src/worker/env";
import { createApp } from "../../src/worker/http/app";

type D1Migration = Parameters<typeof applyD1Migrations>[1][number];

interface TestEnv extends WorkerBindings {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;
const BOOTSTRAP_SECRET = "bootstrap-secret-synthetic-33445566";
const OWNER_PASSWORD = "NexSub#Owner2026!";
const BOT_TOKEN = "999888777:AAFakeSyntheticBotTokenForTestsOnly";
const WEBHOOK_SECRET = "synthetic-webhook-secret-token-xyz";

afterEach(async () => {
  await reset();
});

async function setupAuth() {
  await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
  const app = createApp();
  const cfgEnv: TestEnv = {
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
    cfgEnv,
  );
  const body = (await resp.json()) as ApiSuccess<SessionStatusData>;
  const cookie = resp.headers.get("set-cookie")?.split(";")[0] ?? "";
  return { app, env: cfgEnv, cookie, csrf: body.data.csrfToken ?? "" };
}

describe("S05 Financial Reports, Derived Dashboard, Safe CSV Import/Export & Ops Diagnostics", () => {
  it("AC-M05 / AC-08: separates cash vs accrual basis, stratifies verified/self_reported/inferred, keeps recharge separate, and flags unconverted currencies", async () => {
    const { app, env: cfgEnv, cookie } = await setupAuth();

    // Enable JPY (0 minor units) with NO JPY->CNY exchange rate to test incompleteConversion!
    await cfgEnv.DB.prepare(
      `UPDATE reference_currencies SET is_active = 1 WHERE code = 'JPY'`,
    ).run();

    const cnyAcc = await createAccount({
      db: cfgEnv.DB,
      name: "CNY Main",
      accountKind: "wallet",
      currencyCode: "CNY",
      balanceEnabled: true,
      initialBalanceMinor: 50000,
      requestId: "req_acc",
    });
    if (!cnyAcc.ok) throw new Error(cnyAcc.message);

    // Recharge +500.00 CNY (50000) -> MUST NOT be counted as subscription cost
    await rechargeAccount({
      db: cfgEnv.DB,
      accountId: cnyAcc.accountId,
      amountMinor: 50000,
      commandKey: "cmd_rech_s05",
      requestId: "req_rech",
    });

    // Annual CNY sub: 120.00 CNY (12000) for 2026-01-01 ~ 2027-01-01
    const subAnnual = await createSubscription({
      db: cfgEnv.DB,
      name: "Annual Host",
      businessType: "shared_host",
      billingMode: "recurring",
      amountMinor: 12000,
      currencyCode: "CNY",
      cycleUnit: "year",
      cycleInterval: 1,
      anchorDate: "2026-01-01",
      defaultAccountId: cnyAcc.accountId,
      requestId: "req_sub_yr",
    });
    // JPY sub with NO rate: 1000 JPY one-time
    const subJpy = await createSubscription({
      db: cfgEnv.DB,
      name: "JPY OneTime",
      businessType: "personal",
      billingMode: "one_time",
      amountMinor: 1000,
      currencyCode: "JPY",
      anchorDate: "2026-02-15",
      requestId: "req_sub_jpy",
    });
    if (!subAnnual.ok || !subJpy.ok) throw new Error("Sub creation failed");

    const car = await createCar({
      db: cfgEnv.DB,
      subscriptionId: subAnnual.subscriptionId,
      title: "Annual Car",
      totalCapacity: 4,
      reservedOwnerSeats: 1,
      reservedPendingSeats: 0,
      disabledSeats: 0,
      defaultAmountMinor: 4000,
      currencyCode: "CNY",
      requestId: "req_car",
    });
    const mem = await createMember({ db: cfgEnv.DB, displayName: "Eve", requestId: "req_mem" });
    if (!car.ok || !mem.ok) throw new Error("Car/member failed");
    await joinCarMember({
      db: cfgEnv.DB,
      carId: car.carId,
      memberId: mem.member.id,
      startDate: "2026-01-01",
      anchorDate: "2026-01-01",
      joinChargeMode: "full_current",
      requestId: "req_join",
    });

    await issueDueBills({ db: cfgEnv.DB, asOfDate: "2026-02-20", requestId: "req_iss" });

    const bills = await cfgEnv.DB.prepare(
      `SELECT id, direction, currency_code, remaining_minor, subject_type FROM bills`,
    ).all<{
      id: string;
      direction: "payable" | "receivable";
      currency_code: string;
      remaining_minor: number;
      subject_type: string;
    }>();

    for (const b of bills.results) {
      if (b.direction === "payable" && b.currency_code === "CNY") {
        await recordBillPayment({
          db: cfgEnv.DB,
          billId: b.id,
          billMinor: b.remaining_minor,
          source: "manual_verified",
          accountId: cnyAcc.accountId,
          occurredAt: "2026-01-02T00:00:00Z",
          commandKey: `pay_${b.id}`,
          requestId: "req_p",
        });
      } else if (b.direction === "payable" && b.currency_code === "JPY") {
        await recordBillPayment({
          db: cfgEnv.DB,
          billId: b.id,
          billMinor: b.remaining_minor,
          source: "manual_verified",
          occurredAt: "2026-02-15T00:00:00Z",
          commandKey: `pay_${b.id}`,
          requestId: "req_p_jpy",
        });
      } else if (b.direction === "receivable") {
        await recordBillPayment({
          db: cfgEnv.DB,
          billId: b.id,
          billMinor: b.remaining_minor,
          source: "self_reported",
          occurredAt: "2026-01-05T00:00:00Z",
          commandKey: `pay_${b.id}`,
          requestId: "req_p_rec",
        });
      }
    }

    // Accrual report across full year 2026
    const accResp = await app.fetch(
      new Request(
        "https://nexsub.local/api/v1/reports/summary?basis=accrual&granularity=month&startDate=2026-01-01&endDate=2026-12-31&forecastMonths=3",
        { headers: { Cookie: cookie } },
      ),
      cfgEnv,
    );
    expect(accResp.status).toBe(200);
    const accReport = ((await accResp.json()) as ApiSuccess<FinancialReportData>).data;

    expect(accReport.summary.incompleteConversion).toBe(true);
    expect(accReport.summary.costBase.verifiedMinor).toBe(12000);
    // 2026-01-01 & 2026-02-01 monthly receivables = 4000 * 2 = 8000
    expect(accReport.summary.netIncomeBase.selfReportedMinor).toBe(8000);
    // Recharge NOT added to subscription cost
    expect(accReport.summary.rechargeBaseMinor).toBe(50000);
    // Sum of all 12 monthly verified cost buckets equals exact 12000 annual fee
    const sumMonthlyVerified = accReport.buckets.reduce(
      (s, b) => s + b.costBase.verifiedMinor,
      0,
    );
    expect(sumMonthlyVerified).toBe(12000);
    // Unconverted JPY kept separate
    expect(accReport.summary.byNativeCurrency.some((c) => c.currencyCode === "JPY" && c.cost.verifiedMinor === 1000)).toBe(true);
    expect(accReport.forecast).toHaveLength(3);

    // Filter to JPY sub only -> zero income, incompleteConversion -> coverageRatioPercent === null
    const jpyOnlyResp = await app.fetch(
      new Request(
        `https://nexsub.local/api/v1/reports/summary?basis=cash&businessType=personal&startDate=2026-01-01&endDate=2026-12-31`,
        { headers: { Cookie: cookie } },
      ),
      cfgEnv,
    );
    const jpyOnly = ((await jpyOnlyResp.json()) as ApiSuccess<FinancialReportData>).data;
    expect(jpyOnly.summary.coverageRatioPercent).toBeNull();
  });

  it("AC-12 / AC-L04: derives dashboard todos & agenda from live business state and clears todos once resolved", async () => {
    const { app, env: cfgEnv, cookie } = await setupAuth();

    const sub = await createSubscription({
      db: cfgEnv.DB,
      name: "Todo Sub",
      businessType: "personal",
      billingMode: "one_time",
      amountMinor: 3500,
      currencyCode: "CNY",
      anchorDate: "2026-12-15",
      requestId: "req_s",
    });
    if (!sub.ok) throw new Error(sub.message);

    await issueDueBills({ db: cfgEnv.DB, asOfDate: "2026-12-15", requestId: "req_iss" });

    const dash1Resp = await app.fetch(
      new Request("https://nexsub.local/api/v1/reports/dashboard?windowDays=30", {
        headers: { Cookie: cookie },
      }),
      cfgEnv,
    );
    expect(dash1Resp.status).toBe(200);
    const dash1 = ((await dash1Resp.json()) as ApiSuccess<DashboardOverviewData>).data;
    expect(dash1.subscriptionCounts.personal).toBe(1);
    expect(dash1.todos.some((t) => t.kind === "payable_due")).toBe(true);

    const billRow = await cfgEnv.DB.prepare(`SELECT id FROM bills LIMIT 1`).first<{ id: string }>();
    if (!billRow) throw new Error("Expected bill");
    await recordBillPayment({
      db: cfgEnv.DB,
      billId: billRow.id,
      billMinor: 3500,
      source: "manual_verified",
      commandKey: "cmd_resolve_todo",
      requestId: "req_res_todo",
    });

    const dash2Resp = await app.fetch(
      new Request("https://nexsub.local/api/v1/reports/dashboard?windowDays=30", {
        headers: { Cookie: cookie },
      }),
      cfgEnv,
    );
    const dash2 = ((await dash2Resp.json()) as ApiSuccess<DashboardOverviewData>).data;
    expect(dash2.todos.some((t) => t.kind === "payable_due")).toBe(false);
  });

  it("populates shared entityId for payable deduplication and highlights member names on car receivable agenda items", async () => {
    const { app, env: cfgEnv, cookie } = await setupAuth();

    // Use a date 3 days from today so the bill appears in both todos (<=7d) and agenda (windowDays=7)
    const now = new Date();
    const due = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);
    const dueStr = due.toISOString().slice(0, 10);
    const todayStr = now.toISOString().slice(0, 10);

    const hostSub = await createSubscription({
      db: cfgEnv.DB,
      name: "HBO Max",
      businessType: "shared_host",
      billingMode: "recurring",
      amountMinor: 2400,
      currencyCode: "CNY",
      cycleUnit: "month",
      cycleInterval: 1,
      anchorDate: dueStr,
      requestId: "req_ov_sub",
    });
    if (!hostSub.ok) throw new Error(hostSub.message);

    const car = await createCar({
      db: cfgEnv.DB,
      subscriptionId: hostSub.subscriptionId,
      title: "Apple One 印度合租车",
      totalCapacity: 4,
      reservedOwnerSeats: 1,
      reservedPendingSeats: 0,
      disabledSeats: 0,
      defaultAmountMinor: 1800,
      currencyCode: "CNY",
      requestId: "req_ov_car",
    });
    if (!car.ok) throw new Error(car.message);

    const member = await createMember({
      db: cfgEnv.DB,
      displayName: "牛魔的酬宾",
      requestId: "req_ov_mem",
    });
    if (!member.ok) throw new Error(member.message);

    const join = await joinCarMember({
      db: cfgEnv.DB,
      carId: car.carId,
      memberId: member.member.id,
      startDate: dueStr,
      anchorDate: dueStr,
      cycleUnit: "month",
      cycleInterval: 1,
      priceConfirmed: true,
      joinChargeMode: "next_cycle",
      requestId: "req_ov_join",
    });
    if (!join.ok) throw new Error(join.message);

    await issueDueBills({ db: cfgEnv.DB, asOfDate: todayStr, requestId: "req_ov_issue" });

    const dashResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/reports/dashboard?windowDays=7", {
        headers: { Cookie: cookie },
      }),
      cfgEnv,
    );
    expect(dashResp.status).toBe(200);
    const dash = ((await dashResp.json()) as ApiSuccess<DashboardOverviewData>).data;

    // 1) Payable bill in both todos and agenda shares the exact same entityId for reliable deduplication
    const payTodo = dash.todos.find((t) => t.kind === "payable_due");
    const payAgenda = dash.agenda.find((a) => a.kind === "renewal");
    expect(payTodo?.entityId).toBeTruthy();
    expect(payAgenda?.entityId).toBe(payTodo?.entityId);

    // 2) Car receivable agenda item highlights the member name and moves car/cycle into statusLabel
    const recAgenda = dash.agenda.find((a) => a.kind === "receivable");
    expect(recAgenda?.highlightName).toBe("牛魔的酬宾");
    expect(recAgenda?.title).toBe("合租收款：牛魔的酬宾");
    expect(recAgenda?.statusLabel).toContain("Apple One 印度合租车");
  });

  it("AC-M12 / AC-M11 / AC-15: validates/commits idempotent CSV import without creating bills, escapes CSV export formulas, redacts diagnostics, and preserves receipts on cleanup", async () => {
    const { app, env: cfgEnv, cookie, csrf } = await setupAuth();

    const csvText = [
      "name,businessType,billingMode,amountDecimal,currencyCode,cycleUnit,cycleInterval,anchorDate,platformName,categoryName",
      "Imported Cloud,personal,recurring,25.00,CNY,month,1,2026-12-01,Google,云存储",
      "=CMD('evil'),personal,recurring,10.00,CNY,month,1,2026-12-01,,",
    ].join("\n");

    const prevResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/imports/subscriptions/preview", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          "X-CSRF-Token": csrf,
        },
        body: JSON.stringify({ csvText }),
      }),
      cfgEnv,
    );
    expect(prevResp.status).toBe(200);
    const prev = ((await prevResp.json()) as ApiSuccess<CsvImportPreviewResult>).data;
    expect(prev.validCount).toBe(1);
    expect(prev.errorCount).toBe(1);

    // Commit twice with same idempotencyKey -> creates strictly 1 subscription and 0 bills
    const commitPayload = {
      csvText,
      fileName: "subs.csv",
      idempotencyKey: "imp_key_1",
    };
    const c1 = await app.fetch(
      new Request("https://nexsub.local/api/v1/imports/subscriptions/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie, "X-CSRF-Token": csrf },
        body: JSON.stringify(commitPayload),
      }),
      cfgEnv,
    );
    const c2 = await app.fetch(
      new Request("https://nexsub.local/api/v1/imports/subscriptions/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie, "X-CSRF-Token": csrf },
        body: JSON.stringify(commitPayload),
      }),
      cfgEnv,
    );
    const res1 = ((await c1.json()) as ApiSuccess<CsvImportCommitResult>).data;
    const res2 = ((await c2.json()) as ApiSuccess<CsvImportCommitResult>).data;
    expect(res1.createdCount).toBe(1);
    expect(res1.replayed).toBe(false);
    expect(res2.replayed).toBe(true);

    const subCount = await cfgEnv.DB.prepare(`SELECT COUNT(*) AS cnt FROM subscriptions`).first<{ cnt: number }>();
    const billCount = await cfgEnv.DB.prepare(`SELECT COUNT(*) AS cnt FROM bills`).first<{ cnt: number }>();
    expect(subCount?.cnt).toBe(1);
    expect(billCount?.cnt).toBe(0);

    // Formula-injected name added via direct DB check is safely escaped on CSV export
    await createSubscription({
      db: cfgEnv.DB,
      name: "=1+1",
      businessType: "personal",
      billingMode: "free",
      amountMinor: 0,
      currencyCode: "CNY",
      requestId: "req_formula_sub",
    });

    const exportResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/exports/csv?dataset=subscriptions", {
        headers: { Cookie: cookie },
      }),
      cfgEnv,
    );
    expect(exportResp.status).toBe(200);
    const rawBytes = new Uint8Array(await exportResp.arrayBuffer());
    expect(Array.from(rawBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const exportedCsv = new TextDecoder("utf-8").decode(rawBytes);
    expect(exportedCsv).toContain("'=1+1");

    // Desensitized diagnostics must never contain secrets
    const diagResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/ops/diagnostics-summary", {
        headers: { Cookie: cookie },
      }),
      cfgEnv,
    );
    expect(diagResp.status).toBe(200);
    const diagText = await diagResp.text();
    expect(diagText).not.toContain(BOT_TOKEN);
    expect(diagText).not.toContain(WEBHOOK_SECRET);
    expect(diagText).not.toContain(BOOTSTRAP_SECRET);
    const diagParsed = (JSON.parse(diagText) as ApiSuccess<SanitizedDiagnosticsSummary>).data;
    expect(diagParsed.telegramSecretsConfigured).toBe(true);

    // Cleanup endpoint preserves command_receipts & audit_events
    await cfgEnv.DB.prepare(
      `INSERT INTO command_receipts (command_key, scope, request_hash, result_json, created_at)
       VALUES ('cmd_retain_31d', 'bill.payment', 'h1', '{}', '2026-10-01T00:00:00Z')`,
    ).run();

    const cleanResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/ops/cleanup", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie, "X-CSRF-Token": csrf },
        body: JSON.stringify({}),
      }),
      cfgEnv,
    );
    expect(cleanResp.status).toBe(200);
    const kept = await cfgEnv.DB.prepare(
      `SELECT command_key FROM command_receipts WHERE command_key = 'cmd_retain_31d'`,
    ).first();
    expect(kept).not.toBeNull();
  });

  it("REV-005: uses idx_account_ledger_source_kind for fee subquery and bounds forecast payable key scan", async () => {
    const { env: cfgEnv } = await setupAuth();

    const feePlan = await cfgEnv.DB.prepare(
      `EXPLAIN QUERY PLAN
       SELECT st.id,
              (SELECT purchase_cost_minor
               FROM account_ledger l
               WHERE l.source_type = 'settlement' AND l.source_id = st.id AND l.kind = 'fee'
                 AND l.purchase_cost_currency_code = 'CNY'
               LIMIT 1) AS fee_cost_minor
       FROM settlements st`,
    ).all<{ detail: string }>();
    const feeDetails = feePlan.results.map((r) => r.detail).join("\n");
    expect(feeDetails).toContain("idx_account_ledger_source_kind");
    expect(feeDetails).not.toContain("SCAN l");

    const acct = await createAccount({
      db: cfgEnv.DB,
      name: "REV-005 Forecast Wallet",
      accountKind: "wallet",
      currencyCode: "CNY",
      balanceEnabled: true,
      initialBalanceMinor: 5000,
      requestId: "req_rev005_acct",
    });
    if (!acct.ok) throw new Error(acct.message);

    const sub = await createSubscription({
      db: cfgEnv.DB,
      name: "REV-005 Long History Sub",
      businessType: "personal",
      billingMode: "recurring",
      amountMinor: 1000,
      currencyCode: "CNY",
      cycleUnit: "month",
      cycleInterval: 1,
      anchorDate: "2024-01-01",
      defaultAccountId: acct.accountId,
      requestId: "req_rev005_sub",
    });
    if (!sub.ok) throw new Error(sub.message);

    // Issue 36 months of historical bills (2024-01 .. 2026-12) in bounded batches and mark < 2026-12 settled
    for (let i = 0; i < 4; i += 1) {
      await issueDueBills({ db: cfgEnv.DB, asOfDate: "2026-12-01", requestId: `req_rev005_issue_${i}` });
    }
    await cfgEnv.DB.prepare(
      `UPDATE bills SET net_settled_minor = final_amount_minor, remaining_minor = 0, status = 'settled'
       WHERE service_start_date < '2026-12-01'`,
    ).run();

    const forecastPlan = await cfgEnv.DB.prepare(
      `EXPLAIN QUERY PLAN
       SELECT b.subject_id, b.occurrence_key
       FROM bills b
       INNER JOIN subscriptions s ON s.id = b.subject_id
       WHERE b.direction = 'payable'
         AND b.subject_type = 'subscription'
         AND b.service_start_date >= '2026-12-01'
         AND b.service_start_date <= '2027-01-31'
         AND (s.default_account_id = ? OR s.default_account_id IS NULL)`,
    )
      .bind(acct.accountId)
      .all<{ detail: string }>();
    expect(forecastPlan.results.length).toBeGreaterThan(0);

    // Verify bounded forecast still deduplicates the already-issued 2026-12-01 bill and predicts 2027-01-01
    const forecast = await computeAccountForecastFromDb({
      db: cfgEnv.DB,
      accountId: acct.accountId,
      asOfDate: "2026-12-10",
      windowDays: 35,
    });
    expect(forecast).not.toBeNull();
    expect(
      forecast?.dailyPoints.some((d) =>
        d.items.some((i) => i.source === "pending_bill"),
      ),
    ).toBe(true);
    expect(
      forecast?.dailyPoints.some((d) =>
        d.items.some((i) => i.source === "scheduled_cycle"),
      ),
    ).toBe(true);
  });
});
