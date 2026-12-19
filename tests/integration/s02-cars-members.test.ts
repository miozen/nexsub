import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type {
  ApiSuccess,
  BillBatchItem,
  CarItem,
  MemberItem,
  MembershipItem,
  SessionStatusData,
} from "../../src/shared/api";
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

describe("S02 Cars, Concurrent Seats, Join/Leave, Batches, and Global Members (AC-M01/M02/M08, AC-03/04)", () => {
  it("prevents two concurrent requests from grabbing the last available seat (AC-M02)", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const app = createApp();
    const client = await authClient(app);
    const headers = {
      "Content-Type": "application/json",
      Cookie: client.cookie,
      "X-CSRF-Token": client.csrf,
    };

    // Free shared_host subscription with a paid car (AC-M03!)
    const subResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/subscriptions", {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "Shared Host Free Cost",
          businessType: "shared_host",
          billingMode: "free",
          amountMinor: 0,
          currencyCode: "CNY",
        }),
      }),
      client.env,
    );
    const subId = (
      (await subResp.json()) as ApiSuccess<{ subscriptionId: string }>
    ).data.subscriptionId;

    // Car with total=3, owner=1, pending=1 -> only 1 external seat available!
    const carResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/cars", {
        method: "POST",
        headers,
        body: JSON.stringify({
          subscriptionId: subId,
          title: "1-Seat Race Car",
          totalCapacity: 3,
          reservedOwnerSeats: 1,
          reservedPendingSeats: 1,
          disabledSeats: 0,
          defaultAmountMinor: 1500,
          currencyCode: "CNY",
        }),
      }),
      client.env,
    );
    const carId = ((await carResp.json()) as ApiSuccess<{ carId: string }>).data.carId;

    const createMember = async (displayName: string) => {
      const r = await app.fetch(
        new Request("https://nexsub.local/api/v1/members", {
          method: "POST",
          headers,
          body: JSON.stringify({ displayName }),
        }),
        client.env,
      );
      return ((await r.json()) as ApiSuccess<MemberItem>).data.id;
    };

    const m1 = await createMember("Racer One");
    const m2 = await createMember("Racer Two");

    // Two concurrent requests race for the last seat (even without expectedCarVersion!)
    const [j1, j2] = await Promise.all([
      app.fetch(
        new Request(`https://nexsub.local/api/v1/cars/${carId}/memberships`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            memberId: m1,
            platformAccount: "one@example.com",
            startDate: "2026-12-15",
            joinChargeMode: "full_current",
          }),
        }),
        client.env,
      ),
      app.fetch(
        new Request(`https://nexsub.local/api/v1/cars/${carId}/memberships`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            memberId: m2,
            platformAccount: "two@example.com",
            startDate: "2026-12-15",
            joinChargeMode: "full_current",
          }),
        }),
        client.env,
      ),
    ]);

    expect([j1.status, j2.status].sort()).toEqual([201, 409]);

    const carsList = await app.fetch(
      new Request("https://nexsub.local/api/v1/cars", {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    const car = ((await carsList.json()) as ApiSuccess<CarItem[]>).data[0];
    expect(car?.seats.occupiedSeats).toBe(1);
    expect(car?.seats.availableSeats).toBe(0);
  });

  it("handles immediate/scheduled leave, conflict flagging, re-join, and compatible bill batching (AC-M01/M02)", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const app = createApp();
    const client = await authClient(app);
    const headers = {
      "Content-Type": "application/json",
      Cookie: client.cookie,
      "X-CSRF-Token": client.csrf,
    };

    const subResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/subscriptions", {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "Netflix 4K",
          platformId: "plat_netflix",
          businessType: "shared_host",
          billingMode: "recurring",
          amountMinor: 6000,
          currencyCode: "CNY",
          anchorDate: "2026-12-01",
        }),
      }),
      client.env,
    );
    const subId = (
      (await subResp.json()) as ApiSuccess<{ subscriptionId: string }>
    ).data.subscriptionId;

    const carResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/cars", {
        method: "POST",
        headers,
        body: JSON.stringify({
          subscriptionId: subId,
          title: "Netflix Car",
          totalCapacity: 5,
          reservedOwnerSeats: 1,
          reservedPendingSeats: 0,
          disabledSeats: 0,
          defaultAmountMinor: 1500,
          currencyCode: "CNY",
        }),
      }),
      client.env,
    );
    const carId = ((await carResp.json()) as ApiSuccess<{ carId: string }>).data.carId;

    const mkMember = async (name: string) => {
      const r = await app.fetch(
        new Request("https://nexsub.local/api/v1/members", {
          method: "POST",
          headers,
          body: JSON.stringify({ displayName: name }),
        }),
        client.env,
      );
      return ((await r.json()) as ApiSuccess<MemberItem>).data.id;
    };
    const mA = await mkMember("Alice Quarterly");
    const mB = await mkMember("Bob Yearly");
    const mC = await mkMember("Charlie USD");

    // Member A: quarterly starting 2027-01-01, full_current
    const joinA = await app.fetch(
      new Request(`https://nexsub.local/api/v1/cars/${carId}/memberships`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          memberId: mA,
          platformAccount: "alice@example.com",
          startDate: "2027-01-01",
          anchorDate: "2027-01-01",
          cycleUnit: "quarter",
          cycleInterval: 1,
          joinChargeMode: "full_current",
          priceMinorOverride: 4500,
          priceConfirmed: true,
        }),
      }),
      client.env,
    );
    expect(joinA.status).toBe(201);
    const mshipAId = (
      (await joinA.json()) as ApiSuccess<{ membershipId: string }>
    ).data.membershipId;

    // Member B: yearly starting same 2027-01-01, same currency & due rule -> MUST merge into SAME batch!
    const joinB = await app.fetch(
      new Request(`https://nexsub.local/api/v1/cars/${carId}/memberships`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          memberId: mB,
          platformAccount: "bob@example.com",
          startDate: "2027-01-01",
          anchorDate: "2027-01-01",
          cycleUnit: "year",
          cycleInterval: 1,
          joinChargeMode: "full_current",
          priceMinorOverride: 16000,
          priceConfirmed: true,
        }),
      }),
      client.env,
    );
    expect(joinB.status).toBe(201);

    // Member C: different currency (USD) on same startDate -> MUST be separate batch!
    const joinC = await app.fetch(
      new Request(`https://nexsub.local/api/v1/cars/${carId}/memberships`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          memberId: mC,
          platformAccount: "charlie@example.com",
          startDate: "2027-01-01",
          anchorDate: "2027-01-01",
          cycleUnit: "month",
          cycleInterval: 1,
          joinChargeMode: "full_current",
          currencyOverride: "USD",
          priceMinorOverride: 500,
          priceConfirmed: true,
        }),
      }),
      client.env,
    );
    expect(joinC.status).toBe(201);

    const batchesResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/bill-batches", {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    const batches = (
      (await batchesResp.json()) as ApiSuccess<BillBatchItem[]>
    ).data;
    expect(batches).toHaveLength(2);
    const cnyBatch = batches.find((b) => b.currencyCode === "CNY");
    expect(cnyBatch?.billCount).toBe(2);
    expect(cnyBatch?.totalOriginalMinor).toBe(20500);
    // Quarterly and yearly keep their own distinct end dates
    expect(
      cnyBatch?.bills.map((b) => b.serviceEndDate).sort(),
    ).toEqual(["2027-04-01", "2028-01-01"]);

    // Scheduled leave for Member A on 2027-01-01 -> flags pre-issued 2027-01-01 bill as leaveConflict!
    const leaveResp = await app.fetch(
      new Request(
        `https://nexsub.local/api/v1/memberships/${mshipAId}/leave`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            effectiveDate: "2027-01-01",
            expectedVersion: 1,
          }),
        },
      ),
      client.env,
    );
    expect(leaveResp.status).toBe(200);
    const billsA = await listBills(testEnv.DB, { subjectId: mshipAId });
    expect(billsA[0]?.leaveConflict).toBe(true);

    // Leave no longer generates a platform removal pending todo (D280)
    const mshipsAfterLeaveResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/memberships", {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    const mshipsAfterLeave = (
      (await mshipsAfterLeaveResp.json()) as ApiSuccess<MembershipItem[]>
    ).data;
    expect(
      mshipsAfterLeave.find((m) => m.id === mshipAId)?.platformRemovalPending,
    ).toBe(false);

    // Finalize scheduled leave when date arrives -> releases seat, allows re-join as new membership
    const finalized = await issueDueBills({
      db: testEnv.DB,
      asOfDate: "2027-01-01",
      requestId: "req_finalize",
    });
    expect(finalized.endedScheduledLeavesCount).toBe(1);

    const rejoinResp = await app.fetch(
      new Request(`https://nexsub.local/api/v1/cars/${carId}/memberships`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          memberId: mA,
          platformAccount: "alice.new@example.com",
          startDate: "2027-02-01",
          joinChargeMode: "next_cycle",
        }),
      }),
      client.env,
    );
    expect(rejoinResp.status).toBe(201);

    const allMshipsResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/memberships", {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    const allMships = (
      (await allMshipsResp.json()) as ApiSuccess<MembershipItem[]>
    ).data;
    expect(allMships.filter((m) => m.memberId === mA)).toHaveLength(2);
  });

  it("keeps lossless long TG IDs separate even with identical nicknames (AC-M08 / AC-04)", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const app = createApp();
    const client = await authClient(app);
    const headers = {
      "Content-Type": "application/json",
      Cookie: client.cookie,
      "X-CSRF-Token": client.csrf,
    };

    const mkMember = async (displayName: string) => {
      const r = await app.fetch(
        new Request("https://nexsub.local/api/v1/members", {
          method: "POST",
          headers,
          body: JSON.stringify({ displayName }),
        }),
        client.env,
      );
      return ((await r.json()) as ApiSuccess<MemberItem>).data;
    };

    // Two distinct members sharing same TG display nickname "SameNick"
    const m1 = await mkMember("Alice-One");
    const m2 = await mkMember("Alice-Two");

    // Exceeds JS MAX_SAFE_INTEGER (9007199254740991)
    const longId1 = "9007199254740993001";
    const longId2 = "9007199254740993002";

    const b1 = await app.fetch(
      new Request(`https://nexsub.local/api/v1/members/${m1.id}/bind-tg`, {
        method: "POST",
        headers,
        body: JSON.stringify({ tgUserId: longId1, tgDisplayName: "SameNick" }),
      }),
      client.env,
    );
    expect(b1.status).toBe(200);

    // Binding same TG ID to m2 rejected with 409 CONFLICT
    const dupBind = await app.fetch(
      new Request(`https://nexsub.local/api/v1/members/${m2.id}/bind-tg`, {
        method: "POST",
        headers,
        body: JSON.stringify({ tgUserId: longId1, tgDisplayName: "SameNick" }),
      }),
      client.env,
    );
    expect(dupBind.status).toBe(409);

    const b2 = await app.fetch(
      new Request(`https://nexsub.local/api/v1/members/${m2.id}/bind-tg`, {
        method: "POST",
        headers,
        body: JSON.stringify({ tgUserId: longId2, tgDisplayName: "SameNick" }),
      }),
      client.env,
    );
    expect(b2.status).toBe(200);

    const listResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/members", {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    const members = ((await listResp.json()) as ApiSuccess<MemberItem[]>).data;
    expect(members.find((m) => m.id === m1.id)?.tgIdentity?.tgUserId).toBe(longId1);
    expect(members.find((m) => m.id === m2.id)?.tgIdentity?.tgUserId).toBe(longId2);
  });

  it("allows creating a car from any non-archived subscription without pre-coupling businessType", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const app = createApp();
    const client = await authClient(app);

    const headers = {
      "Content-Type": "application/json",
      Cookie: client.cookie,
      "X-CSRF-Token": client.csrf,
    };

    const subResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/subscriptions", {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "YouTube PH Plain",
          businessType: "personal",
          billingMode: "recurring",
          amountMinor: 27000,
          currencyCode: "PHP",
          anchorDate: "2026-12-15",
        }),
      }),
      client.env,
    );
    expect(subResp.status).toBe(201);
    const subId = ((await subResp.json()) as ApiSuccess<{ subscriptionId: string }>).data
      .subscriptionId;

    const carResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/cars", {
        method: "POST",
        headers,
        body: JSON.stringify({
          subscriptionId: subId,
          title: "YouTube PH 车",
          totalCapacity: 6,
          reservedOwnerSeats: 1,
          reservedPendingSeats: 0,
          disabledSeats: 0,
          defaultAmountMinor: 5000,
          currencyCode: "PHP",
        }),
      }),
      client.env,
    );
    expect(carResp.status).toBe(201);

    const subsList = await app.fetch(
      new Request("https://nexsub.local/api/v1/subscriptions", {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    const subs = ((await subsList.json()) as ApiSuccess<{ id: string; businessType: string; carId: string | null }[]>).data;
    const updated = subs.find((s) => s.id === subId);
    expect(updated?.businessType).toBe("shared_host");
    expect(updated?.carId).toBeTruthy();

    // Deleting unused car restores linked subscription businessType back to personal
    const carId = ((await carResp.json()) as ApiSuccess<{ carId: string }>).data.carId;
    const delCarResp = await app.fetch(
      new Request(`https://nexsub.local/api/v1/cars/${carId}`, {
        method: "DELETE",
        headers,
        body: JSON.stringify({ expectedVersion: 1 }),
      }),
      client.env,
    );
    expect(delCarResp.status).toBe(200);

    const subsAfterDel = await app.fetch(
      new Request("https://nexsub.local/api/v1/subscriptions", {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    const subRestored = ((await subsAfterDel.json()) as ApiSuccess<{ id: string; businessType: string; carId: string | null }[]>).data.find(
      (s) => s.id === subId,
    );
    expect(subRestored?.businessType).toBe("personal");
    expect(subRestored?.carId).toBeNull();

    // Empty member can be deleted cleanly
    const memResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/members", {
        method: "POST",
        headers,
        body: JSON.stringify({ displayName: "Temp Member", note: "test" }),
      }),
      client.env,
    );
    expect(memResp.status).toBe(201);
    const mem = ((await memResp.json()) as ApiSuccess<MemberItem>).data;

    const delMemResp = await app.fetch(
      new Request(`https://nexsub.local/api/v1/members/${mem.id}`, {
        method: "DELETE",
        headers,
        body: JSON.stringify({ expectedVersion: mem.version }),
      }),
      client.env,
    );
    expect(delMemResp.status).toBe(200);
  });

  it("supports car-level default cycle independent of subscription cycle (monthly sub -> quarterly car)", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const app = createApp();
    const client = await authClient(app);

    const headers = {
      "Content-Type": "application/json",
      Cookie: client.cookie,
      "X-CSRF-Token": client.csrf,
    };

    const subResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/subscriptions", {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "Apple One Monthly",
          businessType: "personal",
          billingMode: "recurring",
          amountMinor: 1995,
          currencyCode: "USD",
          anchorDate: "2026-12-01",
          cycleUnit: "month",
          cycleInterval: 1,
        }),
      }),
      client.env,
    );
    expect(subResp.status).toBe(201);
    const subId = ((await subResp.json()) as ApiSuccess<{ subscriptionId: string }>).data
      .subscriptionId;

    const carResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/cars", {
        method: "POST",
        headers,
        body: JSON.stringify({
          subscriptionId: subId,
          title: "Apple One 季度车",
          totalCapacity: 5,
          reservedOwnerSeats: 0,
          reservedPendingSeats: 0,
          disabledSeats: 0,
          defaultAmountMinor: 4500,
          currencyCode: "CNY",
          defaultCycleUnit: "quarter",
          defaultCycleInterval: 1,
        }),
      }),
      client.env,
    );
    expect(carResp.status).toBe(201);
    const carId = ((await carResp.json()) as ApiSuccess<{ carId: string }>).data.carId;

    const memResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/members", {
        method: "POST",
        headers,
        body: JSON.stringify({ displayName: "Quarter Member", note: "" }),
      }),
      client.env,
    );
    const memberId = ((await memResp.json()) as ApiSuccess<MemberItem>).data.id;

    // Joining without explicit cycleUnit/cycleInterval inherits the car's quarterly cycle
    const joinResp = await app.fetch(
      new Request(`https://nexsub.local/api/v1/cars/${carId}/memberships`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          memberId,
          startDate: "2026-12-07",
          joinChargeMode: "next_cycle",
          expectedCarVersion: 1,
        }),
      }),
      client.env,
    );
    expect(joinResp.status).toBe(201);

    const mshipResp = await app.fetch(
      new Request(`https://nexsub.local/api/v1/memberships?carId=${carId}`, {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    const mships = ((await mshipResp.json()) as ApiSuccess<{ schedule: { cycleUnit: string; cycleInterval: number; nextStartDate: string | null } | null }[]>).data;
    expect(mships).toHaveLength(1);
    expect(mships[0]?.schedule?.cycleUnit).toBe("quarter");
    expect(mships[0]?.schedule?.cycleInterval).toBe(1);
    expect(mships[0]?.schedule?.nextStartDate).toBe("2027-03-07");
  });

  it("aligns all car members to car defaultAnchorDate independent of subscription anchorDate", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const app = createApp();
    const client = await authClient(app);
    const headers = {
      "Content-Type": "application/json",
      Cookie: client.cookie,
      "X-CSRF-Token": client.csrf,
    };

    // Subscription renews on the 7th (2026-12-07)
    const subResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/subscriptions", {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "iCloud+ 2TB",
          businessType: "personal",
          billingMode: "recurring",
          amountMinor: 6800,
          currencyCode: "CNY",
          anchorDate: "2026-12-07",
          cycleUnit: "month",
          cycleInterval: 1,
        }),
      }),
      client.env,
    );
    const subId = ((await subResp.json()) as ApiSuccess<{ subscriptionId: string }>).data
      .subscriptionId;

    // Car collects from co-riders on a completely independent date: future 2027-02-01 monthly
    const carResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/cars", {
        method: "POST",
        headers,
        body: JSON.stringify({
          subscriptionId: subId,
          title: "iCloud 统一收款车",
          totalCapacity: 6,
          reservedOwnerSeats: 1,
          reservedPendingSeats: 0,
          disabledSeats: 0,
          defaultAmountMinor: 1500,
          currencyCode: "CNY",
          defaultCycleUnit: "month",
          defaultCycleInterval: 1,
          defaultAnchorDate: "2027-02-01",
        }),
      }),
      client.env,
    );
    expect(carResp.status).toBe(201);
    const carId = ((await carResp.json()) as ApiSuccess<{ carId: string }>).data.carId;

    const mkMember = async (name: string) => {
      const r = await app.fetch(
        new Request("https://nexsub.local/api/v1/members", {
          method: "POST",
          headers,
          body: JSON.stringify({ displayName: name, note: "" }),
        }),
        client.env,
      );
      return ((await r.json()) as ApiSuccess<MemberItem>).data.id;
    };
    const m1 = await mkMember("Rider One");
    const m2 = await mkMember("Rider Two");

    // Rider 1 joins 2027-01-10 (next_cycle), Rider 2 joins 2027-01-15 (custom first bill)
    const join1 = await app.fetch(
      new Request(`https://nexsub.local/api/v1/cars/${carId}/memberships`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          memberId: m1,
          startDate: "2027-01-10",
          joinChargeMode: "next_cycle",
          expectedCarVersion: 1,
        }),
      }),
      client.env,
    );
    expect(join1.status).toBe(201);

    const join2 = await app.fetch(
      new Request(`https://nexsub.local/api/v1/cars/${carId}/memberships`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          memberId: m2,
          startDate: "2027-01-15",
          joinChargeMode: "custom",
          joinCustomAmountMinor: 800,
          expectedCarVersion: 2,
        }),
      }),
      client.env,
    );
    expect(join2.status).toBe(201);

    const mshipResp = await app.fetch(
      new Request(`https://nexsub.local/api/v1/memberships?carId=${carId}`, {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    const mships = (
      (await mshipResp.json()) as ApiSuccess<
        Array<{ schedule: { nextStartDate: string | null } | null }>
      >
    ).data;
    expect(mships).toHaveLength(2);
    expect(mships[0]?.schedule?.nextStartDate).toBe("2027-02-01");
    expect(mships[1]?.schedule?.nextStartDate).toBe("2027-02-01");
  });

  it("edits active membership account, note, price override, and schedule with optimistic lock", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);
    const app = createApp();
    const client = await authClient(app);
    const headers = {
      "Content-Type": "application/json",
      Cookie: client.cookie,
      "X-CSRF-Token": client.csrf,
    };

    const subResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/subscriptions", {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: "Spotify Family",
          businessType: "shared_host",
          billingMode: "recurring",
          amountMinor: 12000,
          currencyCode: "CNY",
          anchorDate: "2027-01-01",
          cycleUnit: "month",
          cycleInterval: 1,
        }),
      }),
      client.env,
    );
    const subId = ((await subResp.json()) as ApiSuccess<{ subscriptionId: string }>).data
      .subscriptionId;

    const carResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/cars", {
        method: "POST",
        headers,
        body: JSON.stringify({
          subscriptionId: subId,
          title: "Spotify 车",
          totalCapacity: 6,
          reservedOwnerSeats: 1,
          reservedPendingSeats: 0,
          disabledSeats: 0,
          defaultAmountMinor: 2000,
          currencyCode: "CNY",
          defaultCycleUnit: "month",
          defaultCycleInterval: 1,
          defaultAnchorDate: "2027-01-01",
          trustModeOverride: "trust",
        }),
      }),
      client.env,
    );
    expect(carResp.status).toBe(201);
    const carId = ((await carResp.json()) as ApiSuccess<{ carId: string }>).data.carId;

    const memResp = await app.fetch(
      new Request("https://nexsub.local/api/v1/members", {
        method: "POST",
        headers,
        body: JSON.stringify({ displayName: "Bob" }),
      }),
      client.env,
    );
    const memberId = ((await memResp.json()) as ApiSuccess<MemberItem>).data.id;

    const joinResp = await app.fetch(
      new Request(`https://nexsub.local/api/v1/cars/${carId}/memberships`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          memberId,
          platformAccount: "bob.old@example.com",
          privateNote: "old note",
          startDate: "2026-12-01",
          joinChargeMode: "next_cycle",
        }),
      }),
      client.env,
    );
    expect(joinResp.status).toBe(201);
    const membershipId = (
      (await joinResp.json()) as ApiSuccess<{ membershipId: string }>
    ).data.membershipId;

    // 1. Update platform account, note, price override, and schedule
    const patch1 = await app.fetch(
      new Request(`https://nexsub.local/api/v1/memberships/${membershipId}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          expectedVersion: 1,
          platformAccount: "bob.new@example.com",
          privateNote: "季度付",
          priceMinorOverride: 5500,
          cycleUnit: "quarter",
          cycleInterval: 1,
          anchorDate: "2027-03-06",
        }),
      }),
      client.env,
    );
    expect(patch1.status).toBe(200);

    // 2. Stale expectedVersion rejected with 409 CONFLICT
    const patchStale = await app.fetch(
      new Request(`https://nexsub.local/api/v1/memberships/${membershipId}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          expectedVersion: 1,
          privateNote: "stale",
        }),
      }),
      client.env,
    );
    expect(patchStale.status).toBe(409);

    // Verify updated fields
    const listResp = await app.fetch(
      new Request(`https://nexsub.local/api/v1/memberships?carId=${carId}`, {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    const updated = ((await listResp.json()) as ApiSuccess<MembershipItem[]>).data[0];
    expect(updated?.platformAccount).toBe("bob.new@example.com");
    expect(updated?.privateNote).toBe("季度付");
    expect(updated?.priceMinorOverride).toBe(5500);
    expect(updated?.effectiveAmountMinor).toBe(5500);
    expect(updated?.schedule?.cycleUnit).toBe("quarter");
    expect(updated?.schedule?.nextStartDate).toBe("2027-03-06");
    expect(updated?.version).toBe(2);

    // 3. Clearing price override falls back to car default price
    const patchClear = await app.fetch(
      new Request(`https://nexsub.local/api/v1/memberships/${membershipId}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          expectedVersion: 2,
          priceMinorOverride: null,
        }),
      }),
      client.env,
    );
    expect(patchClear.status).toBe(200);

    const listResp2 = await app.fetch(
      new Request(`https://nexsub.local/api/v1/memberships?carId=${carId}`, {
        headers: { Cookie: client.cookie },
      }),
      client.env,
    );
    const cleared = ((await listResp2.json()) as ApiSuccess<MembershipItem[]>).data[0];
    expect(cleared?.priceMinorOverride).toBeNull();
    expect(cleared?.effectiveAmountMinor).toBe(2000);
    expect(cleared?.version).toBe(3);

    // 4. Ended membership cannot be edited
    const leaveResp = await app.fetch(
      new Request(`https://nexsub.local/api/v1/memberships/${membershipId}/leave`, {
        method: "POST",
        headers,
        body: JSON.stringify({ effectiveDate: "2026-12-19", expectedVersion: 3 }),
      }),
      client.env,
    );
    expect(leaveResp.status).toBe(200);

    const patchEnded = await app.fetch(
      new Request(`https://nexsub.local/api/v1/memberships/${membershipId}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ expectedVersion: 4, privateNote: "after leave" }),
      }),
      client.env,
    );
    expect(patchEnded.status).toBe(422);
  });
});
