import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAccount,
  rechargeAccount,
  calibrateAccountBalance,
  listAccounts,
  transferBetweenAccounts,
} from "../../src/worker/db/accounts";
import { issueDueBills, listBills, listBillBatches } from "../../src/worker/db/bills";
import { createCar, joinCarMember, leaveCarMember } from "../../src/worker/db/cars";
import { createMember, registerTgIdentity } from "../../src/worker/db/members";
import {
  adjustBill,
  getBillDetail,
  reconcileSettlement,
  recordBillPayment,
  refundOrCorrectBill,
  reviewPaymentClaim,
  submitPaymentClaim,
  voidBill,
} from "../../src/worker/db/settlements";
import { getLocalDateInTimezone } from "../../src/domain/cycles/calendar";
import { buildForecastMonths, diffCalendarDays } from "../../src/domain/reporting/finance";
import {
  readAccountWeightedState,
  readEffectiveCurrencyRates,
} from "../../src/worker/db/weightedRates";
import { computeFinancialReport } from "../../src/worker/db/reports";
import { buildReferenceSeedStatements } from "../../src/worker/db/seed";
import { createSubscription } from "../../src/worker/db/subscriptions";
import type { WorkerBindings } from "../../src/worker/env";

type D1Migration = Parameters<typeof applyD1Migrations>[1][number];

interface TestEnv extends WorkerBindings {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;

afterEach(async () => {
  await reset();
});

async function getAccountBalance(accountId: string): Promise<number | null> {
  const accounts = await listAccounts(testEnv.DB);
  const found = accounts.find((a) => a.id === accountId);
  return found ? found.currentBalanceMinor : null;
}

async function setupSeedCarWithBill(params: {
  amountMinor?: number;
  currencyCode?: string;
  asOfDate?: string;
}) {
  await testEnv.DB.batch(buildReferenceSeedStatements(testEnv.DB));
  const sub = await createSubscription({
    db: testEnv.DB,
    name: "Synthetic Media Sub",
    businessType: "shared_host",
    billingMode: "recurring",
    amountMinor: params.amountMinor ?? 37900,
    currencyCode: params.currencyCode ?? "PHP",
    cycleUnit: "month",
    cycleInterval: 1,
    anchorDate: "2026-04-01",
    requestId: "req_sub",
  });
  if (!sub.ok) throw new Error(sub.message);

  const car = await createCar({
    db: testEnv.DB,
    subscriptionId: sub.subscriptionId,
    title: "Group A",
    totalCapacity: 4,
    reservedOwnerSeats: 1,
    reservedPendingSeats: 0,
    disabledSeats: 0,
    defaultAmountMinor: 3000,
    currencyCode: "CNY",
    requestId: "req_car",
  });
  if (!car.ok) throw new Error(car.message);

  const member = await createMember({
    db: testEnv.DB,
    displayName: "Member Synthetic",
    requestId: "req_mem",
  });
  if (!member.ok) throw new Error(member.message);

  const join = await joinCarMember({
    db: testEnv.DB,
    carId: car.carId,
    memberId: member.member.id,
    startDate: "2026-04-01",
    anchorDate: "2026-04-01",
    joinChargeMode: "full_current",
    requestId: "req_join",
  });
  if (!join.ok) throw new Error(join.message);

  await issueDueBills({
    db: testEnv.DB,
    asOfDate: params.asOfDate ?? "2026-04-01",
    requestId: "req_issue",
  });

  const rows = await testEnv.DB.prepare(
    `SELECT id, direction FROM bills
     WHERE (subject_type = 'subscription' AND subject_id = ?)
        OR car_id = ?
     ORDER BY created_at ASC`,
  )
    .bind(sub.subscriptionId, car.carId)
    .all<{ id: string; direction: string }>();

  const payable = rows.results.find((r) => r.direction === "payable");
  const receivable = rows.results.find((r) => r.direction === "receivable");
  if (!payable || !receivable) {
    throw new Error("Expected both payable and receivable bills");
  }
  return {
    subId: sub.subscriptionId,
    carId: car.carId,
    memberId: member.member.id,
    payableId: payable.id,
    receivableId: receivable.id,
  };
}

describe("S03 Settlements, Concurrency, Idempotency, Claims, Multi-Currency & Refunds (AC-H01..H04)", () => {
  it("NXS-AUD-001: concurrent partial payments preserve the settlement total", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const { receivableId } = await setupSeedCarWithBill({});
    const results = await Promise.all([0, 1].map(i => recordBillPayment({
      db: testEnv.DB, billId: receivableId, billMinor: 1000,
      commandKey: `partial_${i}`, requestId: `partial_${i}`,
    })));
    const detail = await getBillDetail(testEnv.DB, receivableId);
    const total = await testEnv.DB.prepare("SELECT SUM(signed_bill_minor) AS n FROM settlements WHERE bill_id = ?")
      .bind(receivableId).first<{n: number}>();
    expect(detail?.bill.netSettledMinor).toBe(total?.n);
    expect(total?.n).toBe(results.filter(r => r.ok).length * 1000);
    expect(detail?.bill.remainingMinor).toBe(3000 - (total?.n ?? 0));
  });

  it("D-C–D-G: real CNY costs survive recharges, refund, transfer and calibration", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const { payableId } = await setupSeedCarWithBill({ amountMinor: 50000 });
    const wallet = await createAccount({
      db: testEnv.DB, name: "PHP wallet", accountKind: "gift_card", currencyCode: "PHP",
      balanceEnabled: true, initialBalanceMinor: 100000, initialPurchaseCostMinor: 13000,
      initialPurchaseCostCurrencyCode: "CNY", requestId: "weighted-wallet",
    });
    if (!wallet.ok) throw new Error(wallet.message);
    const accountId = wallet.accountId;
    const recharge = async (amountMinor: number, purchaseCostMinor: number, key: string) => {
      const result = await rechargeAccount({ db: testEnv.DB, accountId, amountMinor, purchaseCostMinor,
        purchaseCostCurrencyCode: "CNY", commandKey: key, requestId: key });
      expect(result.ok).toBe(true);
    };
    await recharge(200000, 28000, "weighted-recharge-1");
    await recharge(100000, 15000, "weighted-recharge-2");
    const state = async () => (await readEffectiveCurrencyRates(testEnv.DB, "CNY")).accountStates.get(accountId);
    expect((await state())?.costPoolBaseMinor).toBe(56000);
    expect((await state())?.rateDecimal).toBe("0.14");
    const payment = await recordBillPayment({ db: testEnv.DB, billId: payableId, billMinor: 50000,
      accountId, commandKey: "weighted-payment", requestId: "weighted-payment" });
    if (!payment.ok) throw new Error(payment.message);
    expect((await getBillDetail(testEnv.DB, payableId))?.settlements[0]?.baseCostMinor).toBe(7000);
    expect((await state())?.costPoolBaseMinor).toBe(49000);
    await recharge(100000, 16000, "weighted-recharge-3");
    expect((await state())?.balanceMinor).toBe(450000);
    expect((await state())?.costPoolBaseMinor).toBe(65000);
    expect((await state())?.rateDecimal).toBe("0.144444");
    expect((await getBillDetail(testEnv.DB, payableId))?.settlements[0]?.baseCostMinor).toBe(7000);
    const refund = await refundOrCorrectBill({ db: testEnv.DB, billId: payableId, kind: "refund", relatedSettlementId: payment.settlementId,
      refundMinor: 10000, reason: "synthetic partial refund", commandKey: "weighted-refund", requestId: "weighted-refund" });
    expect(refund.ok).toBe(true);
    expect((await state())?.costPoolBaseMinor).toBe(66400);
    const correction = await refundOrCorrectBill({ db: testEnv.DB, billId: payableId, kind: "correction", relatedSettlementId: payment.settlementId,
      refundMinor: 40000, reason: "synthetic correction", commandKey: "weighted-correction", requestId: "weighted-correction" });
    expect(correction.ok).toBe(true);
    expect((await state())?.balanceMinor).toBe(500000);
    expect((await state())?.costPoolBaseMinor).toBe(72000);
    const report = await computeFinancialReport(testEnv.DB, { basis: "cash", startDate: "2026-01-01", endDate: "2027-12-31" });
    expect(report.summary.costBase.totalMinor).toBe(0);
    expect((await calibrateAccountBalance({ db: testEnv.DB, accountId, targetBalanceMinor: 600000, purchaseCostMinor: 0,
      commandKey: "weighted-gift", requestId: "weighted-gift" })).ok).toBe(true);
    expect((await state())?.costPoolBaseMinor).toBe(72000);
    expect((await state())?.rateDecimal).toBe("0.12");
    expect((await calibrateAccountBalance({ db: testEnv.DB, accountId, targetBalanceMinor: 500000,
      commandKey: "weighted-loss", requestId: "weighted-loss" })).ok).toBe(true);
    expect((await state())?.costPoolBaseMinor).toBe(60000);
    const destination = await createAccount({ db: testEnv.DB, name: "Redeemed PHP", accountKind: "wallet", currencyCode: "PHP",
      balanceEnabled: true, initialBalanceMinor: 0, requestId: "redeemed" });
    if (!destination.ok) throw new Error(destination.message);
    const transfer = await transferBetweenAccounts({ db: testEnv.DB, fromAccountId: accountId, toAccountId: destination.accountId,
      fromMinor: 10000, toMinor: 9500, feeMinor: 100, commandKey: "redeem-transfer", requestId: "redeem-transfer" });
    expect(transfer.ok).toBe(true);
    const converted = (await readEffectiveCurrencyRates(testEnv.DB)).accountStates.get(destination.accountId);
    expect(converted?.balanceMinor).toBe(9500);
    expect(converted?.costPoolBaseMinor).toBe(1212);
    expect((await state())?.costPoolBaseMinor).toBe(58788);

    expect((await calibrateAccountBalance({ db: testEnv.DB, accountId, targetBalanceMinor: 600000,
      commandKey: "weighted-unknown", requestId: "weighted-unknown" })).ok).toBe(true);
    expect((await state())?.rateDecimal).toBeNull();
    expect((await state())?.costPoolBaseMinor).toBeNull();
  });

