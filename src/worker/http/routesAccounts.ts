import {
  calibrateAccountBalance,
  computeAccountForecastFromDb,
  createAccount,
  createChannel,
  createQrAsset,
  getQrAssetBinary,
  listAccountLedger,
  listAccounts,
  listChannels,
  listQrAssets,
  rechargeAccount,
  transferBetweenAccounts,
  updateChannel,
} from "../db/accounts";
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
  if (value === undefined || value === null) return value;
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new AppHttpError(400, "BAD_INPUT", `字段 ${key} 必须为整数或 null。`);
  }
  return value;
}

export function registerAccountAndQrRoutes(app: NexSubHonoApp): void {
  app.get("/api/v1/channels", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const items = await listChannels(db);
    return c.json(successEnvelope(items, c.get("requestId")), 200);
  });

  app.post("/api/v1/channels", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);

    const result = await createChannel({
      db,
      name: readRequiredString(body, "name", "name"),
      kind: readOptionalString(body, "kind"),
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
      successEnvelope({ channelId: result.channelId }, c.get("requestId")),
      201,
    );
  });

  app.patch("/api/v1/channels/:id", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const expectedVersion = readOptionalInt(body, "expectedVersion");
    if (expectedVersion === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少版本号 expectedVersion。");
    }

    const result = await updateChannel({
      db,
      id: c.req.param("id"),
      expectedVersion,
      name: readOptionalString(body, "name"),
      kind: readOptionalString(body, "kind"),
      isActive: readOptionalBoolean(body, "isActive"),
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

  app.get("/api/v1/accounts", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const items = await listAccounts(db);
    return c.json(successEnvelope(items, c.get("requestId")), 200);
  });

  app.post("/api/v1/accounts", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);

    const result = await createAccount({
      db,
      channelId: readOptionalNullableString(body, "channelId"),
      name: readRequiredString(body, "name", "name"),
      accountKind: readRequiredString(body, "accountKind", "accountKind"),
      currencyCode: readRequiredString(body, "currencyCode", "currencyCode"),
      balanceEnabled: readOptionalBoolean(body, "balanceEnabled") ?? false,
      initialBalanceMinor: readOptionalInt(body, "initialBalanceMinor"),
      safetyMarginMinor: readOptionalInt(body, "safetyMarginMinor"),
      lowBalanceRemindDaysOverride: readOptionalNullableInt(
        body,
        "lowBalanceRemindDaysOverride",
      ),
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
      successEnvelope({ accountId: result.accountId }, c.get("requestId")),
      201,
    );
  });

  app.get("/api/v1/accounts/:id/ledger", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const items = await listAccountLedger(db, c.req.param("id"));
    return c.json(successEnvelope(items, c.get("requestId")), 200);
  });

  app.post("/api/v1/accounts/:id/recharge", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const amountMinor = readOptionalInt(body, "amountMinor");
    if (amountMinor === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少充值金额 amountMinor。");
    }

    const result = await rechargeAccount({
      db,
      accountId: c.req.param("id"),
      amountMinor,
      purchaseCostMinor: readOptionalNullableInt(body, "purchaseCostMinor"),
      purchaseCostCurrencyCode: readOptionalNullableString(
        body,
        "purchaseCostCurrencyCode",
      ),
      note: readOptionalString(body, "note"),
      occurredAt: readOptionalString(body, "occurredAt"),
      commandKey: readRequiredString(body, "commandKey", "commandKey"),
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
        { ledgerId: result.ledgerId, replayed: result.replayed },
        c.get("requestId"),
      ),
      200,
    );
  });

  app.post("/api/v1/accounts/:id/calibrate", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const targetBalanceMinor = readOptionalInt(body, "targetBalanceMinor");
    if (targetBalanceMinor === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少目标余额 targetBalanceMinor。");
    }

    const result = await calibrateAccountBalance({
      db,
      accountId: c.req.param("id"),
      targetBalanceMinor,
      note: readOptionalString(body, "note"),
      commandKey: readRequiredString(body, "commandKey", "commandKey"),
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
        { deltaMinor: result.deltaMinor, replayed: result.replayed },
        c.get("requestId"),
      ),
      200,
    );
  });

  app.get("/api/v1/accounts/:id/forecast", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const windowRaw = c.req.query("windowDays");
    const windowDays = windowRaw ? Number.parseInt(windowRaw, 10) : undefined;
    const asOfDate = c.req.query("asOfDate") || undefined;

    const forecast = await computeAccountForecastFromDb({
      db,
      accountId: c.req.param("id"),
      windowDays: Number.isFinite(windowDays) ? windowDays : undefined,
      asOfDate,
    });
    if (!forecast) {
      throw new AppHttpError(404, "NOT_FOUND", "账户不存在。");
    }
    return c.json(successEnvelope(forecast, c.get("requestId")), 200);
  });

  app.post("/api/v1/transfers", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const fromMinor = readOptionalInt(body, "fromMinor");
    const toMinor = readOptionalInt(body, "toMinor");
    if (fromMinor === undefined || toMinor === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少转出或转入金额。");
    }

    const result = await transferBetweenAccounts({
      db,
      fromAccountId: readRequiredString(body, "fromAccountId", "fromAccountId"),
      toAccountId: readRequiredString(body, "toAccountId", "toAccountId"),
      fromMinor,
      toMinor,
      feeMinor: readOptionalInt(body, "feeMinor"),
      feeAccountId: readOptionalNullableString(body, "feeAccountId"),
      note: readOptionalString(body, "note"),
      commandKey: readRequiredString(body, "commandKey", "commandKey"),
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
        { transferId: result.transferId, replayed: result.replayed },
        c.get("requestId"),
      ),
      200,
    );
  });

  app.get("/api/v1/qr-assets", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const items = await listQrAssets(db);
    return c.json(successEnvelope(items, c.get("requestId")), 200);
  });

  app.post("/api/v1/qr-assets", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);

    const result = await createQrAsset({
      db,
      channelId: readOptionalNullableString(body, "channelId"),
      label: readRequiredString(body, "label", "label"),
      contentType: readRequiredString(body, "contentType", "contentType"),
      imageBase64: readRequiredString(body, "imageBase64", "imageBase64"),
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
      successEnvelope({ qrId: result.qrId }, c.get("requestId")),
      201,
    );
  });

  app.get("/api/v1/qr-assets/:id/image", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const asset = await getQrAssetBinary(db, c.req.param("id"));
    if (!asset) {
      throw new AppHttpError(404, "NOT_FOUND", "二维码资源不存在。");
    }
    return new Response(asset.bytes, {
      status: 200,
      headers: {
        "Content-Type": asset.contentType,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
}
