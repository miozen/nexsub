import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAccount,
  listAccounts,
  transferBetweenAccounts,
} from "../../src/worker/db/accounts";
import { issueDueBills } from "../../src/worker/db/bills";
import { createCar, joinCarMember } from "../../src/worker/db/cars";
import { createMember } from "../../src/worker/db/members";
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
      baseCostMinor: 4920, // 49.20 CNY statistical base cost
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
    expect(s?.baseCostMinor).toBe(4920);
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
});
