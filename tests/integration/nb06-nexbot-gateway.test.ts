import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { issueDueBills } from "../../src/worker/db/bills";
import { createCar, joinCarMember } from "../../src/worker/db/cars";
import { bindTgIdentityToMember, createMember } from "../../src/worker/db/members";
import { createSubscription } from "../../src/worker/db/subscriptions";
import { upsertCarNotificationConfig } from "../../src/worker/db/telegram";
import type { WorkerBindings } from "../../src/worker/env";
import { createApp } from "../../src/worker/http/app";
import { processOutboxQueue } from "../../src/worker/scheduler/outbox";
import { lookupTelegramMember } from "../../src/worker/telegram/lookup";
import type { GatewayFetchFn } from "../../src/worker/telegram/nexbotGateway";

type D1Migration = Parameters<typeof applyD1Migrations>[1][number];

interface TestEnv extends WorkerBindings {
  DB: D1Database;
  TEST_MIGRATIONS: D1Migration[];
}

const testEnv = env as unknown as TestEnv;
const CALLBACK_SECRET = "synthetic-nexbot-callback-hmac-secret-01";
const API_TOKEN = "nxb_svc_synthetic_nexsub_token_001";

afterEach(async () => {
  await reset();
});

async function signBody(secret: string, timestamp: string, rawBody: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${timestamp}.${rawBody}`),
  );
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `sha256=${hex}`;
}

describe("NB-06 Integration: NexSub <-> NexBot Gateway Mode, HMAC Inbound, Duplicate Idempotency & Lookup", () => {
  it("dispatches bill batch upsert via NexBot without Bot Token, enforces HMAC & duplicate callback idempotency, unpins on settlement, and proxies lookup-member", async () => {
    await applyD1Migrations(testEnv.DB, testEnv.TEST_MIGRATIONS);

    // Bootstrap instance via /api/v1/auth/setup to seed reference currencies (CNY, etc.)
    const app = createApp();
    await app.fetch(
      new Request("https://nexsub.local/api/v1/auth/setup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bootstrapSecret: "bootstrap-secret-synthetic-99112233",
          password: "NexSub#Owner2026!",
        }),
      }),
      {
        ...testEnv,
        ADMIN_BOOTSTRAP_SECRET: "bootstrap-secret-synthetic-99112233",
      },
    );

    // Seed real NexSub car (trust mode), member, binding & issued bill batch
    const sub = await createSubscription({
      db: testEnv.DB,
      name: "YouTube 4K Family",
      businessType: "shared_host",
      billingMode: "free",
      amountMinor: 0,
      currencyCode: "CNY",
      requestId: "nb06_sub",
    });
    if (!sub.ok) throw new Error(sub.message);

    const car = await createCar({
      db: testEnv.DB,
      subscriptionId: sub.subscriptionId,
      title: "YouTube 4K",
      totalCapacity: 4,
      reservedOwnerSeats: 1,
      reservedPendingSeats: 0,
      disabledSeats: 0,
      defaultAmountMinor: 2500,
      currencyCode: "CNY",
      trustModeOverride: "trust",
      requestId: "nb06_car",
    });
    if (!car.ok) throw new Error(car.message);

    const member = await createMember({
      db: testEnv.DB,
      displayName: "Alice",
      requestId: "nb06_mem",
    });
    if (!member.ok) throw new Error(member.message);

    await bindTgIdentityToMember({
      db: testEnv.DB,
      memberId: member.member.id,
      tgUserId: "10001",
      tgUsername: "alice",
      tgDisplayName: "Alice",
      requestId: "nb06_bind",
    });

    const join = await joinCarMember({
      db: testEnv.DB,
      carId: car.carId,
      memberId: member.member.id,
      startDate: "2026-12-15",
      anchorDate: "2026-12-15",
      joinChargeMode: "full_current",
      requestId: "nb06_join",
    });
    if (!join.ok) throw new Error(join.message);

    await upsertCarNotificationConfig({
      db: testEnv.DB,
      carId: car.carId,
      targetId: null,
      qrAssetIds: [],
      themeOverride: null,
      pinBillOverride: null,
      customTitle: "",
      customOpening: "",
      customClosing: "",
      customSalutation: "",
      hideOptionalSummary: false,
      notifyEnabled: true,
      requestId: "nb06_cfg",
    });

    await issueDueBills({ db: testEnv.DB, asOfDate: "2026-12-15", requestId: "nb06_iss" });

    const billRow = await testEnv.DB.prepare(
      `SELECT id, batch_id, version FROM bills LIMIT 1`,
    ).first<{ id: string; batch_id: string; version: number }>();
    expect(billRow).toBeDefined();

    // Enqueue bill_batch.issued outbox event (matching scheduler runner)
    const nowIso = new Date().toISOString();
    await testEnv.DB.prepare(
      `INSERT OR IGNORE INTO outbox_events (id, event_key, event_type, target_type, target_id, payload_json, status, attempts, next_attempt_at, created_at, updated_at)
       VALUES ('obx_nb06_1', ?, 'bill_batch.issued', 'bill_batch', ?, '{}', 'pending', 0, ?, ?, ?)`,
    )
      .bind(`bill_batch:${billRow!.batch_id}:issued`, billRow!.batch_id, nowIso, nowIso, nowIso)
      .run();

    const gwEnv: TestEnv = {
      ...testEnv,
      APP_ENV: "test",
      EXPECTED_SCHEMA_VERSION: "12",
      TELEGRAM_GATEWAY_MODE: "nexbot",
      NEXBOT_API_BASE_URL: "https://nexbot.example.test",
      NEXBOT_SERVICE_KEY: "nexsub",
      NEXBOT_API_TOKEN: API_TOKEN,
      NEXBOT_CALLBACK_SECRET: CALLBACK_SECRET,
      // Intentionally NO TELEGRAM_BOT_TOKEN in nexbot gateway mode!
    };

    const gatewayCalls: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = [];
    const gatewayFetch: GatewayFetchFn = async (input, init) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : null;
      gatewayCalls.push({ url, method, body });

      if (url.includes("/api/gw/v1/targets/lookup-member")) {
        return new Response(
          JSON.stringify({
            ok: true,
            requestId: "req_lk",
            data: {
              routeKey: `nexsub.car.${car.carId}`,
              chatId: "-100123",
              status: "member",
              user: { id: "10001", username: "alice_live", firstName: "Alice", lastName: "Lin", isBot: false },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      return new Response(
        JSON.stringify({
          ok: true,
          requestId: "req_gw",
          data: { jobId: "job_1", status: "pending", replayed: false },
        }),
        { status: 202, headers: { "Content-Type": "application/json" } },
      );
    };

    // 1. Outbox dispatches initial bill batch via NexBot gateway (`mode: "upsert"`, `pin: true`)
    const outRes1 = await processOutboxQueue({
      db: gwEnv.DB,
      env: gwEnv,
      runtimeEpoch: 1,
      gatewayFetch,
    });
    expect(outRes1.sent).toBe(1);
    expect(gatewayCalls.length).toBe(1);
    expect(gatewayCalls[0]?.url).toContain("/api/gw/v1/messages/dispatch");
    expect(gatewayCalls[0]?.body?.routeKey).toBe(`nexsub.car.${car.carId}`);
    expect(gatewayCalls[0]?.body?.logicalMessageKey).toBe(`nexsub:batch:${billRow!.batch_id}`);
    expect(gatewayCalls[0]?.body?.mode).toBe("upsert");
    expect((gatewayCalls[0]?.body?.options as { pin?: boolean })?.pin).toBe(true);

    // 2. Inbound HMAC verification: bad signature -> 401
    const inboundBody = JSON.stringify({
      protocolVersion: "1.0",
      eventId: "evt_pay_1",
      eventType: "callback_query",
      route: { routeKey: `nexsub.car.${car.carId}`, chatType: "supergroup", chatId: "-100123", topicId: null },
      actor: { tgUserId: "10001", tgUsername: "alice", tgDisplayName: "Alice", isAdmin: false },
      callback: {
        callbackQueryId: "cbq_1",
        token: "cb_opaque_pay_001",
        action: "pay_bill",
        payload: {
          billId: billRow!.id,
          batchId: billRow!.batch_id,
          memberId: member.member.id,
          expectedVersion: billRow!.version,
        },
      },
    });
    const ts = String(Math.floor(Date.now() / 1000));

    const rBadSig = await app.fetch(
      new Request("https://nexsub.local/api/v1/nexbot/inbound", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-NexBot-Timestamp": ts,
          "X-NexBot-Signature": "sha256=deadbeef",
        },
        body: inboundBody,
      }),
      gwEnv,
    );
    expect(rBadSig.status).toBe(401);

    // 3. Valid HMAC pay_bill callback -> settles bill (trust mode)
    const validSig = await signBody(CALLBACK_SECRET, ts, inboundBody);
    const rPay1 = await app.fetch(
      new Request("https://nexsub.local/api/v1/nexbot/inbound", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-NexBot-Timestamp": ts,
          "X-NexBot-Signature": validSig,
        },
        body: inboundBody,
      }),
      gwEnv,
    );
    expect(rPay1.status).toBe(200);
    const payJson1 = (await rPay1.json()) as { ok: boolean; callbackAnswer?: { text: string } };
    expect(payJson1.ok).toBe(true);
    expect(payJson1.callbackAnswer?.text).toContain("已确认付款");

    // 4. Duplicate pay_bill callback replay -> idempotent, zero double-settlement!
    const rPay2 = await app.fetch(
      new Request("https://nexsub.local/api/v1/nexbot/inbound", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-NexBot-Timestamp": ts,
          "X-NexBot-Signature": validSig,
        },
        body: inboundBody,
      }),
      gwEnv,
    );
    expect(rPay2.status).toBe(200);
    const payJson2 = (await rPay2.json()) as { callbackAnswer?: { text: string } };
    expect(payJson2.callbackAnswer?.text).toContain("无需重复点击");

    const settlementCount = await gwEnv.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM settlements WHERE bill_id = ?`,
    )
      .bind(billRow!.id)
      .first<{ cnt: number }>();
    expect(settlementCount?.cnt).toBe(1);

    // 5. Outbox dispatches updated settled batch -> unpinOnUpdate=true & zero buttons!
    gatewayCalls.length = 0;
    const outRes2 = await processOutboxQueue({
      db: gwEnv.DB,
      env: gwEnv,
      runtimeEpoch: 1,
      gatewayFetch,
    });
    expect(outRes2.sent).toBeGreaterThanOrEqual(1);
    expect((gatewayCalls[0]?.body?.options as { unpinOnUpdate?: boolean })?.unpinOnUpdate).toBe(true);
    expect((gatewayCalls[0]?.body?.buttons as unknown[]).length).toBe(0);

    // 6. lookupTelegramMember in nexbot mode proxies via NexBot without Bot Token
    const lookupRes = await lookupTelegramMember({
      db: gwEnv.DB,
      env: gwEnv,
      tgUserId: "10001",
      gatewayFetch,
    });
    expect(lookupRes.ok).toBe(true);
    if (lookupRes.ok) {
      expect(lookupRes.result.found).toBe(true);
      expect(lookupRes.result.inGroup).toBe(true);
      expect(lookupRes.result.tgUsername).toBe("alice_live");
    }

    // 7. Manual admin HTTP endpoints work in nexbot mode without any direct Bot Token
    const loginRes = await app.fetch(
      new Request("https://nexsub.local/api/v1/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: "NexSub#Owner2026!" }),
      }),
      gwEnv,
    );
    expect(loginRes.status).toBe(200);
    const setCookies = loginRes.headers.getSetCookie?.() ?? [loginRes.headers.get("set-cookie") ?? ""];
    const cookieHeader = setCookies.map((c) => c.split(";")[0]).filter(Boolean).join("; ");
    const loginJson = (await loginRes.json()) as { data?: { csrfToken?: string } };
    const csrfToken = loginJson.data?.csrfToken ?? "";
    expect(csrfToken.length).toBeGreaterThan(0);

    const adminHeaders = {
      "Content-Type": "application/json",
      Cookie: cookieHeader,
      "X-CSRF-Token": csrfToken,
    };

    const httpGwCalls: Array<{ url: string; method: string; body: Record<string, unknown> | null }> = [];
    const gwEnvWithBinding: TestEnv = {
      ...gwEnv,
      NEXBOT_SERVICE: {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          const method = init?.method ?? "GET";
          const body =
            typeof init?.body === "string"
              ? (JSON.parse(init.body) as Record<string, unknown>)
              : null;
          httpGwCalls.push({ url, method, body });
          if (url.includes("/api/v1/health")) {
            return new Response(
              JSON.stringify({
                ok: true,
                data: { status: "ok", activeBot: { username: "nexbot_main" } },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          return new Response(
            JSON.stringify({
              ok: true,
              data: { jobId: "job_http_1", status: "pending", replayed: false },
            }),
            { status: 202, headers: { "Content-Type": "application/json" } },
          );
        },
      } as unknown as Fetcher,
    };

    // Create a target group
    const createTargetRes = await app.fetch(
      new Request("https://nexsub.local/api/v1/telegram/targets", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ chatId: "-100999888", title: "测试合租群" }),
      }),
      gwEnvWithBinding,
    );
    expect(createTargetRes.status).toBe(201);
    const createdTarget = (await createTargetRes.json()) as { data: { targetId: string } };
    const targetId = createdTarget.data.targetId;

    // 7a. send-register via NexBot gateway
    const regRes = await app.fetch(
      new Request(`https://nexsub.local/api/v1/telegram/targets/${targetId}/send-register`, {
        method: "POST",
        headers: adminHeaders,
      }),
      gwEnvWithBinding,
    );
    expect(regRes.status).toBe(200);
    expect(httpGwCalls.at(-1)?.body?.targetChatId).toBe("-100999888");
    const regButtons = httpGwCalls.at(-1)?.body?.buttons as Array<Array<{ action: string }>>;
    expect(regButtons?.[0]?.[0]?.action).toBe("register_member");

    // 7b. car notification test-send via NexBot gateway
    const carTestRes = await app.fetch(
      new Request(`https://nexsub.local/api/v1/cars/${car.carId}/notification-config/test-send`, {
        method: "POST",
        headers: adminHeaders,
      }),
      gwEnvWithBinding,
    );
    expect(carTestRes.status).toBe(200);
    expect(httpGwCalls.at(-1)?.body?.routeKey).toBe("nexsub.admin.dm");

    // 7c. message-templates test-send via NexBot gateway
    const tplTestRes = await app.fetch(
      new Request("https://nexsub.local/api/v1/message-templates/test-send", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({}),
      }),
      gwEnvWithBinding,
    );
    expect(tplTestRes.status).toBe(200);
    expect(httpGwCalls.at(-1)?.body?.routeKey).toBe("nexsub.admin.dm");

    // 7d. manual bill-batch send-telegram via NexBot gateway
    const manualBatchRes = await app.fetch(
      new Request(`https://nexsub.local/api/v1/bill-batches/${billRow!.batch_id}/send-telegram`, {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({}),
      }),
      gwEnvWithBinding,
    );
    expect(manualBatchRes.status).toBe(200);

    // 7e. diagnostics via NexBot gateway
    const diagRes = await app.fetch(
      new Request("https://nexsub.local/api/v1/telegram/diagnostics", {
        method: "POST",
        headers: adminHeaders,
      }),
      gwEnvWithBinding,
    );
    expect(diagRes.status).toBe(200);
    const diagJson = (await diagRes.json()) as {
      data: { botReachable: boolean; botUsername: string | null; issues: string[] };
    };
    expect(diagJson.data.botReachable).toBe(true);
    expect(diagJson.data.botUsername).toBe("nexbot_main");
    expect(diagJson.data.issues).toEqual([]);

    // 7f. ops diagnostics-summary reflects NexBot gateway readiness
    const opsSummaryRes = await app.fetch(
      new Request("https://nexsub.local/api/v1/ops/diagnostics-summary", {
        method: "GET",
        headers: adminHeaders,
      }),
      gwEnvWithBinding,
    );
    expect(opsSummaryRes.status).toBe(200);
    const opsJson = (await opsSummaryRes.json()) as {
      data: { telegramSecretsConfigured: boolean; adminTelegramBound: boolean };
    };
    expect(opsJson.data.telegramSecretsConfigured).toBe(true);
    expect(opsJson.data.adminTelegramBound).toBe(true);

    // 7g. manual backup send-telegram uploads media and dispatches document via NexBot gateway
    httpGwCalls.length = 0;
    const backupRes = await app.fetch(
      new Request("https://nexsub.local/api/v1/backups/send-telegram", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({}),
      }),
      gwEnvWithBinding,
    );
    expect(backupRes.status).toBe(200);
    expect(httpGwCalls.some((c) => c.method === "PUT" && c.url.includes("/api/gw/v1/media/"))).toBe(true);
    const backupDispatch = httpGwCalls.find((c) => c.url.includes("/api/gw/v1/messages/dispatch"));
    expect(backupDispatch?.body?.routeKey).toBe("nexsub.admin.dm");
    const backupMedia = (backupDispatch?.body?.content as { media?: Array<{ type: string }> })?.media;
    expect(backupMedia?.[0]?.type).toBe("document");
  });
});