  it("NXS-AUD-007: historical pages do not truncate batch totals", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const { receivableId } = await setupSeedCarWithBill({});
    // Populate synthetic historical bills in a single SQL statement to exercise the global cap.
    await testEnv.DB.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 205)
      INSERT INTO bills (id, direction, subject_type, subject_id, car_id, batch_id, occurrence_key,
        title_snapshot, subject_name_snapshot, currency_code, original_amount_minor, final_amount_minor,
        net_settled_minor, remaining_minor, service_start_date, service_end_date, issue_date, due_date,
        timezone_snapshot, status, version, created_at, updated_at)
      SELECT 'synthetic-page-' || n.i, direction, subject_type, subject_id, car_id, batch_id, 'audit-page-' || n.i,
        title_snapshot, subject_name_snapshot, currency_code, 3000, 3000, 0, 3000, service_start_date,
        service_end_date, issue_date, due_date, timezone_snapshot, 'pending', 1, created_at, updated_at
      FROM n CROSS JOIN bills WHERE bills.id = ?`).bind(receivableId).run();
    const first = await listBills(testEnv.DB, { direction: "receivable", limit: 100 });
    const second = await listBills(testEnv.DB, { direction: "receivable", limit: 100, offset: 100 });
    const third = await listBills(testEnv.DB, { direction: "receivable", limit: 100, offset: 200 });
    expect(new Set([...first, ...second, ...third].map(b => b.id)).size).toBe(206);
    const batch = (await listBillBatches(testEnv.DB))[0];
    expect(batch?.billCount).toBe(206);
    expect(batch?.totalRemainingMinor).toBe(618000);
  });

  it("D-B: unbound callback requires review, rejection records no funds and acceptance binds actor", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const { receivableId, memberId } = await setupSeedCarWithBill({});
    const actorTgUserId = "700099991";
    await registerTgIdentity({ db: testEnv.DB, tgUserId: actorTgUserId, tgDisplayName: "Synthetic first claimant", requestId: "unbound-register" });
    const bill = (await getBillDetail(testEnv.DB, receivableId))!.bill;
    const claim = async (key: string) => submitPaymentClaim({
      db: testEnv.DB, billId: receivableId, memberId, actorTgUserId, expectedBatchId: bill.batchId!,
      expectedBillVersion: bill.version, commandKey: key, requestId: key,
    });
    const first = await claim("unbound-first");
    if (!first.ok) throw new Error(first.message);
    expect(first.mode).toBe("review");
    expect((await getBillDetail(testEnv.DB, receivableId))?.settlements).toHaveLength(0);
    expect((await reviewPaymentClaim({ db: testEnv.DB, claimId: first.claimId, decision: "reject", commandKey: "unbound-reject", requestId: "unbound-reject" })).ok).toBe(true);
    expect((await getBillDetail(testEnv.DB, receivableId))?.bill.netSettledMinor).toBe(0);
    const second = await claim("unbound-second");
    if (!second.ok) throw new Error(second.message);
    expect(second.mode).toBe("review");
    expect((await reviewPaymentClaim({ db: testEnv.DB, claimId: second.claimId, decision: "accept", commandKey: "unbound-accept", requestId: "unbound-accept" })).ok).toBe(true);
    const identity = await testEnv.DB.prepare("SELECT member_id FROM tg_identities WHERE tg_user_id = ?").bind(actorTgUserId).first<{member_id: string}>();
    expect(identity?.member_id).toBe(memberId);
    expect((await getBillDetail(testEnv.DB, receivableId))?.bill.netSettledMinor).toBe(3000);
  });

  it("NXS-AUD-011: ended member receives all missed legal daily bills after multiple bounded runs", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const { carId } = await setupSeedCarWithBill({});
    const member = await createMember({ db: testEnv.DB, displayName: "Daily Synthetic", requestId: "daily-member" });
    if (!member.ok) throw new Error(member.message);
    const join = await joinCarMember({ db: testEnv.DB, carId, memberId: member.member.id, startDate: "2026-04-01",
      anchorDate: "2026-04-01", cycleUnit: "day", cycleInterval: 1, priceConfirmed: true, joinChargeMode: "full_current", requestId: "daily-join" });
    if (!join.ok) throw new Error(join.message);
    const membership = await testEnv.DB.prepare("SELECT id,version FROM memberships WHERE member_id = ?").bind(member.member.id).first<{id: string; version: number}>();
    if (!membership) throw new Error("missing membership");
    const leave = await leaveCarMember({ db: testEnv.DB, membershipId: membership.id, effectiveDate: "2026-04-21", expectedVersion: membership.version, requestId: "daily-leave" });
    expect(leave.ok).toBe(true);
    for (let i = 0; i < 3; i++) await issueDueBills({ db: testEnv.DB, membershipId: membership.id, asOfDate: "2026-04-21", maxPeriodsPerSchedule: 12, requestId: `catchup-${i}` });
    const result = await testEnv.DB.prepare("SELECT COUNT(*) AS n, MAX(service_start_date) AS last FROM bills WHERE subject_id = ?").bind(membership.id).first<{n: number; last: string}>();
    expect(result?.n).toBe(20);
    expect(result?.last).toBe("2026-04-20");
  });

  it("NXS-AUD-005: unexpected D1 bill-write failure is visible and the period can be retried", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    await testEnv.DB.batch(buildReferenceSeedStatements(testEnv.DB));
    const sub = await createSubscription({ db: testEnv.DB, name: "Failure synthetic", businessType: "personal", billingMode: "recurring", amountMinor: 1000,
      currencyCode: "CNY", cycleUnit: "month", cycleInterval: 1, anchorDate: "2026-04-01", requestId: "failure-sub" });
    if (!sub.ok) throw new Error(sub.message);
    await testEnv.DB.prepare("CREATE TRIGGER audit_fault BEFORE INSERT ON bills BEGIN SELECT RAISE(ABORT, 'synthetic bill write fault'); END").run();
    await expect(issueDueBills({ db: testEnv.DB, subscriptionId: sub.subscriptionId, asOfDate: "2026-04-01", requestId: "failure-issue" })).rejects.toThrow();
    await testEnv.DB.prepare("DROP TRIGGER audit_fault").run();
    const retry = await issueDueBills({ db: testEnv.DB, subscriptionId: sub.subscriptionId, asOfDate: "2026-04-01", requestId: "failure-retry" });
    expect(retry.generatedPayableCount).toBe(1);
  });

  it("NXS-AUD-012: member creation is idempotent and binds discovered Telegram identity atomically", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const input = { db: testEnv.DB, displayName: "Synthetic retry member", tgUserId: "700088881", commandKey: "create-member-once", requestId: "create-member" };
    const [first, second] = await Promise.all([createMember(input), createMember(input)]);
    if (!first.ok || !second.ok) throw new Error("idempotent member create failed");
    expect(first.member.id).toBe(second.member.id);
    expect(first.member.tgIdentity?.tgUserId).toBe(input.tgUserId);
    const count = await testEnv.DB.prepare("SELECT COUNT(*) AS n FROM members").first<{n:number}>();
    expect(count?.n).toBe(1);
  });

  it("NXS-AUD-003: foreign bill paid from CNY uses actual CNY amount even after rates change", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const { payableId } = await setupSeedCarWithBill({ amountMinor: 1000 });
    const account = await createAccount({ db: testEnv.DB, name: "CNY actual", accountKind: "wallet", currencyCode: "CNY", balanceEnabled: true, initialBalanceMinor: 10000, requestId: "cny-actual" });
    if (!account.ok) throw new Error(account.message);
    const result = await recordBillPayment({ db: testEnv.DB, billId: payableId, billMinor: 1000,
      accountId: account.accountId, accountMinor: 800, commandKey: "cny-actual-payment", requestId: "cny-actual-payment" });
    expect(result.ok).toBe(true);
    expect((await getBillDetail(testEnv.DB, payableId))?.settlements[0]?.baseCostMinor).toBe(800);
    const report = await computeFinancialReport(testEnv.DB, { basis: "cash", startDate: "2026-01-01", endDate: "2027-12-31" });
    expect(report.summary.costBase.totalMinor).toBe(800);
    await testEnv.DB.prepare(`INSERT INTO exchange_rates (id,from_currency,to_currency,rate_decimal,effective_at,note,created_at,updated_at)
      VALUES ('new-rate','PHP','CNY','9','2026-12-20T00:00:00Z','','2026-12-20T00:00:00Z','2026-12-20T00:00:00Z')`).run();
    expect((await computeFinancialReport(testEnv.DB, { basis: "cash", startDate: "2026-01-01", endDate: "2027-12-31" })).summary.costBase.totalMinor).toBe(800);
  });

  it("NXS-AUD-008: combines already-issued daily bills and future cycles without a 36-period truncation", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    await testEnv.DB.batch(buildReferenceSeedStatements(testEnv.DB));
    const today = getLocalDateInTimezone("Asia/Shanghai");
    const sub = await createSubscription({ db: testEnv.DB, name: "Forecast synthetic daily", businessType: "personal",
      billingMode: "recurring", amountMinor: 100, currencyCode: "CNY", cycleUnit: "day", cycleInterval: 1, anchorDate: today, requestId: "daily-forecast" });
    if (!sub.ok) throw new Error(sub.message);
    await issueDueBills({ db: testEnv.DB, subscriptionId: sub.subscriptionId, asOfDate: today, requestId: "daily-forecast-issue" });
    const report = await computeFinancialReport(testEnv.DB, { forecastMonths: 2 });
    const end = buildForecastMonths(today, 2)[1]!.endDate;
    expect(report.forecast.reduce((sum, row) => sum + (row.projectedCostBaseMinor ?? 0), 0)).toBe(diffCalendarDays(today, end) * 100);
  });

  it("AC-H01: enforces command_key idempotency across 100 replays, blocks conflicting concurrent writes, and rolls back on fault injection", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const { receivableId, payableId } = await setupSeedCarWithBill({});

    // 1) 100 concurrent identical commandKey replays -> at most 1 settlement/outbox
    const replayCalls = Array.from({ length: 100 }, (_, i) =>
      recordBillPayment({
        db: testEnv.DB,
        billId: receivableId,
        billMinor: 3000,
        source: "manual_verified",
        commandKey: "cmd_replay_100",
        requestId: `req_r_${i}`,
      }),
    );
    const replayResults = await Promise.all(replayCalls);
    expect(replayResults.every((r) => r.ok)).toBe(true);

    const settledCount = await testEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM settlements WHERE bill_id = ?`,
    )
      .bind(receivableId)
      .first<{ cnt: number }>();
    const outboxCount = await testEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM outbox_events WHERE event_key LIKE 'bill.payment:%'`,
    )
      .first<{ cnt: number }>();
    expect(settledCount?.cnt).toBe(1);
    expect(outboxCount?.cnt).toBe(1);

    // Reusing same commandKey with altered payload returns CONFLICT
    const altered = await recordBillPayment({
      db: testEnv.DB,
      billId: receivableId,
      billMinor: 1500,
      source: "manual_verified",
      commandKey: "cmd_replay_100",
      requestId: "req_altered",
    });
    expect(altered.ok).toBe(false);
    if (!altered.ok) {
      expect(altered.code).toBe("CONFLICT");
    }

    // 2) Two concurrent full-payment requests on payable with distinct commandKeys -> strictly 1 succeeds
    const [p1, p2] = await Promise.all([
      recordBillPayment({
        db: testEnv.DB,
        billId: payableId,
        billMinor: 37900,
        source: "manual_verified",
        commandKey: "cmd_conc_pay_1",
        requestId: "req_c1",
      }),
      recordBillPayment({
        db: testEnv.DB,
        billId: payableId,
        billMinor: 37900,
        source: "manual_verified",
        commandKey: "cmd_conc_pay_2",
        requestId: "req_c2",
      }),
    ]);
    const okCount = [p1, p2].filter((r) => r.ok).length;
    const failCount = [p1, p2].filter((r) => !r.ok).length;
    expect(okCount).toBe(1);
    expect(failCount).toBe(1);

    const payableDetail = await getBillDetail(testEnv.DB, payableId);
    expect(payableDetail?.bill.netSettledMinor).toBe(37900);
    expect(payableDetail?.bill.remainingMinor).toBe(0);

    // 3) Fault-injected payment & transfer leave zero partial commits
    const accA = await createAccount({
      db: testEnv.DB,
      name: "Account A",
      accountKind: "wallet",
      currencyCode: "CNY",
      balanceEnabled: true,
      initialBalanceMinor: 10000,
      requestId: "req_acc_a",
    });
    const accB = await createAccount({
      db: testEnv.DB,
      name: "Account B",
      accountKind: "wallet",
      currencyCode: "CNY",
      balanceEnabled: true,
      initialBalanceMinor: 2000,
      requestId: "req_acc_b",
    });
    if (!accA.ok || !accB.ok) throw new Error("Account setup failed");

    const sub2 = await setupSeedCarWithBill({ asOfDate: "2026-05-01" });
    const payFault = await recordBillPayment({
      db: testEnv.DB,
      billId: sub2.receivableId,
      billMinor: 1000,
      source: "manual_verified",
      accountId: accA.accountId,
      commandKey: "cmd_pay_fault",
      requestId: "req_pay_fault",
      __injectFault: true,
    });
    expect(payFault.ok).toBe(false);
    if (!payFault.ok) expect(payFault.code).toBe("INTERNAL_ERROR");

    // Verify 0 settlements, unchanged bill, and unused commandKey on faulted payment
    const sub2Detail = await getBillDetail(testEnv.DB, sub2.receivableId);
    expect(sub2Detail?.bill.netSettledMinor).toBe(0);
    expect(sub2Detail?.settlements).toHaveLength(0);
    const receiptCheck = await testEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM command_receipts WHERE command_key = 'cmd_pay_fault'`,
    ).first<{ cnt: number }>();
    expect(receiptCheck?.cnt).toBe(0);

    const txFault = await transferBetweenAccounts({
      db: testEnv.DB,
      fromAccountId: accA.accountId,
      toAccountId: accB.accountId,
      fromMinor: 3000,
      toMinor: 3000,
      commandKey: "cmd_tx_fault",
      requestId: "req_tx_fault",
      __injectSecondSideFailure: true,
    });
    expect(txFault.ok).toBe(false);

    expect(await getAccountBalance(accA.accountId)).toBe(10000);
    expect(await getAccountBalance(accB.accountId)).toBe(2000);
  });

  it("AC-H02: handles partial-payment claims, review reject/accept, unknown-account trust self-report, and reconciliation without double-counting", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const { receivableId, memberId } = await setupSeedCarWithBill({});

    // Partial payment 10 CNY out of 30 CNY
    const partPay = await recordBillPayment({
      db: testEnv.DB,
      billId: receivableId,
      billMinor: 1000,
      source: "manual_verified",
      commandKey: "cmd_part_10",
      requestId: "req_part_10",
    });
    expect(partPay.ok).toBe(true);

    // Explicitly switch to review mode first
    await testEnv.DB.prepare(
      `UPDATE preferences SET default_trust_mode = 'review' WHERE id = 1`,
    ).run();

    // Member self-reports remaining 20 CNY (in review mode)
    const claimReview = await submitPaymentClaim({
      db: testEnv.DB,
      billId: receivableId,
      memberId,
      actorTgUserId: "10001",
      commandKey: "cmd_claim_review",
      requestId: "req_claim_review",
    });
    expect(claimReview.ok).toBe(true);
    if (!claimReview.ok) throw new Error(claimReview.message);
    expect(claimReview.mode).toBe("review");

    // Reject claim -> netSettled stays 1000, remaining stays 2000
    const rejectRes = await reviewPaymentClaim({
      db: testEnv.DB,
      claimId: claimReview.claimId,
      decision: "reject",
      reviewNote: "Not received yet",
      commandKey: "cmd_reject_1",
      requestId: "req_rej_1",
    });
    expect(rejectRes.ok).toBe(true);
    const afterReject = await getBillDetail(testEnv.DB, receivableId);
    expect(afterReject?.bill.netSettledMinor).toBe(1000);
    expect(afterReject?.bill.remainingMinor).toBe(2000);

    // Repeat review on same claim is rejected
    const repeatReview = await reviewPaymentClaim({
      db: testEnv.DB,
      claimId: claimReview.claimId,
      decision: "accept",
      commandKey: "cmd_accept_after_rej",
      requestId: "req_acc_rej",
    });
    expect(repeatReview.ok).toBe(false);

    // Switch claim mode to trust -> self-report settles remaining 2000 as unverified with null account
    await testEnv.DB.prepare(
      `UPDATE preferences SET default_trust_mode = 'trust' WHERE id = 1`,
    ).run();

    const acc = await createAccount({
      db: testEnv.DB,
      name: "CNY Bank",
      accountKind: "bank_card",
      currencyCode: "CNY",
      balanceEnabled: true,
      initialBalanceMinor: 5000,
      requestId: "req_cny_bank",
    });
    if (!acc.ok) throw new Error(acc.message);

    const claimTrust = await submitPaymentClaim({
      db: testEnv.DB,
      billId: receivableId,
      memberId,
      actorTgUserId: "10001",
      commandKey: "cmd_claim_trust",
      requestId: "req_claim_trust",
    });
    expect(claimTrust.ok).toBe(true);
    if (!claimTrust.ok || !claimTrust.settlementId) {
      throw new Error("Expected trust claim settlement");
    }
    expect(claimTrust.mode).toBe("trust");

    // Bill is settled (1000 + 2000 = 3000), but account balance MUST NOT increase yet!
    const afterTrust = await getBillDetail(testEnv.DB, receivableId);
    expect(afterTrust?.bill.netSettledMinor).toBe(3000);
    expect(afterTrust?.bill.remainingMinor).toBe(0);
    const unverifiedSettlement = afterTrust?.settlements.find(
      (s) => s.id === claimTrust.settlementId,
    );
    expect(unverifiedSettlement?.verificationStatus).toBe("unverified");
    expect(unverifiedSettlement?.accountId).toBeNull();
    expect(await getAccountBalance(acc.accountId)).toBe(5000);

    // Reconcile unverified settlement -> attaches account + adds 2000 to ledger ONCE without double-counting bill
    const recRes = await reconcileSettlement({
      db: testEnv.DB,
      settlementId: claimTrust.settlementId,
      accountId: acc.accountId,
      commandKey: "cmd_reconcile_1",
      requestId: "req_rec_1",
    });
    expect(recRes.ok).toBe(true);

    const afterReconcile = await getBillDetail(testEnv.DB, receivableId);
    expect(afterReconcile?.bill.netSettledMinor).toBe(3000);
    expect(await getAccountBalance(acc.accountId)).toBe(7000);

    // Second reconcile on same settlement with different commandKey must be rejected
    const recDup = await reconcileSettlement({
      db: testEnv.DB,
      settlementId: claimTrust.settlementId,
      accountId: acc.accountId,
      commandKey: "cmd_reconcile_2",
      requestId: "req_rec_2",
    });
    expect(recDup.ok).toBe(false);
  });

  it("AC-H03: records three-currency separation (PHP payable settled by USD account with CNY base cost)", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const { payableId } = await setupSeedCarWithBill({
      amountMinor: 37900,
      currencyCode: "PHP",
    });

    const usdAcc = await createAccount({
      db: testEnv.DB,
      name: "USD Card",
      accountKind: "bank_card",
      currencyCode: "USD",
      balanceEnabled: true,
      initialBalanceMinor: 10000, // 100.00 USD
      initialPurchaseCostMinor: 72000, // 720.00 CNY
      initialPurchaseCostCurrencyCode: "CNY",
      requestId: "req_usd_card",
    });
    if (!usdAcc.ok) throw new Error(usdAcc.message);

    const res = await recordBillPayment({
      db: testEnv.DB,
      billId: payableId,
      billMinor: 37900, // 379.00 PHP
      source: "manual_verified",
      accountId: usdAcc.accountId,
      accountMinor: 685, // 6.85 USD deducted
      baseCostMinor: 4932, // 6.85 USD × 7.2 CNY acquisition cost
      baseCostCurrencyCode: "CNY",
      exchangeRateText: "1 USD = 55.33 PHP",
      commandKey: "cmd_tri_cur",
      requestId: "req_tri_cur",
    });
    expect(res.ok).toBe(true);

    const detail = await getBillDetail(testEnv.DB, payableId);
    expect(detail?.settlements).toHaveLength(1);
    const s = detail?.settlements[0];
    expect(s?.signedBillMinor).toBe(37900);
    expect(s?.signedAccountMinor).toBe(-685);
    expect(s?.baseCostMinor).toBe(4932);
    expect(s?.baseCostCurrencyCode).toBe("CNY");
    expect(await getAccountBalance(usdAcc.accountId)).toBe(9315);
  });

  it("AC-H04: handles adjustment, compound refund+waiver, error correction, fault rollback, and void blocking", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const { receivableId } = await setupSeedCarWithBill({});

    const wallet = await createAccount({
      db: testEnv.DB,
      name: "Main Wallet",
      accountKind: "wallet",
      currencyCode: "CNY",
      balanceEnabled: true,
      initialBalanceMinor: 0,
      requestId: "req_w",
    });
    if (!wallet.ok) throw new Error(wallet.message);

    await recordBillPayment({
      db: testEnv.DB,
      billId: receivableId,
      billMinor: 3000,
      source: "manual_verified",
      accountId: wallet.accountId,
      commandKey: "cmd_pay_30",
      requestId: "req_p30",
    });

    // Cannot void a bill with netSettledMinor > 0
    const voidBlocked = await voidBill({
      db: testEnv.DB,
      billId: receivableId,
      reason: "Test premature void",
      commandKey: "cmd_void_blocked",
      requestId: "req_vb",
    });
    expect(voidBlocked.ok).toBe(false);

    // Fault-injected compound refund+waive leaves bill untouched at 3000
    const refundFault = await refundOrCorrectBill({
      db: testEnv.DB,
      billId: receivableId,
      kind: "refund",
      refundMinor: 1000,
      waiveMinor: 1000,
      accountId: wallet.accountId,
      reason: "Injected fault",
      commandKey: "cmd_refund_fault",
      requestId: "req_rf",
      __injectFault: true,
    });
    expect(refundFault.ok).toBe(false);
    const afterFault = await getBillDetail(testEnv.DB, receivableId);
    expect(afterFault?.bill.netSettledMinor).toBe(3000);
    expect(afterFault?.bill.adjustmentMinor).toBe(0);

    // Atomic compound refund 10 + waive 10 -> final 20, net 20, remaining 0, settled!
    const compound = await refundOrCorrectBill({
      db: testEnv.DB,
      billId: receivableId,
      kind: "refund",
      refundMinor: 1000,
      waiveMinor: 1000,
      accountId: wallet.accountId,
      reason: "Mid-month partial refund and waive",
      commandKey: "cmd_refund_waive",
      requestId: "req_rw",
    });
    expect(compound.ok).toBe(true);
    const afterCompound = await getBillDetail(testEnv.DB, receivableId);
    expect(afterCompound?.bill.finalAmountMinor).toBe(2000);
    expect(afterCompound?.bill.netSettledMinor).toBe(2000);
    expect(afterCompound?.bill.remainingMinor).toBe(0);
    expect(afterCompound?.bill.displayStatus).toBe("settled");

    // Separate error correction reverses remaining 2000 without marking kind='refund'
    const correction = await refundOrCorrectBill({
      db: testEnv.DB,
      billId: receivableId,
      kind: "correction",
      refundMinor: 2000,
      accountId: wallet.accountId,
      reason: "Wrong bill recorded",
      commandKey: "cmd_corr_20",
      requestId: "req_c20",
    });
    expect(correction.ok).toBe(true);
    const afterCorr = await getBillDetail(testEnv.DB, receivableId);
    expect(afterCorr?.bill.netSettledMinor).toBe(0);
    expect(afterCorr?.settlements.some((s) => s.kind === "refund")).toBe(true);
    expect(afterCorr?.settlements.some((s) => s.kind === "correction")).toBe(true);

    // Standalone adjustBill clears remaining 2000 -> 0
    const adj = await adjustBill({
      db: testEnv.DB,
      billId: receivableId,
      signedAmountMinor: -2000,
      kind: "discount",
      reason: "Clear remaining",
      commandKey: "cmd_adj_0",
      requestId: "req_a0",
    });
    expect(adj.ok).toBe(true);

    // Now netSettledMinor === 0 -> void succeeds!
    const voidOk = await voidBill({
      db: testEnv.DB,
      billId: receivableId,
      reason: "Cancelled by agreement",
      commandKey: "cmd_void_ok",
      requestId: "req_vo",
    });
    expect(voidOk.ok).toBe(true);
    const afterVoid = await getBillDetail(testEnv.DB, receivableId);
    expect(afterVoid?.bill.status).toBe("voided");

    // Wallet balance returned to 0 (3000 - 1000 - 2000)
    expect(await getAccountBalance(wallet.accountId)).toBe(0);
  });

  it("blocks voidBill when an unreviewed payment claim exists", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const { receivableId, memberId } = await setupSeedCarWithBill({});
    await testEnv.DB.prepare(
      `UPDATE preferences SET default_trust_mode = 'review' WHERE id = 1`,
    ).run();

    const claim = await submitPaymentClaim({
      db: testEnv.DB,
      billId: receivableId,
      memberId,
      actorTgUserId: "10001",
      commandKey: "cmd_pending_before_void",
      requestId: "req_pbv",
    });
    expect(claim.ok).toBe(true);

    const voidRes = await voidBill({
      db: testEnv.DB,
      billId: receivableId,
      reason: "Should fail due to pending claim",
      commandKey: "cmd_void_blocked_claim",
      requestId: "req_vbc",
    });
    expect(voidRes.ok).toBe(false);
    if (!voidRes.ok) {
      expect(voidRes.code).toBe("UNPROCESSABLE_ENTITY");
    }
  });

  it("REV-002: blocks reconciling fully reversed payments, caps partial reversals, prevents duplicate credit, and stays consistent under concurrency", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);

    // Scenario A: Full error correction on unknown-account payment -> reconcile MUST be blocked
    const s1 = await setupSeedCarWithBill({});
    const wallet1 = await createAccount({
      db: testEnv.DB,
      name: "REV-002 Wallet A",
      accountKind: "wallet",
      currencyCode: "CNY",
      balanceEnabled: true,
      initialBalanceMinor: 0,
      requestId: "req_rev002_w1",
    });
    if (!wallet1.ok) throw new Error(wallet1.message);

    const pay1 = await recordBillPayment({
      db: testEnv.DB,
      billId: s1.receivableId,
      billMinor: 3000,
      source: "self_reported",
      accountId: null,
      commandKey: "cmd_rev002_pay1",
      requestId: "req_rev002_pay1",
    });
    if (!pay1.ok) throw new Error(pay1.message);

    const corrFull = await refundOrCorrectBill({
      db: testEnv.DB,
      billId: s1.receivableId,
      kind: "correction",
      refundMinor: 3000,
      relatedSettlementId: pay1.settlementId,
      reason: "Full error correction",
      commandKey: "cmd_rev002_corr_full",
      requestId: "req_rev002_corr_full",
    });
    expect(corrFull.ok).toBe(true);

    const reconcileAfterFull = await reconcileSettlement({
      db: testEnv.DB,
      settlementId: pay1.settlementId,
      accountId: wallet1.accountId,
      commandKey: "cmd_rev002_rec_full",
      requestId: "req_rev002_rec_full",
    });
    expect(reconcileAfterFull.ok).toBe(false);
    expect(await getAccountBalance(wallet1.accountId)).toBe(0);
    const detail1 = await getBillDetail(testEnv.DB, s1.receivableId);
    expect(detail1?.bill.netSettledMinor).toBe(0);

    // Scenario B: Partial correction (3000 paid -> 1000 corrected -> 2000 legal remaining)
    const s2 = await setupSeedCarWithBill({});
    const wallet2 = await createAccount({
      db: testEnv.DB,
      name: "REV-002 Wallet B",
      accountKind: "wallet",
      currencyCode: "CNY",
      balanceEnabled: true,
      initialBalanceMinor: 0,
      requestId: "req_rev002_w2",
    });
    if (!wallet2.ok) throw new Error(wallet2.message);

    const pay2 = await recordBillPayment({
      db: testEnv.DB,
      billId: s2.receivableId,
      billMinor: 3000,
      source: "self_reported",
      accountId: null,
      commandKey: "cmd_rev002_pay2",
      requestId: "req_rev002_pay2",
    });
    if (!pay2.ok) throw new Error(pay2.message);

    const corrPart = await refundOrCorrectBill({
      db: testEnv.DB,
      billId: s2.receivableId,
      kind: "correction",
      refundMinor: 1000,
      relatedSettlementId: pay2.settlementId,
      reason: "Partial error correction",
      commandKey: "cmd_rev002_corr_part",
      requestId: "req_rev002_corr_part",
    });
    expect(corrPart.ok).toBe(true);

    // Over-reconciling 3000 MUST be rejected
    const overRec = await reconcileSettlement({
      db: testEnv.DB,
      settlementId: pay2.settlementId,
      accountId: wallet2.accountId,
      accountMinor: 3000,
      commandKey: "cmd_rev002_rec_over",
      requestId: "req_rev002_rec_over",
    });
    expect(overRec.ok).toBe(false);
    expect(await getAccountBalance(wallet2.accountId)).toBe(0);

    // Reconciling without explicit amount caps to remaining 2000
    const okRec = await reconcileSettlement({
      db: testEnv.DB,
      settlementId: pay2.settlementId,
      accountId: wallet2.accountId,
      commandKey: "cmd_rev002_rec_part_ok",
      requestId: "req_rev002_rec_part_ok",
    });
    expect(okRec.ok).toBe(true);
    expect(await getAccountBalance(wallet2.accountId)).toBe(2000);

    // Duplicate reconcile with a new commandKey MUST be rejected with zero extra credit
    const dupRec = await reconcileSettlement({
      db: testEnv.DB,
      settlementId: pay2.settlementId,
      accountId: wallet2.accountId,
      commandKey: "cmd_rev002_rec_dup",
      requestId: "req_rev002_rec_dup",
    });
    expect(dupRec.ok).toBe(false);
    expect(await getAccountBalance(wallet2.accountId)).toBe(2000);

    // Scenario C: Concurrent reconcile and full correction MUST remain consistent
    const s3 = await setupSeedCarWithBill({});
    const wallet3 = await createAccount({
      db: testEnv.DB,
      name: "REV-002 Wallet C",
      accountKind: "wallet",
      currencyCode: "CNY",
      balanceEnabled: true,
      initialBalanceMinor: 0,
      requestId: "req_rev002_w3",
    });
    if (!wallet3.ok) throw new Error(wallet3.message);

    const pay3 = await recordBillPayment({
      db: testEnv.DB,
      billId: s3.receivableId,
      billMinor: 3000,
      source: "self_reported",
      accountId: null,
      commandKey: "cmd_rev002_pay3",
      requestId: "req_rev002_pay3",
    });
    if (!pay3.ok) throw new Error(pay3.message);

    await Promise.all([
      reconcileSettlement({
        db: testEnv.DB,
        settlementId: pay3.settlementId,
        accountId: wallet3.accountId,
        commandKey: "cmd_rev002_conc_rec",
        requestId: "req_rev002_conc_rec",
      }),
      refundOrCorrectBill({
        db: testEnv.DB,
        billId: s3.receivableId,
        kind: "correction",
        refundMinor: 3000,
        relatedSettlementId: pay3.settlementId,
        reason: "Concurrent correction",
        commandKey: "cmd_rev002_conc_corr",
        requestId: "req_rev002_conc_corr",
      }),
    ]);

    const detail3 = await getBillDetail(testEnv.DB, s3.receivableId);
    const bal3 = await getAccountBalance(wallet3.accountId);
    // Either reconcile won (net=3000, bal=3000) or correction won (net=0, bal=0) — never net=0 with bal=3000!
    expect(bal3).toBe(detail3?.bill.netSettledMinor);
  });

  it("REV-003: prevents manual CNY override on foreign refund outflows and verifies cross-currency refund with fee", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    await testEnv.DB.batch(buildReferenceSeedStatements(testEnv.DB));

    // 1) Foreign PHP account: 10000 PHP minor, known CNY cost pool 1000 minor (rate 0.1)
    const phpAcct = await createAccount({
      db: testEnv.DB,
      name: "REV-003 PHP Pool",
      accountKind: "wallet",
      currencyCode: "PHP",
      balanceEnabled: true,
      initialBalanceMinor: 10000,
      initialPurchaseCostMinor: 1000,
      requestId: "req_rev003_php",
    });
    if (!phpAcct.ok) throw new Error(phpAcct.message);

    // Create a PHP receivable bill and settle it into an unknown account first (or CNY)
    const sub = await createSubscription({
      db: testEnv.DB,
      name: "REV-003 PHP Car Sub",
      businessType: "shared_host",
      billingMode: "one_time",
      amountMinor: 10000,
      currencyCode: "PHP",
      anchorDate: "2026-12-01",
      defaultAccountId: phpAcct.accountId,
      requestId: "req_rev003_sub",
    });
    if (!sub.ok) throw new Error(sub.message);
    const car = await createCar({
      db: testEnv.DB,
      subscriptionId: sub.subscriptionId,
      title: "REV-003 PHP Car",
      totalCapacity: 2,
      reservedOwnerSeats: 1,
      reservedPendingSeats: 0,
      disabledSeats: 0,
      defaultAmountMinor: 5000,
      currencyCode: "PHP",
      requestId: "req_rev003_car",
    });
    const mem = await createMember({ db: testEnv.DB, displayName: "Bob", requestId: "req_rev003_m" });
    if (!car.ok || !mem.ok) throw new Error("Setup failed");
    await joinCarMember({
      db: testEnv.DB,
      carId: car.carId,
      memberId: mem.member.id,
      startDate: "2026-12-01",
      anchorDate: "2026-12-01",
      joinChargeMode: "full_current",
      requestId: "req_rev003_join",
    });
    await issueDueBills({ db: testEnv.DB, asOfDate: "2026-12-01", requestId: "req_rev003_issue" });

    const recBill = await testEnv.DB.prepare(
      `SELECT id FROM bills WHERE direction = 'receivable' AND currency_code = 'PHP' LIMIT 1`,
    ).first<{ id: string }>();
    const payBill = await testEnv.DB.prepare(
      `SELECT id FROM bills WHERE direction = 'payable' AND currency_code = 'PHP' LIMIT 1`,
    ).first<{ id: string }>();
    if (!recBill || !payBill) throw new Error("Missing PHP bills");

    const recPay = await recordBillPayment({
      db: testEnv.DB,
      billId: recBill.id,
      billMinor: 5000,
      source: "manual_verified",
      accountId: null,
      commandKey: "cmd_rev003_rec_pay",
      requestId: "req_rev003_rec_pay",
    });
    if (!recPay.ok) throw new Error(recPay.message);

    // Attempt to refund 1000 PHP from phpAcct with bogus manual baseCostMinor=900 -> MUST be rejected!
    const badRefund = await refundOrCorrectBill({
      db: testEnv.DB,
      billId: recBill.id,
      kind: "refund",
      refundMinor: 1000,
      accountId: phpAcct.accountId,
      accountMinor: 1000,
      baseCostMinor: 900,
      relatedSettlementId: recPay.settlementId,
      reason: "Attempted manual cost override",
      commandKey: "cmd_rev003_bad_override",
      requestId: "req_rev003_bad_override",
    });
    expect(badRefund.ok).toBe(false);
    const stateAfterBad = await readAccountWeightedState(testEnv.DB, phpAcct.accountId);
    expect(stateAfterBad?.balanceMinor).toBe(10000);
    expect(stateAfterBad?.costPoolBaseMinor).toBe(1000);

    // Refund 1000 PHP from phpAcct cleanly -> deducts weighted cost 100, leaving balance 9000 & cost pool 900
    const goodRefund = await refundOrCorrectBill({
      db: testEnv.DB,
      billId: recBill.id,
      kind: "refund",
      refundMinor: 1000,
      accountId: phpAcct.accountId,
      accountMinor: 1000,
      relatedSettlementId: recPay.settlementId,
      reason: "Weighted cost refund outflow",
      commandKey: "cmd_rev003_good_outflow",
      requestId: "req_rev003_good_outflow",
    });
    expect(goodRefund.ok).toBe(true);
    const stateAfterGood = await readAccountWeightedState(testEnv.DB, phpAcct.accountId);
    expect(stateAfterGood?.balanceMinor).toBe(9000);
    expect(stateAfterGood?.costPoolBaseMinor).toBe(900);

    // 2) Cross-currency payable refund with fee:
    // Top up phpAcct to 11000 PHP / 1100 CNY (rate stays 0.1) so we can pay 10000 PHP + 1000 PHP fee
    const topup = await rechargeAccount({
      db: testEnv.DB,
      accountId: phpAcct.accountId,
      amountMinor: 2000,
      purchaseCostMinor: 200,
      purchaseCostCurrencyCode: "CNY",
      commandKey: "cmd_rev003_topup",
      requestId: "req_rev003_topup",
    });
    expect(topup.ok).toBe(true);

    const cnyWallet = await createAccount({
      db: testEnv.DB,
      name: "REV-003 CNY Refund Wallet",
      accountKind: "wallet",
      currencyCode: "CNY",
      balanceEnabled: true,
      initialBalanceMinor: 0,
      requestId: "req_rev003_cny",
    });
    if (!cnyWallet.ok) throw new Error(cnyWallet.message);

    const payPhp = await recordBillPayment({
      db: testEnv.DB,
      billId: payBill.id,
      billMinor: 10000,
      source: "manual_verified",
      accountId: phpAcct.accountId,
      accountMinor: 10000,
      feeMinor: 1000,
      commandKey: "cmd_rev003_pay_php",
      requestId: "req_rev003_pay_php",
    });
    if (!payPhp.ok) throw new Error(payPhp.message);

    // Refund 5000 PHP bill into CNY wallet: actual 450 CNY received, 20 CNY fee
    const crossRefund = await refundOrCorrectBill({
      db: testEnv.DB,
      billId: payBill.id,
      kind: "refund",
      refundMinor: 5000,
      accountId: cnyWallet.accountId,
      accountMinor: 450,
      feeMinor: 20,
      relatedSettlementId: payPhp.settlementId,
      reason: "Cross-currency refund to CNY with fee",
      commandKey: "cmd_rev003_cross_refund",
      requestId: "req_rev003_cross_refund",
    });
    expect(crossRefund.ok).toBe(true);
    expect(await getAccountBalance(cnyWallet.accountId)).toBe(430);
    const payDetail = await getBillDetail(testEnv.DB, payBill.id);
    expect(payDetail?.bill.netSettledMinor).toBe(5000);

    // Financial report net expense = 1000 (payment) + 100 (payment fee) - 450 (CNY refund) + 20 (refund fee) = 670
    const rep = await computeFinancialReport(testEnv.DB, {
      basis: "cash",
      granularity: "month",
      startDate: "2026-12-01",
      endDate: "2026-12-31",
    });
    expect(rep.summary.costBase.totalMinor).toBe(670);
  });
});
