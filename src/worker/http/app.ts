import { Hono } from "hono";
import { evaluateSchemaCompatibility } from "../../domain/system/schema";
import type { HealthStatusData, SchemaHealthState } from "../../shared/api";
import { readInstallationState } from "../db/installation";
import { resolveRuntimeConfig, type WorkerBindings } from "../env";
import { AppHttpError, jsonErrorResponse, successEnvelope } from "./errors";
import type { AppVariables } from "./guards";
import { registerAccountAndQrRoutes } from "./routesAccounts";
import { registerAuthRoutes } from "./routesAuth";
import { registerBackupAndRestoreRoutes } from "./routesBackup";
import { registerBillingSettlementRoutes } from "./routesBills";
import { registerCarsAndMembersRoutes } from "./routesCarsMembers";
import { registerReportsDataAndOpsRoutes } from "./routesReports";
import { registerSettingsAndOpsRoutes } from "./routesSettings";
import { registerSubscriptionAndBillRoutes } from "./routesSubscriptions";
import { registerTelegramAndSchedulerRoutes } from "./routesTelegram";

export type NexSubHonoApp = Hono<{
  Bindings: WorkerBindings;
  Variables: AppVariables;
}>;

export function createApp(): NexSubHonoApp {
  const app: NexSubHonoApp = new Hono();

  app.use("*", async (c, next) => {
    const requestId = crypto.randomUUID();
    c.set("requestId", requestId);
    await next();
    c.header("X-Request-Id", requestId);
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
  });

  app.use("/api/*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
  });

  app.get("/api/v1/health", async (c) => {
    const requestId = c.get("requestId");
    const runtime = resolveRuntimeConfig(c.env);
    const dbResult = await readInstallationState(c.env?.DB);

    let schemaState: SchemaHealthState = "unknown";
    let schemaVersion: number | null = null;
    let maintenanceMode: boolean | null = null;
    let automationPaused: boolean | null = null;
    let healthy = false;

    if (dbResult.status === "connected") {
      const compatibility = evaluateSchemaCompatibility(
        dbResult.installation,
        runtime.expectedSchemaVersion,
      );
      schemaState = compatibility.status;
      schemaVersion = compatibility.actualVersion;
      if (dbResult.installation) {
        maintenanceMode = dbResult.installation.maintenanceMode;
        automationPaused = dbResult.installation.automationPaused;
      }
      healthy = compatibility.compatible && !dbResult.installation?.maintenanceMode;
    } else if (dbResult.status === "error" && dbResult.reason === "missing_schema") {
      schemaState = "uninitialized";
    }

    const payload: HealthStatusData = {
      service: "nexsub",
      status: healthy ? "ok" : "degraded",
      environment: runtime.environment,
      appVersion: runtime.appVersion,
      checks: {
        database: dbResult.status,
        schema: schemaState,
        schemaVersion,
        expectedSchemaVersion: runtime.expectedSchemaVersion,
        maintenanceMode,
        automationPaused,
      },
      timestamp: new Date().toISOString(),
    };

    return c.json(successEnvelope(payload, requestId), healthy ? 200 : 503);
  });

  registerAuthRoutes(app);
  registerSettingsAndOpsRoutes(app);
  registerSubscriptionAndBillRoutes(app);
  registerCarsAndMembersRoutes(app);
  registerAccountAndQrRoutes(app);
  registerBillingSettlementRoutes(app);
  registerTelegramAndSchedulerRoutes(app);
  registerReportsDataAndOpsRoutes(app);
  registerBackupAndRestoreRoutes(app);

  app.all("/api/*", (c) => {
    return jsonErrorResponse(
      c,
      404,
      "NOT_FOUND",
      "API route not found.",
      c.get("requestId"),
    );
  });

  app.all("/telegram/*", (c) => {
    return jsonErrorResponse(
      c,
      404,
      "NOT_FOUND",
      "Telegram route not found.",
      c.get("requestId"),
    );
  });

  app.all("*", async (c) => {
    if (c.env?.ASSETS) {
      return c.env.ASSETS.fetch(c.req.raw);
    }
    return jsonErrorResponse(
      c,
      404,
      "NOT_FOUND",
      "Resource not found.",
      c.get("requestId"),
    );
  });

  app.onError((err, c) => {
    const requestId = c.get("requestId") || crypto.randomUUID();
    if (err instanceof AppHttpError) {
      return jsonErrorResponse(c, err.status, err.code, err.message, requestId);
    }
    return jsonErrorResponse(
      c,
      500,
      "INTERNAL_ERROR",
      "Internal server error.",
      requestId,
    );
  });

  return app;
}
