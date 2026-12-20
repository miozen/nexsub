import type { SettlementSource } from "../../shared/api";
import {
  adjustBill,
  bulkConfirmBills,
  getBillDetail,
  listPendingPaymentClaims,
  reconcileSettlement,
  recordBillPayment,
  refundOrCorrectBill,
  reviewPaymentClaim,
  submitPaymentClaim,
  voidBill,
} from "../db/settlements";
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

function isValidSource(v: string | undefined): v is SettlementSource {
  return (
    v === "manual_verified" || v === "self_reported" || v === "inferred"
  );
}

export function registerBillingSettlementRoutes(app: NexSubHonoApp): void {
  app.get("/api/v1/bills/:id", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const detail = await getBillDetail(db, c.req.param("id"));
    if (!detail) {
      throw new AppHttpError(404, "NOT_FOUND", "账单不存在。");
    }
    return c.json(successEnvelope(detail, c.get("requestId")), 200);
  });

  app.post("/api/v1/bills/:id/payments", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);

    const billMinor = readOptionalInt(body, "billMinor");
    if (billMinor === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少账单结算金额 billMinor。");
    }
    const rawSource = readOptionalString(body, "source");
    if (rawSource !== undefined && !isValidSource(rawSource)) {
      throw new AppHttpError(400, "BAD_INPUT", "无效的资金来源类型。");
    }

    const result = await recordBillPayment({
      db,
      billId: c.req.param("id"),
      billMinor,
      source: rawSource,
      accountId: readOptionalNullableString(body, "accountId"),
      accountMinor: readOptionalNullableInt(body, "accountMinor"),
      feeMinor: readOptionalInt(body, "feeMinor"),
      baseCostMinor: readOptionalNullableInt(body, "baseCostMinor"),
      baseCostCurrencyCode: readOptionalNullableString(
        body,
        "baseCostCurrencyCode",
      ),
      exchangeRateText: readOptionalNullableString(body, "exchangeRateText"),
      note: readOptionalString(body, "note"),
      occurredAt: readOptionalString(body, "occurredAt"),
      expectedBillVersion: readOptionalInt(body, "expectedBillVersion"),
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
        { settlementId: result.settlementId, replayed: result.replayed },
        c.get("requestId"),
      ),
      200,
    );
  });

  app.post("/api/v1/bills/:id/claims", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);

    const result = await submitPaymentClaim({
      db,
      billId: c.req.param("id"),
      memberId: readOptionalNullableString(body, "memberId"),
      actorTgUserId: readOptionalNullableString(body, "actorTgUserId"),
      source: "web_manual",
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
    return c.json(successEnvelope(result, c.get("requestId")), 200);
  });

  app.get("/api/v1/claims/pending", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const items = await listPendingPaymentClaims(db);
    return c.json(successEnvelope(items, c.get("requestId")), 200);
  });

  app.post("/api/v1/claims/:id/accept", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);

    const result = await reviewPaymentClaim({
      db,
      claimId: c.req.param("id"),
      decision: "accept",
      accountId: readOptionalNullableString(body, "accountId"),
      accountMinor: readOptionalNullableInt(body, "accountMinor"),
      reviewNote: readOptionalString(body, "reviewNote"),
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
    return c.json(successEnvelope(result, c.get("requestId")), 200);
  });

  app.post("/api/v1/claims/:id/reject", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);

    const result = await reviewPaymentClaim({
      db,
      claimId: c.req.param("id"),
      decision: "reject",
      reviewNote: readOptionalString(body, "reviewNote"),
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
    return c.json(successEnvelope(result, c.get("requestId")), 200);
  });

  app.post("/api/v1/payments/:id/reconcile", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);

    const result = await reconcileSettlement({
      db,
      settlementId: c.req.param("id"),
      accountId: readRequiredString(body, "accountId", "accountId"),
      accountMinor: readOptionalNullableInt(body, "accountMinor"),
      baseCostMinor: readOptionalNullableInt(body, "baseCostMinor"),
      baseCostCurrencyCode: readOptionalNullableString(
        body,
        "baseCostCurrencyCode",
      ),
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
    return c.json(successEnvelope(result, c.get("requestId")), 200);
  });

  app.post("/api/v1/bills/:id/adjustments", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const signedAmountMinor = readOptionalInt(body, "signedAmountMinor");
    if (signedAmountMinor === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少调整金额 signedAmountMinor。");
    }
    const kind = readRequiredString(body, "kind", "kind");
    if (
      kind !== "discount" &&
      kind !== "waiver" &&
      kind !== "surcharge" &&
      kind !== "correction"
    ) {
      throw new AppHttpError(400, "BAD_INPUT", "无效的调整类型。");
    }

    const result = await adjustBill({
      db,
      billId: c.req.param("id"),
      signedAmountMinor,
      kind,
      reason: readRequiredString(body, "reason", "reason"),
      expectedBillVersion: readOptionalInt(body, "expectedBillVersion"),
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
    return c.json(successEnvelope(result, c.get("requestId")), 200);
  });

  app.post("/api/v1/bills/:id/refunds", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const refundMinor = readOptionalInt(body, "refundMinor");
    if (refundMinor === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少退款金额 refundMinor。");
    }

    const result = await refundOrCorrectBill({
      db,
      billId: c.req.param("id"),
      kind: "refund",
      refundMinor,
      waiveMinor: readOptionalInt(body, "waiveMinor"),
      accountId: readOptionalNullableString(body, "accountId"),
      accountMinor: readOptionalNullableInt(body, "accountMinor"),
      feeMinor: readOptionalInt(body, "feeMinor"),
      baseCostMinor: readOptionalNullableInt(body, "baseCostMinor"),
      relatedSettlementId: readOptionalNullableString(
        body,
        "relatedSettlementId",
      ),
      reason: readRequiredString(body, "reason", "reason"),
      expectedBillVersion: readOptionalInt(body, "expectedBillVersion"),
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
    return c.json(successEnvelope(result, c.get("requestId")), 200);
  });

  app.post("/api/v1/bills/:id/corrections", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const correctionMinor = readOptionalInt(body, "correctionMinor");
    if (correctionMinor === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少冲销金额 correctionMinor。");
    }

    const result = await refundOrCorrectBill({
      db,
      billId: c.req.param("id"),
      kind: "correction",
      refundMinor: correctionMinor,
      accountId: readOptionalNullableString(body, "accountId"),
      accountMinor: readOptionalNullableInt(body, "accountMinor"),
      relatedSettlementId: readOptionalNullableString(
        body,
        "relatedSettlementId",
      ),
      reason: readRequiredString(body, "reason", "reason"),
      expectedBillVersion: readOptionalInt(body, "expectedBillVersion"),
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
    return c.json(successEnvelope(result, c.get("requestId")), 200);
  });

  app.post("/api/v1/bills/:id/void", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);

    const result = await voidBill({
      db,
      billId: c.req.param("id"),
      reason: readRequiredString(body, "reason", "reason"),
      expectedBillVersion: readOptionalInt(body, "expectedBillVersion"),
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
    return c.json(successEnvelope(result, c.get("requestId")), 200);
  });

  app.post("/api/v1/bills/bulk-confirm", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);

    if (readOptionalBoolean(body, "confirmed") !== true) {
      throw new AppHttpError(
        400,
        "BAD_INPUT",
        "批量确认必须明确传入二次确认标志 confirmed: true。",
      );
    }

    const rawItems = body.items;
    if (!Array.isArray(rawItems) || rawItems.length === 0 || rawItems.length > 50) {
      throw new AppHttpError(400, "BAD_INPUT", "批量确认条目数须在 1–50 之间。");
    }

    const accountId = readOptionalNullableString(body, "accountId");
    const items = rawItems.map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new AppHttpError(400, "BAD_INPUT", "批量确认条目格式无效。");
      }
      const obj = entry as Record<string, unknown>;
      return {
        billId: readRequiredString(obj, "billId", "billId"),
        commandKey: readRequiredString(obj, "commandKey", "commandKey"),
        accountId: readOptionalNullableString(obj, "accountId") ?? accountId,
      };
    });

    const result = await bulkConfirmBills({
      db,
      items,
      requestId: c.get("requestId"),
    });
    return c.json(successEnvelope(result, c.get("requestId")), 200);
  });
}
