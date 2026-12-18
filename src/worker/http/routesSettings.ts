import type {
  DateFormatPreference,
  LocalIconKey,
  OpsStatusData,
  ThemePreference,
  TrustModePreference,
} from "../../shared/api";
import { isOwnerInitialized, verifyOwnerCurrentPassword } from "../db/auth";
import { setMaintenanceMode } from "../db/installation";
import {
  createCategory,
  createCurrency,
  createPlatform,
  createRegion,
  deleteCategory,
  deleteCurrency,
  deleteExchangeRate,
  deletePlatform,
  deleteRegion,
  updateCategory,
  updateCurrency,
  updatePlatform,
  updateRegion,
  upsertExchangeRate,
  type MutationFailure,
  type MutationSuccess,
} from "../db/referenceMutations";
import { seedReferenceData } from "../db/seed";
import {
  readPreferences,
  readReferenceDataBundle,
  restoreDefaultPreferences,
  updatePreferences,
} from "../db/settings";
import { resolveRuntimeConfig } from "../env";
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

function unwrapMutation(
  result: MutationSuccess | MutationFailure,
): void {
  if (!result.ok) {
    throw new AppHttpError(
      mapFailureCodeToStatus(result.code),
      result.code,
      result.message,
    );
  }
}

export function registerSettingsAndOpsRoutes(app: NexSubHonoApp): void {
  app.get("/api/v1/settings", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const preferences = await readPreferences(db);
    return c.json(successEnvelope(preferences, c.get("requestId")), 200);
  });

  app.patch("/api/v1/settings", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);

    const expectedVersion = readOptionalInt(body, "expectedVersion");
    if (expectedVersion === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少版本号 expectedVersion。");
    }

    const result = await updatePreferences({
      db,
      requestId: c.get("requestId"),
      patch: {
        expectedVersion,
        timezone: readOptionalString(body, "timezone"),
        baseCurrency: readOptionalString(body, "baseCurrency"),
        theme: readOptionalString(body, "theme") as ThemePreference | undefined,
        dateFormat: readOptionalString(body, "dateFormat") as
          | DateFormatPreference
          | undefined,
        sessionTtlDays: readOptionalInt(body, "sessionTtlDays"),
        defaultLeadDays: readOptionalInt(body, "defaultLeadDays"),
        defaultDueOffsetDays: readOptionalInt(body, "defaultDueOffsetDays"),
        defaultTrustMode: readOptionalString(body, "defaultTrustMode") as
          | TrustModePreference
          | undefined,
        defaultRenewalRemindDays: readOptionalInt(
          body,
          "defaultRenewalRemindDays",
        ),
        defaultLowBalanceRemindDays: readOptionalInt(
          body,
          "defaultLowBalanceRemindDays",
        ),
        defaultDailyNotifyTime: readOptionalString(
          body,
          "defaultDailyNotifyTime",
        ),
        defaultForecastDays: readOptionalInt(body, "defaultForecastDays"),
      },
    });

    if (!result.ok) {
      throw new AppHttpError(
        mapFailureCodeToStatus(result.code),
        result.code,
        result.message,
      );
    }

    return c.json(successEnvelope(result.preferences, c.get("requestId")), 200);
  });

  app.post("/api/v1/settings/restore-defaults", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);

    const currentPassword = readRequiredString(
      body,
      "currentPassword",
      "currentPassword",
    );
    if (!(await verifyOwnerCurrentPassword(db, currentPassword))) {
      throw new AppHttpError(401, "UNAUTHORIZED", "当前密码校验失败。");
    }

    const preferences = await restoreDefaultPreferences({
      db,
      requestId: c.get("requestId"),
    });
    return c.json(successEnvelope(preferences, c.get("requestId")), 200);
  });

  app.get("/api/v1/reference-data", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const bundle = await readReferenceDataBundle(db);
    return c.json(successEnvelope(bundle, c.get("requestId")), 200);
  });

  app.post("/api/v1/reference-data/seed", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const seedResult = await seedReferenceData(db);
    const bundle = await readReferenceDataBundle(db);
    return c.json(
      successEnvelope({ seedResult, bundle }, c.get("requestId")),
      200,
    );
  });

  app.post("/api/v1/reference-data/categories", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    unwrapMutation(
      await createCategory({
        db,
        name: readRequiredString(body, "name", "name"),
        iconKey: readRequiredString(body, "iconKey", "iconKey"),
        sortOrder: readOptionalInt(body, "sortOrder"),
        requestId: c.get("requestId"),
      }),
    );
    const bundle = await readReferenceDataBundle(db);
    return c.json(successEnvelope(bundle, c.get("requestId")), 201);
  });

  app.patch("/api/v1/reference-data/categories/:id", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    unwrapMutation(
      await updateCategory({
        db,
        id: c.req.param("id"),
        name: readOptionalString(body, "name"),
        iconKey: readOptionalString(body, "iconKey") as LocalIconKey | undefined,
        sortOrder: readOptionalInt(body, "sortOrder"),
        isActive: readOptionalBoolean(body, "isActive"),
        requestId: c.get("requestId"),
      }),
    );
    const bundle = await readReferenceDataBundle(db);
    return c.json(successEnvelope(bundle, c.get("requestId")), 200);
  });

  app.delete("/api/v1/reference-data/categories/:id", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    unwrapMutation(
      await deleteCategory({
        db,
        id: c.req.param("id"),
        requestId: c.get("requestId"),
      }),
    );
    const bundle = await readReferenceDataBundle(db);
    return c.json(successEnvelope(bundle, c.get("requestId")), 200);
  });

  app.post("/api/v1/reference-data/platforms", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    unwrapMutation(
      await createPlatform({
        db,
        name: readRequiredString(body, "name", "name"),
        categoryId: readOptionalNullableString(body, "categoryId"),
        iconKey: readOptionalNullableString(body, "iconKey"),
        sortOrder: readOptionalInt(body, "sortOrder"),
        requestId: c.get("requestId"),
      }),
    );
    const bundle = await readReferenceDataBundle(db);
    return c.json(successEnvelope(bundle, c.get("requestId")), 201);
  });

  app.patch("/api/v1/reference-data/platforms/:id", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    unwrapMutation(
      await updatePlatform({
        db,
        id: c.req.param("id"),
        name: readOptionalString(body, "name"),
        categoryId: readOptionalNullableString(body, "categoryId"),
        iconKey: readOptionalNullableString(body, "iconKey"),
        sortOrder: readOptionalInt(body, "sortOrder"),
        isActive: readOptionalBoolean(body, "isActive"),
        requestId: c.get("requestId"),
      }),
    );
    const bundle = await readReferenceDataBundle(db);
    return c.json(successEnvelope(bundle, c.get("requestId")), 200);
  });

  app.delete("/api/v1/reference-data/platforms/:id", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    unwrapMutation(
      await deletePlatform({
        db,
        id: c.req.param("id"),
        requestId: c.get("requestId"),
      }),
    );
    const bundle = await readReferenceDataBundle(db);
    return c.json(successEnvelope(bundle, c.get("requestId")), 200);
  });

  app.post("/api/v1/reference-data/currencies", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const minorUnits = readOptionalInt(body, "minorUnits") ?? 2;
    unwrapMutation(
      await createCurrency({
        db,
        code: readRequiredString(body, "code", "code"),
        name: readRequiredString(body, "name", "name"),
        symbol: readRequiredString(body, "symbol", "symbol"),
        minorUnits,
        sortOrder: readOptionalInt(body, "sortOrder"),
        requestId: c.get("requestId"),
      }),
    );
    const bundle = await readReferenceDataBundle(db);
    return c.json(successEnvelope(bundle, c.get("requestId")), 201);
  });

  app.patch("/api/v1/reference-data/currencies/:code", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    unwrapMutation(
      await updateCurrency({
        db,
        code: c.req.param("code"),
        name: readOptionalString(body, "name"),
        symbol: readOptionalString(body, "symbol"),
        sortOrder: readOptionalInt(body, "sortOrder"),
        isActive: readOptionalBoolean(body, "isActive"),
        requestId: c.get("requestId"),
      }),
    );
    const bundle = await readReferenceDataBundle(db);
    return c.json(successEnvelope(bundle, c.get("requestId")), 200);
  });

  app.delete("/api/v1/reference-data/currencies/:code", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    unwrapMutation(
      await deleteCurrency({
        db,
        code: c.req.param("code"),
        requestId: c.get("requestId"),
      }),
    );
    const bundle = await readReferenceDataBundle(db);
    return c.json(successEnvelope(bundle, c.get("requestId")), 200);
  });

  app.post("/api/v1/reference-data/regions", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    unwrapMutation(
      await createRegion({
        db,
        code: readRequiredString(body, "code", "code"),
        name: readRequiredString(body, "name", "name"),
        sortOrder: readOptionalInt(body, "sortOrder"),
        requestId: c.get("requestId"),
      }),
    );
    const bundle = await readReferenceDataBundle(db);
    return c.json(successEnvelope(bundle, c.get("requestId")), 201);
  });

  app.patch("/api/v1/reference-data/regions/:id", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    unwrapMutation(
      await updateRegion({
        db,
        id: c.req.param("id"),
        name: readOptionalString(body, "name"),
        sortOrder: readOptionalInt(body, "sortOrder"),
        isActive: readOptionalBoolean(body, "isActive"),
        requestId: c.get("requestId"),
      }),
    );
    const bundle = await readReferenceDataBundle(db);
    return c.json(successEnvelope(bundle, c.get("requestId")), 200);
  });

  app.delete("/api/v1/reference-data/regions/:id", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    unwrapMutation(
      await deleteRegion({
        db,
        id: c.req.param("id"),
        requestId: c.get("requestId"),
      }),
    );
    const bundle = await readReferenceDataBundle(db);
    return c.json(successEnvelope(bundle, c.get("requestId")), 200);
  });

  app.post("/api/v1/rates", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    unwrapMutation(
      await upsertExchangeRate({
        db,
        fromCurrency: readRequiredString(body, "fromCurrency", "fromCurrency"),
        toCurrency: readRequiredString(body, "toCurrency", "toCurrency"),
        rateDecimal: readRequiredString(body, "rateDecimal", "rateDecimal"),
        effectiveAt: readOptionalString(body, "effectiveAt"),
        note: readOptionalString(body, "note"),
        requestId: c.get("requestId"),
      }),
    );
    const bundle = await readReferenceDataBundle(db);
    return c.json(successEnvelope(bundle, c.get("requestId")), 200);
  });

  app.delete("/api/v1/rates/:id", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    unwrapMutation(
      await deleteExchangeRate({
        db,
        id: c.req.param("id"),
        requestId: c.get("requestId"),
      }),
    );
    const bundle = await readReferenceDataBundle(db);
    return c.json(successEnvelope(bundle, c.get("requestId")), 200);
  });

  app.get("/api/v1/ops/status", async (c) => {
    const { db, installation } = await requireSchemaGate(c, {
      allowMaintenance: true,
    });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const runtime = resolveRuntimeConfig(c.env);
    const initialized = await isOwnerInitialized(db);

    const data: OpsStatusData = {
      appVersion: runtime.appVersion,
      environment: runtime.environment,
      schemaVersion: installation.schemaVersion,
      expectedSchemaVersion: runtime.expectedSchemaVersion,
      runtimeEpoch: installation.runtimeEpoch,
      maintenanceMode: installation.maintenanceMode,
      automationPaused: installation.automationPaused,
      initialized,
    };
    return c.json(successEnvelope(data, c.get("requestId")), 200);
  });

  app.post("/api/v1/ops/maintenance", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const enabled = readOptionalBoolean(body, "enabled");
    if (enabled === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少布尔字段 enabled。");
    }
    const currentPassword = readRequiredString(
      body,
      "currentPassword",
      "currentPassword",
    );
    if (!(await verifyOwnerCurrentPassword(db, currentPassword))) {
      throw new AppHttpError(401, "UNAUTHORIZED", "当前密码校验失败。");
    }

    const updated = await setMaintenanceMode({
      db,
      enabled,
      requestId: c.get("requestId"),
    });
    return c.json(
      successEnvelope(
        { maintenanceMode: updated?.maintenanceMode ?? enabled },
        c.get("requestId"),
      ),
      200,
    );
  });
}
