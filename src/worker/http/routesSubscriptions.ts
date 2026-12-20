import {
  issueDueBills,
  listBillBatches,
  listBills,
  manualAdvanceIssueSubscription,
} from "../db/bills";
import {
  archiveSubscription,
  createSubscription,
  deleteSubscription,
  listSubscriptions,
  pauseSubscription,
  resumeSubscription,
  reviseSubscriptionSchedule,
  unarchiveSubscription,
  updateSubscription,
} from "../db/subscriptions";
import { AppHttpError, successEnvelope } from "./errors";
import {
  mapFailureCodeToStatus,
  requireAuthenticatedSession,
  requireSchemaGate,
} from "./guards";
import type { NexSubHonoApp } from "./routesAuth";
import {
  parseJsonObject,
  readOptionalBoolean,
  readOptionalInt,
  readOptionalNullableString,
  readOptionalString,
  readRequiredString,
} from "./security";

function readOptionalNullableInt(
  obj: Record<string, unknown>,
  key: string,
): number | null | undefined {
  const value = obj[key];
  if (value === undefined || value === null) {
    return value;
  }
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new AppHttpError(400, "BAD_INPUT", `字段 ${key} 必须为整数或 null。`);
  }
  return value;
}

export function registerSubscriptionAndBillRoutes(app: NexSubHonoApp): void {
  app.get("/api/v1/subscriptions", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const items = await listSubscriptions(db);
    return c.json(successEnvelope(items, c.get("requestId")), 200);
  });

  app.post("/api/v1/subscriptions", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);

    const amountMinor = readOptionalInt(body, "amountMinor") ?? 0;
    const result = await createSubscription({
      db,
      name: readRequiredString(body, "name", "name"),
      platformId: readOptionalNullableString(body, "platformId"),
      categoryId: readOptionalNullableString(body, "categoryId"),
      businessType: readRequiredString(body, "businessType", "businessType"),
      billingMode: readRequiredString(body, "billingMode", "billingMode"),
      planName: readOptionalString(body, "planName"),
      regionCode: readOptionalNullableString(body, "regionCode"),
      accountIdentifier: readOptionalString(body, "accountIdentifier"),
      amountMinor,
      currencyCode: readRequiredString(body, "currencyCode", "currencyCode"),
      paymentMethodNote: readOptionalString(body, "paymentMethodNote"),
      autoRenew: readOptionalBoolean(body, "autoRenew"),
      leadDaysOverride: readOptionalNullableInt(body, "leadDaysOverride"),
      dueOffsetDaysOverride: readOptionalNullableInt(
        body,
        "dueOffsetDaysOverride",
      ),
      renewalRemindDaysOverride: readOptionalNullableInt(
        body,
        "renewalRemindDaysOverride",
      ),
      defaultAccountId: readOptionalNullableString(body, "defaultAccountId"),
      defaultChannelId: readOptionalNullableString(body, "defaultChannelId"),
      notes: readOptionalString(body, "notes"),
      anchorDate: readOptionalString(body, "anchorDate"),
      cycleUnit: readOptionalString(body, "cycleUnit"),
      cycleInterval: readOptionalInt(body, "cycleInterval"),
      advancePastPeriods: readOptionalBoolean(body, "advancePastPeriods"),
      requestId: c.get("requestId"),
    });

    if (!result.ok) {
      throw new AppHttpError(
        mapFailureCodeToStatus(result.code),
        result.code,
        result.message,
      );
    }

    const items = await listSubscriptions(db);
    const created = items.find((item) => item.id === result.subscriptionId);
    return c.json(
      successEnvelope({ subscriptionId: result.subscriptionId, item: created }, c.get("requestId")),
      201,
    );
  });

  app.patch("/api/v1/subscriptions/:id", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const expectedVersion = readOptionalInt(body, "expectedVersion");
    if (expectedVersion === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少版本号 expectedVersion。");
    }

    const result = await updateSubscription({
      db,
      id: c.req.param("id"),
      expectedVersion,
      name: readOptionalString(body, "name"),
      platformId: readOptionalNullableString(body, "platformId"),
      categoryId: readOptionalNullableString(body, "categoryId"),
      businessType: readOptionalString(body, "businessType"),
      billingMode: readOptionalString(body, "billingMode"),
      planName: readOptionalString(body, "planName"),
      regionCode: readOptionalNullableString(body, "regionCode"),
      accountIdentifier: readOptionalString(body, "accountIdentifier"),
      amountMinor: readOptionalInt(body, "amountMinor"),
      currencyCode: readOptionalString(body, "currencyCode"),
      paymentMethodNote: readOptionalString(body, "paymentMethodNote"),
      autoRenew: readOptionalBoolean(body, "autoRenew"),
      leadDaysOverride: readOptionalNullableInt(body, "leadDaysOverride"),
      dueOffsetDaysOverride: readOptionalNullableInt(
        body,
        "dueOffsetDaysOverride",
      ),
      renewalRemindDaysOverride: readOptionalNullableInt(
        body,
        "renewalRemindDaysOverride",
      ),
      defaultAccountId: readOptionalNullableString(body, "defaultAccountId"),
      defaultChannelId: readOptionalNullableString(body, "defaultChannelId"),
      notes: readOptionalString(body, "notes"),
      anchorDate: readOptionalString(body, "anchorDate"),
      cycleUnit: readOptionalString(body, "cycleUnit"),
      cycleInterval: readOptionalInt(body, "cycleInterval"),
      advancePastPeriods: readOptionalBoolean(body, "advancePastPeriods"),
      requestId: c.get("requestId"),
    });

    if (!result.ok) {
      throw new AppHttpError(
        mapFailureCodeToStatus(result.code),
        result.code,
        result.message,
      );
    }

    return c.json(successEnvelope({ updated: true }, c.get("requestId")), 200);
  });

  app.post("/api/v1/subscriptions/:id/revise-schedule", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const expectedVersion = readOptionalInt(body, "expectedVersion");
    const amountMinor = readOptionalInt(body, "amountMinor");
    const cycleInterval = readOptionalInt(body, "cycleInterval") ?? 1;
    const priceConfirmed = readOptionalBoolean(body, "priceConfirmed") ?? false;

    if (expectedVersion === undefined || amountMinor === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少 expectedVersion 或 amountMinor。");
    }

    const result = await reviseSubscriptionSchedule({
      db,
      id: c.req.param("id"),
      expectedVersion,
      effectiveFrom: readRequiredString(body, "effectiveFrom", "effectiveFrom"),
      cycleUnit: readRequiredString(body, "cycleUnit", "cycleUnit"),
      cycleInterval,
      amountMinor,
      currencyCode: readRequiredString(body, "currencyCode", "currencyCode"),
      priceConfirmed,
      reason: readOptionalString(body, "reason"),
      requestId: c.get("requestId"),
    });

    if (!result.ok) {
      throw new AppHttpError(
        mapFailureCodeToStatus(result.code),
        result.code,
        result.message,
      );
    }

    return c.json(successEnvelope({ revised: true }, c.get("requestId")), 200);
  });

  app.post("/api/v1/subscriptions/:id/pause", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const expectedVersion = readOptionalInt(body, "expectedVersion");
    if (expectedVersion === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少版本号 expectedVersion。");
    }

    const result = await pauseSubscription({
      db,
      id: c.req.param("id"),
      expectedVersion,
      requestId: c.get("requestId"),
    });
    if (!result.ok) {
      throw new AppHttpError(
        mapFailureCodeToStatus(result.code),
        result.code,
        result.message,
      );
    }
    return c.json(successEnvelope({ paused: true }, c.get("requestId")), 200);
  });

  app.post("/api/v1/subscriptions/:id/resume", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const expectedVersion = readOptionalInt(body, "expectedVersion");
    if (expectedVersion === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少版本号 expectedVersion。");
    }

    const result = await resumeSubscription({
      db,
      id: c.req.param("id"),
      resumeAnchorDate: readRequiredString(
        body,
        "resumeAnchorDate",
        "resumeAnchorDate",
      ),
      expectedVersion,
      requestId: c.get("requestId"),
    });
    if (!result.ok) {
      throw new AppHttpError(
        mapFailureCodeToStatus(result.code),
        result.code,
        result.message,
      );
    }
    return c.json(successEnvelope({ resumed: true }, c.get("requestId")), 200);
  });

  app.post("/api/v1/subscriptions/:id/archive", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const expectedVersion = readOptionalInt(body, "expectedVersion");
    if (expectedVersion === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少版本号 expectedVersion。");
    }

    const result = await archiveSubscription({
      db,
      id: c.req.param("id"),
      expectedVersion,
      requestId: c.get("requestId"),
    });
    if (!result.ok) {
      throw new AppHttpError(
        mapFailureCodeToStatus(result.code),
        result.code,
        result.message,
      );
    }
    return c.json(successEnvelope({ archived: true }, c.get("requestId")), 200);
  });

  app.post("/api/v1/subscriptions/:id/unarchive", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const expectedVersion = readOptionalInt(body, "expectedVersion");
    if (expectedVersion === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少版本号 expectedVersion。");
    }

    const result = await unarchiveSubscription({
      db,
      id: c.req.param("id"),
      expectedVersion,
      requestId: c.get("requestId"),
    });
    if (!result.ok) {
      throw new AppHttpError(
        mapFailureCodeToStatus(result.code),
        result.code,
        result.message,
      );
    }
    return c.json(successEnvelope({ unarchived: true }, c.get("requestId")), 200);
  });

  app.delete("/api/v1/subscriptions/:id", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    let expectedVersion: number | undefined;
    try {
      const body = await parseJsonObject(c);
      expectedVersion = readOptionalInt(body, "expectedVersion");
    } catch {
      expectedVersion = undefined;
    }
    if (expectedVersion === undefined) {
      const q = c.req.query("expectedVersion");
      if (q && /^\d+$/.test(q)) {
        expectedVersion = Number.parseInt(q, 10);
      }
    }
    if (expectedVersion === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少版本号 expectedVersion。");
    }

    const result = await deleteSubscription({
      db,
      id: c.req.param("id"),
      expectedVersion,
      requestId: c.get("requestId"),
    });
    if (!result.ok) {
      throw new AppHttpError(
        mapFailureCodeToStatus(result.code),
        result.code,
        result.message,
      );
    }
    return c.json(successEnvelope({ deleted: true }, c.get("requestId")), 200);
  });

  app.post("/api/v1/subscriptions/:id/issue", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const result = await manualAdvanceIssueSubscription({
      db,
      subscriptionId: c.req.param("id"),
      requestId: c.get("requestId"),
    });
    if (!result.ok) {
      throw new AppHttpError(
        mapFailureCodeToStatus(result.code),
        result.code,
        result.message,
      );
    }
    return c.json(
      successEnvelope({ issuedStartDate: result.startDate }, c.get("requestId")),
      200,
    );
  });

  app.post("/api/v1/bills/issue-due", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    let asOfDate: string | undefined;
    try {
      const body = await parseJsonObject(c);
      asOfDate = readOptionalString(body, "asOfDate");
    } catch {
      asOfDate = undefined;
    }

    try {
      const result = await issueDueBills({
        db,
        asOfDate,
        requestId: c.get("requestId"),
      });
      return c.json(successEnvelope(result, c.get("requestId")), 200);
    } catch (err) {
      throw new AppHttpError(
        400,
        "BAD_INPUT",
        err instanceof Error ? err.message : "账单生成参数错误。",
      );
    }
  });

  app.get("/api/v1/bills", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const directionParam = c.req.query("direction");
    const direction =
      directionParam === "payable" || directionParam === "receivable"
        ? directionParam
        : undefined;
    const carId = c.req.query("carId") || undefined;
    const status = c.req.query("status");
    const kind = c.req.query("businessType");
    const sort = c.req.query("sort");
    const offset = Number(c.req.query("offset") ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new AppHttpError(400, "BAD_INPUT", "分页位置无效。");
    const items = await listBills(db, {
      direction, carId, offset,
      sort: sort === "service_desc" || sort === "due_asc" ? sort : "priority",
      status: status === "pending" || status === "settled" || status === "voided" ? status : undefined,
      includeVoided: c.req.query("includeVoided") !== "false",
      businessType: kind === "personal_or_host" || kind === "shared_participant" ? kind : undefined,
    });
    return c.json(successEnvelope(items, c.get("requestId")), 200);
  });

  app.get("/api/v1/bill-batches", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const carId = c.req.query("carId") || undefined;
    const offset = Number(c.req.query("offset") ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new AppHttpError(400, "BAD_INPUT", "分页位置无效。");
    const items = await listBillBatches(db, carId, offset);
    return c.json(successEnvelope(items, c.get("requestId")), 200);
  });
}
