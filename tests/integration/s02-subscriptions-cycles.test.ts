import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ApiSuccess,
  BillItem,
  SessionStatusData,
  SubscriptionItem,
} from "../../src/shared/api";
import {
  addDays,
  computeOccurrenceStart,
  getLocalDateInTimezone,
} from "../../src/domain/cycles/calendar";
import { issueDueBills, listBills } from "../../src/worker/db/bills";
import type { WorkerBindings } from "../../src/worker/env";
import { createApp } from "../../src/worker/http/app";

type D1Migration = Parameters<typeof applyD1Migrations>[1][number];

interface TestEnv extends WorkerBindings {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;
const BOOTSTRAP_SECRET = "bootstrap-secret-synthetic-99887766";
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

describe("S02 Subscriptions, Billing Modes, Cycles, Pause/Resume, and Overdue (AC-02/05, AC-H05, AC-M03, AC-M07)", () => {
  it("supports multiple instances, free/one_time/lifetime rules, and idempotent advance issue", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const app = createApp();
    const client = await authClient(app);

    const headers = {
      "Content-Type": "application/json",
      Cookie: client.cookie,
      "X-CSRF-Token": client.csrf,
    };

    // Two instances on the same platform (YouTube) + one_time + lifetime + free
    const createSub = async (payload: Record<string, unknown>) => {
      const r = await app.fetch(
        new Request("https://nexsub.local/api/v1/subscriptions", {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
        }),
        client.env,
      );
      expect(r.status).toBe(201);
      return ((await r.json()) as ApiSuccess<{ subscriptionId: string }>).data
        .subscriptionId;
    };

    const freeSubId = await createSub({
      name: "YouTube Free Tier",
      platformId: "plat_youtube",
      businessType: "personal",
      billingMode: "free",
      amountMinor: 999, // Must be forced to 0
      currencyCode: "CNY",
      anchorDate: "2026-12-01",
    });

    const oneTimeSubId = await createSub({
      name: "Software One-Time",
      platformId: "plat_apple",
      businessType: "personal",
      billingMode: "one_time",
      amountMinor: 19800,
      currencyCode: "CNY",
      anchorDate: "2026-12-10",
    });

    const lifetimeSubId = await createSub({
      name: "Lifetime License",
      businessType: "shared_participant",
      billingMode: "lifetime",
      amountMinor: 29900,
      currencyCode: "CNY",
      anchorDate: "2026-12-10",
    });

    const recurringSubId = await createSub({
      name: "YouTube Family",
      platformId: "plat_youtube",
      businessType: "shared_host",
      billingMode: "recurring",
      amountMinor: 3900,
      currencyCode: "USD",
      anchorDate: "2026-12-24",
      cycleUnit: "month",
      cycleInterval: 1,
      leadDaysOverride: 7,
      dueOffsetDaysOverride: 2,
    });

    // Verify free forced to 0
    const listResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/subscriptions", {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    const subs = ((await listResp.json()) as ApiSuccess<SubscriptionItem[]>).data;
    expect(subs.find((s) => s.id === freeSubId)?.amountMinor).toBe(0);

    // Issue due bills as of 2026-12-17 (exact issueDate for Dec 24 with 7 lead days!)
    const issue1 = await app.fetch(
      new Request("https://nexsub.local/api/v1/bills/issue-due", {
        method: "POST",
        headers,
        body: JSON.stringify({ asOfDate: "2026-12-17" }),
      }),
      client.env,
    );
    expect(issue1.status).toBe(200);
    const counts1 = (
      (await issue1.json()) as ApiSuccess<{ generatedPayableCount: number }>
    ).data;
    // one_time (1) + lifetime (1) + recurring (1) = 3; free = 0!
    expect(counts1.generatedPayableCount).toBe(3);

    // Re-running issue-due must generate 0 duplicates (AC-M03)
    const issue2 = await app.fetch(
      new Request("https://nexsub.local/api/v1/bills/issue-due", {
        method: "POST",
        headers,
        body: JSON.stringify({ asOfDate: "2026-12-25" }),
      }),
      client.env,
    );
    const counts2 = (
      (await issue2.json()) as ApiSuccess<{ generatedPayableCount: number }>
    ).data;
    expect(counts2.generatedPayableCount).toBe(0);

    // Manual advance issue next recurring period (2027-01-24)
    const advResp = await app.fetch(
      new Request(
        `https://nexsub.local/api/v1/subscriptions/${recurringSubId}/issue`,
        { method: "POST", headers },
      ),
      client.env,
    );
    expect(advResp.status).toBe(200);
    const advBody = (
      (await advResp.json()) as ApiSuccess<{ issuedStartDate: string }>
    ).data;
    expect(advBody.issuedStartDate).toBe("2027-01-24");

    // Subsequent due run covering 2027-01-24 must NOT duplicate the manually issued bill
    await issueDueBills({
      db: testEnv.DB,
      asOfDate: "2027-01-20",
      requestId: "req_test",
    });

    const allBills = await listBills(testEnv.DB, { direction: "payable" });
    expect(allBills.filter((b) => b.subjectId === freeSubId)).toHaveLength(0);
    expect(allBills.filter((b) => b.subjectId === oneTimeSubId)).toHaveLength(1);
    expect(allBills.filter((b) => b.subjectId === lifetimeSubId)).toHaveLength(1);
    expect(allBills.filter((b) => b.subjectId === recurringSubId)).toHaveLength(2);
  });

  it("handles pause/resume without back-charging paused cycles, schedule revisions, and timezone overdue", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const app = createApp();
    const client = await authClient(app);

    const headers = {
      "Content-Type": "application/json",
      Cookie: client.cookie,
      "X-CSRF-Token": client.csrf,
    };

    const createResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/subscriptions", {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "Spotify Solo",
          platformId: "plat_spotify",
          businessType: "personal",
          billingMode: "recurring",
          amountMinor: 1800,
          currencyCode: "CNY",
          anchorDate: "2026-10-31",
          cycleUnit: "month",
          cycleInterval: 1,
          leadDaysOverride: 7,
          dueOffsetDaysOverride: 2,
        }),
      }),
      client.env,
    );
    const subId = (
      (await createResp.json()) as ApiSuccess<{ subscriptionId: string }>
    ).data.subscriptionId;

    // Pause immediately -> issuing due bills up to 2026-12-30 must generate 0 bills
    const pauseResp = await app.fetch(
      new Request(`https://nexsub.local/api/v1/subscriptions/${subId}/pause`, {
        method: "POST",
        headers,
        body: JSON.stringify({ expectedVersion: 1 }),
      }),
      client.env,
    );
    expect(pauseResp.status).toBe(200);

    const duringPause = await issueDueBills({
      db: testEnv.DB,
      asOfDate: "2026-12-30",
      requestId: "req_pause",
    });
    expect(duringPause.generatedPayableCount).toBe(0);

    // Resume with new anchor 2027-01-31 -> generates Jan 31 (and Feb 28 / Mar 31 anchor recovery!)
    const resumeResp = await app.fetch(
      new Request(`https://nexsub.local/api/v1/subscriptions/${subId}/resume`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          expectedVersion: 2,
          resumeAnchorDate: "2027-01-31",
        }),
      }),
      client.env,
    );
    expect(resumeResp.status).toBe(200);

    // Fault catch-up up to 2027-03-25 (issueDate for Mar 31 is Mar 24)
    const afterResume = await issueDueBills({
      db: testEnv.DB,
      asOfDate: "2027-03-25",
      requestId: "req_catchup",
    });
    expect(afterResume.generatedPayableCount).toBe(3);

    const bills = await listBills(testEnv.DB, { subjectId: subId });
    expect(bills.map((b) => b.serviceStartDate).sort()).toEqual([
      "2027-01-31",
      "2027-02-28",
      "2027-03-31",
    ]);

    // Check timezone overdue boundary on 2027-01-31 bill (dueDate = 2027-01-29)
    const onDueEvening = await listBills(testEnv.DB, {
      subjectId: subId,
      asOfInstant: new Date("2027-01-29T15:50:00.000Z"), // 23:50 Asia/Shanghai on Jan 29
    });
    const janBillEvening = onDueEvening.find(
      (b) => b.serviceStartDate === "2027-01-31",
    ) as BillItem;
    expect(janBillEvening.isOverdue).toBe(false);

    const afterDueMidnight = await listBills(testEnv.DB, {
      subjectId: subId,
      asOfInstant: new Date("2027-01-29T16:05:00.000Z"), // 00:05 Asia/Shanghai on Jan 30
    });
    const janBillOverdue = afterDueMidnight.find(
      (b) => b.serviceStartDate === "2027-01-31",
    ) as BillItem;
    expect(janBillOverdue.isOverdue).toBe(true);

    // Revise cycle without priceConfirmed must fail with 422
    const unconfirmedRev = await app.fetch(
      new Request(
        `https://nexsub.local/api/v1/subscriptions/${subId}/revise-schedule`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            expectedVersion: 3,
            effectiveFrom: "2027-04-30",
            cycleUnit: "quarter",
            cycleInterval: 1,
            amountMinor: 5000,
            currencyCode: "CNY",
            priceConfirmed: false,
          }),
        },
      ),
      client.env,
    );
    expect(unconfirmedRev.status).toBe(422);

    // Confirmed revision succeeds and leaves already-issued 1800 minor bills untouched
    const confirmedRev = await app.fetch(
      new Request(
        `https://nexsub.local/api/v1/subscriptions/${subId}/revise-schedule`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            expectedVersion: 3,
            effectiveFrom: "2027-04-30",
            cycleUnit: "quarter",
            cycleInterval: 1,
            amountMinor: 5000,
            currencyCode: "CNY",
            priceConfirmed: true,
          }),
        },
      ),
      client.env,
    );
    expect(confirmedRev.status).toBe(200);

    const billsAfterRev = await listBills(testEnv.DB, { subjectId: subId });
    expect(billsAfterRev.every((b) => b.originalAmountMinor === 1800)).toBe(true);
  });

  it("supports full unbilled edit, hard delete without bills/cars, and blocks hard delete once bills exist", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const app = createApp();
    const client = await authClient(app);

    const headers = {
      "Content-Type": "application/json",
      Cookie: client.cookie,
      "X-CSRF-Token": client.csrf,
    };

    const createResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/subscriptions", {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "YouTube PH Mistyped",
          businessType: "personal",
          billingMode: "recurring",
          amountMinor: 270,
          currencyCode: "TRY",
          anchorDate: "2026-12-10",
          cycleUnit: "month",
          cycleInterval: 1,
        }),
      }),
      client.env,
    );
    expect(createResp.status).toBe(201);
    const subId = ((await createResp.json()) as ApiSuccess<{ subscriptionId: string }>).data
      .subscriptionId;

    // Unbilled subscription can edit currency, amount, platform, anchorDate, planName, notes
    const patchResp = await app.fetch(
      new Request(`https://nexsub.local/api/v1/subscriptions/${subId}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          expectedVersion: 1,
          name: "YouTube PH",
          platformId: "plat_youtube",
          regionCode: "PH",
          planName: "Family",
          currencyCode: "PHP",
          amountMinor: 27000,
          anchorDate: "2026-12-15",
          cycleUnit: "month",
          cycleInterval: 1,
          notes: "GCash 自动扣款",
        }),
      }),
      client.env,
    );
    expect(patchResp.status).toBe(200);

    const list1 = await app.fetch(
      new Request("https://nexsub.local/api/v1/subscriptions", {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    const item1 = ((await list1.json()) as ApiSuccess<SubscriptionItem[]>).data.find(
      (s) => s.id === subId,
    )!;
    expect(item1.currencyCode).toBe("PHP");
    expect(item1.amountMinor).toBe(27000);
    expect(item1.planName).toBe("Family");
    expect(item1.billCount).toBe(0);
    expect(item1.schedule?.anchorDate).toBe("2026-12-15");

    // Delete works cleanly before any bills or cars exist
    const delUnbilled = await app.fetch(
      new Request(`https://nexsub.local/api/v1/subscriptions/${subId}`, {
        method: "DELETE",
        headers,
        body: JSON.stringify({ expectedVersion: item1.version }),
      }),
      client.env,
    );
    expect(delUnbilled.status).toBe(200);

    const list2 = await app.fetch(
      new Request("https://nexsub.local/api/v1/subscriptions", {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    expect(((await list2.json()) as ApiSuccess<SubscriptionItem[]>).data).toHaveLength(0);

    // Create another subscription, issue a bill, then verify PATCH amount and DELETE are blocked (422)
    const create2 = await app.fetch(
      new Request("https://nexsub.local/api/v1/subscriptions", {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "Spotify PH",
          businessType: "personal",
          billingMode: "recurring",
          amountMinor: 14900,
          currencyCode: "PHP",
          anchorDate: "2026-12-16",
          cycleUnit: "month",
          cycleInterval: 1,
        }),
      }),
      client.env,
    );
    const sub2Id = ((await create2.json()) as ApiSuccess<{ subscriptionId: string }>).data
      .subscriptionId;

    const advResp = await app.fetch(
      new Request(`https://nexsub.local/api/v1/subscriptions/${sub2Id}/issue`, {
        method: "POST",
        headers,
      }),
      client.env,
    );
    expect(advResp.status).toBe(200);

    const blockedPatch = await app.fetch(
      new Request(`https://nexsub.local/api/v1/subscriptions/${sub2Id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          expectedVersion: 1,
          amountMinor: 19900,
        }),
      }),
      client.env,
    );
    expect(blockedPatch.status).toBe(422);

    const blockedDelete = await app.fetch(
      new Request(`https://nexsub.local/api/v1/subscriptions/${sub2Id}`, {
        method: "DELETE",
        headers,
        body: JSON.stringify({ expectedVersion: 1 }),
      }),
      client.env,
    );
    expect(blockedDelete.status).toBe(422);

    // Basic name/notes PATCH on billed subscription must still succeed cleanly without 422
    const safeBasicPatch = await app.fetch(
      new Request(`https://nexsub.local/api/v1/subscriptions/${sub2Id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          expectedVersion: 1,
          name: "Spotify PH Updated",
          notes: "Only notes updated",
        }),
      }),
      client.env,
    );
    expect(safeBasicPatch.status).toBe(200);

    // Void the pending bill, then deleting the miscreated subscription succeeds while voided bill snapshot remains preserved (D281)
    const sub2Bills = await listBills(testEnv.DB, { subjectId: sub2Id });
    expect(sub2Bills).toHaveLength(1);
    const voidResp = await app.fetch(
      new Request(`https://nexsub.local/api/v1/bills/${sub2Bills[0]!.id}/void`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          reason: "误建订阅先作废",
          expectedBillVersion: sub2Bills[0]!.version,
          commandKey: "cmd_void_sub2_for_delete",
        }),
      }),
      client.env,
    );
    expect(voidResp.status).toBe(200);

    const deleteAfterVoid = await app.fetch(
      new Request(`https://nexsub.local/api/v1/subscriptions/${sub2Id}`, {
        method: "DELETE",
        headers,
        body: JSON.stringify({ expectedVersion: 2 }),
      }),
      client.env,
    );
    expect(deleteAfterVoid.status).toBe(200);

    const preservedBills = await listBills(testEnv.DB, { subjectId: sub2Id });
    expect(preservedBills).toHaveLength(1);
    expect(preservedBills[0]?.status).toBe("voided");
    expect(preservedBills[0]?.titleSnapshot).toContain("Spotify PH");
  });

  it("advances past bill dates when advancePastPeriods is true and recomputes cleanly when cycle changes 2m -> 1m", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const app = createApp();
    const client = await authClient(app);

    const headers = {
      "Content-Type": "application/json",
      Cookie: client.cookie,
      "X-CSRF-Token": client.csrf,
    };

    const localToday = getLocalDateInTimezone("Asia/Shanghai");
    const pastAnchor = addDays(localToday, -9);

    const createResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/subscriptions", {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "Bi-Monthly Sub",
          businessType: "personal",
          billingMode: "recurring",
          amountMinor: 27000,
          currencyCode: "PHP",
          anchorDate: pastAnchor,
          cycleUnit: "month",
          cycleInterval: 2,
          advancePastPeriods: true,
        }),
      }),
      client.env,
    );
    expect(createResp.status).toBe(201);
    const subId = ((await createResp.json()) as ApiSuccess<{ subscriptionId: string }>).data
      .subscriptionId;

    const list1 = await app.fetch(
      new Request("https://nexsub.local/api/v1/subscriptions", {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    const sub1 = ((await list1.json()) as ApiSuccess<SubscriptionItem[]>).data.find(
      (s) => s.id === subId,
    )!;
    expect(sub1.schedule?.nextIndex).toBe(1);
    expect(sub1.schedule?.nextStartDate).toBe(
      computeOccurrenceStart(pastAnchor, "month", 2, 1),
    );

    // Now edit cycle from every 2 months -> every 1 month
    const editResp = await app.fetch(
      new Request(`https://nexsub.local/api/v1/subscriptions/${subId}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          expectedVersion: sub1.version,
          cycleUnit: "month",
          cycleInterval: 1,
          advancePastPeriods: true,
        }),
      }),
      client.env,
    );
    expect(editResp.status).toBe(200);

    const list2 = await app.fetch(
      new Request("https://nexsub.local/api/v1/subscriptions", {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    const sub2 = ((await list2.json()) as ApiSuccess<SubscriptionItem[]>).data.find(
      (s) => s.id === subId,
    )!;
    expect(sub2.schedule?.cycleInterval).toBe(1);
    expect(sub2.schedule?.nextIndex).toBe(1);
    expect(sub2.schedule?.nextStartDate).toBe(
      computeOccurrenceStart(pastAnchor, "month", 1, 1),
    );

    // Archive and then unarchive (restore) subscription safely
    const archiveResp = await app.fetch(
      new Request(`https://nexsub.local/api/v1/subscriptions/${subId}/archive`, {
        method: "POST",
        headers,
        body: JSON.stringify({ expectedVersion: sub2.version }),
      }),
      client.env,
    );
    expect(archiveResp.status).toBe(200);

    const listArchived = await app.fetch(
      new Request("https://nexsub.local/api/v1/subscriptions", {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    const archivedItem = ((await listArchived.json()) as ApiSuccess<SubscriptionItem[]>).data.find(
      (s) => s.id === subId,
    )!;
    expect(archivedItem.status).toBe("archived");
    expect(archivedItem.schedule?.status).toBe("ended");

    const unarchiveResp = await app.fetch(
      new Request(`https://nexsub.local/api/v1/subscriptions/${subId}/unarchive`, {
        method: "POST",
        headers,
        body: JSON.stringify({ expectedVersion: archivedItem.version }),
      }),
      client.env,
    );
    expect(unarchiveResp.status).toBe(200);

    const listRestored = await app.fetch(
      new Request("https://nexsub.local/api/v1/subscriptions", {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    const restoredItem = ((await listRestored.json()) as ApiSuccess<SubscriptionItem[]>).data.find(
      (s) => s.id === subId,
    )!;
    expect(restoredItem.status).toBe("active");
    expect(restoredItem.schedule?.status).toBe("active");
    expect(restoredItem.schedule?.nextStartDate).toBe(
      computeOccurrenceStart(pastAnchor, "month", 1, 1),
    );

    // Unarchiving an active subscription must be rejected with 422
    const unarchiveActive = await app.fetch(
      new Request(`https://nexsub.local/api/v1/subscriptions/${subId}/unarchive`, {
        method: "POST",
        headers,
        body: JSON.stringify({ expectedVersion: restoredItem.version }),
      }),
      client.env,
    );
    expect(unarchiveActive.status).toBe(422);
  });
});
