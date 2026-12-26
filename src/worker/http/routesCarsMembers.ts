import type { TrustModePreference } from "../../shared/api";
import {
  confirmMembershipPlatformRemoval,
  createCar,
  deleteCar,
  joinCarMember,
  leaveCarMember,
  listCars,
  listMemberships,
  updateCar,
  updateCarMembership,
} from "../db/cars";
import {
  bindTgIdentityToMember,
  createMember,
  deleteMember,
  listMembers,
  listUnboundTgIdentities,
  registerTgIdentity,
  unbindTgIdentity,
  updateMember,
} from "../db/members";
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

export function registerCarsAndMembersRoutes(app: NexSubHonoApp): void {
  app.get("/api/v1/members", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const items = await listMembers(db);
    return c.json(successEnvelope(items, c.get("requestId")), 200);
  });

  app.post("/api/v1/members", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);

    const result = await createMember({
      db,
      displayName: readRequiredString(body, "displayName", "displayName"),
      note: readOptionalString(body, "note"),
      tgUserId: readOptionalString(body, "tgUserId"),
      tgDisplayName: readOptionalString(body, "tgDisplayName"),
      tgUsername: readOptionalString(body, "tgUsername"),
      commandKey: readOptionalString(body, "commandKey"),
      requestId: c.get("requestId"),
    });
    if (!result.ok) {
      throw new AppHttpError(
        mapFailureCodeToStatus(result.code),
        result.code,
        result.message,
      );
    }
    return c.json(successEnvelope(result.member, c.get("requestId")), 201);
  });

  app.patch("/api/v1/members/:id", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const expectedVersion = readOptionalInt(body, "expectedVersion");
    if (expectedVersion === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少版本号 expectedVersion。");
    }

    const result = await updateMember({
      db,
      id: c.req.param("id"),
      displayName: readOptionalString(body, "displayName"),
      note: readOptionalString(body, "note"),
      isArchived: readOptionalBoolean(body, "isArchived"),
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
    return c.json(successEnvelope({ updated: true }, c.get("requestId")), 200);
  });

  app.delete("/api/v1/members/:id", async (c) => {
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

    const result = await deleteMember({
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

  app.get("/api/v1/tg-identities/unbound", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const items = await listUnboundTgIdentities(db);
    return c.json(successEnvelope(items, c.get("requestId")), 200);
  });

  app.post("/api/v1/tg-identities", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const result = await registerTgIdentity({
      db,
      tgUserId: readRequiredString(body, "tgUserId", "tgUserId"),
      tgUsername: readOptionalNullableString(body, "tgUsername"),
      tgDisplayName: readOptionalString(body, "tgDisplayName"),
      source: "manual",
      requestId: c.get("requestId"),
    });
    if (!result.ok) {
      throw new AppHttpError(
        mapFailureCodeToStatus(result.code),
        result.code,
        result.message,
      );
    }
    return c.json(successEnvelope(result.identity, c.get("requestId")), 201);
  });

  app.post("/api/v1/members/:id/bind-tg", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);

    const result = await bindTgIdentityToMember({
      db,
      memberId: c.req.param("id"),
      tgUserId: readRequiredString(body, "tgUserId", "tgUserId"),
      tgUsername: readOptionalNullableString(body, "tgUsername"),
      tgDisplayName: readOptionalString(body, "tgDisplayName"),
      requestId: c.get("requestId"),
    });
    if (!result.ok) {
      throw new AppHttpError(
        mapFailureCodeToStatus(result.code),
        result.code,
        result.message,
      );
    }
    return c.json(successEnvelope({ bound: true }, c.get("requestId")), 200);
  });

  app.post("/api/v1/members/:id/unbind-tg", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    await unbindTgIdentity({
      db,
      memberId: c.req.param("id"),
      requestId: c.get("requestId"),
    });
    return c.json(successEnvelope({ unbound: true }, c.get("requestId")), 200);
  });

  app.get("/api/v1/cars", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const items = await listCars(db);
    return c.json(successEnvelope(items, c.get("requestId")), 200);
  });

  app.post("/api/v1/cars", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);

    const totalCapacity = readOptionalInt(body, "totalCapacity");
    const defaultAmountMinor = readOptionalInt(body, "defaultAmountMinor");
    if (totalCapacity === undefined || defaultAmountMinor === undefined) {
      throw new AppHttpError(
        400,
        "BAD_INPUT",
        "缺少 totalCapacity 或 defaultAmountMinor。",
      );
    }

    const result = await createCar({
      db,
      subscriptionId: readRequiredString(body, "subscriptionId", "subscriptionId"),
      title: readRequiredString(body, "title", "title"),
      totalCapacity,
      reservedOwnerSeats: readOptionalInt(body, "reservedOwnerSeats") ?? 1,
      reservedPendingSeats: readOptionalInt(body, "reservedPendingSeats") ?? 0,
      disabledSeats: readOptionalInt(body, "disabledSeats") ?? 0,
      defaultAmountMinor,
      currencyCode: readRequiredString(body, "currencyCode", "currencyCode"),
      defaultCycleUnit: readOptionalString(body, "defaultCycleUnit"),
      defaultCycleInterval: readOptionalInt(body, "defaultCycleInterval"),
      defaultAnchorDate: readOptionalNullableString(body, "defaultAnchorDate"),
      trustModeOverride: readOptionalNullableString(
        body,
        "trustModeOverride",
      ) as TrustModePreference | null | undefined,
      leadDaysOverride: readOptionalNullableInt(body, "leadDaysOverride"),
      dueOffsetDaysOverride: readOptionalNullableInt(
        body,
        "dueOffsetDaysOverride",
      ),
      notifyTimeOverride: readOptionalNullableString(body, "notifyTimeOverride"),
      notes: readOptionalString(body, "notes"),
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
      successEnvelope({ carId: result.carId }, c.get("requestId")),
      201,
    );
  });

  app.patch("/api/v1/cars/:id", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const expectedVersion = readOptionalInt(body, "expectedVersion");
    if (expectedVersion === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少版本号 expectedVersion。");
    }

    const result = await updateCar({
      db,
      id: c.req.param("id"),
      expectedVersion,
      title: readOptionalString(body, "title"),
      totalCapacity: readOptionalInt(body, "totalCapacity"),
      reservedOwnerSeats: readOptionalInt(body, "reservedOwnerSeats"),
      reservedPendingSeats: readOptionalInt(body, "reservedPendingSeats"),
      disabledSeats: readOptionalInt(body, "disabledSeats"),
      defaultAmountMinor: readOptionalInt(body, "defaultAmountMinor"),
      currencyCode: readOptionalString(body, "currencyCode"),
      defaultCycleUnit: readOptionalString(body, "defaultCycleUnit"),
      defaultCycleInterval: readOptionalInt(body, "defaultCycleInterval"),
      defaultAnchorDate: readOptionalNullableString(body, "defaultAnchorDate"),
      trustModeOverride: readOptionalNullableString(
        body,
        "trustModeOverride",
      ) as TrustModePreference | null | undefined,
      leadDaysOverride: readOptionalNullableInt(body, "leadDaysOverride"),
      dueOffsetDaysOverride: readOptionalNullableInt(
        body,
        "dueOffsetDaysOverride",
      ),
      notifyTimeOverride: readOptionalNullableString(body, "notifyTimeOverride"),
      notes: readOptionalString(body, "notes"),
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

  app.delete("/api/v1/cars/:id", async (c) => {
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

    const result = await deleteCar({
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

  app.get("/api/v1/memberships", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const carId = c.req.query("carId") || undefined;
    const items = await listMemberships(db, carId);
    return c.json(successEnvelope(items, c.get("requestId")), 200);
  });

  app.post("/api/v1/cars/:id/memberships", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);

    const result = await joinCarMember({
      db,
      carId: c.req.param("id"),
      memberId: readRequiredString(body, "memberId", "memberId"),
      platformAccount: readOptionalString(body, "platformAccount"),
      privateNote: readOptionalString(body, "privateNote"),
      startDate: readRequiredString(body, "startDate", "startDate"),
      anchorDate: readOptionalString(body, "anchorDate"),
      cycleUnit: readOptionalString(body, "cycleUnit"),
      cycleInterval: readOptionalInt(body, "cycleInterval"),
      joinChargeMode: readOptionalString(body, "joinChargeMode"),
      joinCustomAmountMinor: readOptionalNullableInt(
        body,
        "joinCustomAmountMinor",
      ),
      priceMinorOverride: readOptionalNullableInt(body, "priceMinorOverride"),
      currencyOverride: readOptionalNullableString(body, "currencyOverride"),
      leadDaysOverride: readOptionalNullableInt(body, "leadDaysOverride"),
      dueOffsetDaysOverride: readOptionalNullableInt(
        body,
        "dueOffsetDaysOverride",
      ),
      priceConfirmed: readOptionalBoolean(body, "priceConfirmed"),
      expectedCarVersion: readOptionalInt(body, "expectedCarVersion"),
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
      successEnvelope({ membershipId: result.membershipId }, c.get("requestId")),
      201,
    );
  });

  app.patch("/api/v1/memberships/:id", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const expectedVersion = readOptionalInt(body, "expectedVersion");
    if (expectedVersion === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少版本号 expectedVersion。");
    }

    const result = await updateCarMembership({
      db,
      membershipId: c.req.param("id"),
      expectedVersion,
      platformAccount: readOptionalString(body, "platformAccount"),
      privateNote: readOptionalString(body, "privateNote"),
      priceMinorOverride: readOptionalNullableInt(body, "priceMinorOverride"),
      currencyOverride: readOptionalNullableString(body, "currencyOverride"),
      cycleUnit: readOptionalString(body, "cycleUnit"),
      cycleInterval: readOptionalInt(body, "cycleInterval"),
      anchorDate: readOptionalString(body, "anchorDate"),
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

  app.post("/api/v1/memberships/:id/leave", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const expectedVersion = readOptionalInt(body, "expectedVersion");
    if (expectedVersion === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少版本号 expectedVersion。");
    }

    const result = await leaveCarMember({
      db,
      membershipId: c.req.param("id"),
      effectiveDate: readRequiredString(body, "effectiveDate", "effectiveDate"),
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

    return c.json(
      successEnvelope(
        {
          left: true,
          immediate: result.immediate,
          closedBillCount: result.closedBillCount,
          conflictBillCount: result.conflictBillCount,
        },
        c.get("requestId"),
      ),
      200,
    );
  });

  app.post("/api/v1/memberships/:id/confirm-platform-removal", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    let note: string | undefined;
    try {
      const body = await parseJsonObject(c);
      note = readOptionalString(body, "note");
    } catch {
      note = undefined;
    }

    const result = await confirmMembershipPlatformRemoval({
      db,
      membershipId: c.req.param("id"),
      note,
      requestId: c.get("requestId"),
    });

    if (!result.ok) {
      throw new AppHttpError(
        mapFailureCodeToStatus(result.code),
        result.code,
        result.message,
      );
    }

    return c.json(successEnvelope({ confirmed: true }, c.get("requestId")), 200);
  });
}
