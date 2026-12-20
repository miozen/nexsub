import {
  clearBackupAndRestoreLogs,
  commitEncryptedRestore,
  createEncryptedBackupSnapshot,
  previewEncryptedRestore,
  readBackupModuleStatus,
  resetSystemToInitialState,
  sendEncryptedBackupToAdminDm,
  updateBackupScheduleConfig,
} from "../db/backup";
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
  readOptionalString,
  readRequiredString,
} from "./security";

function decodeBase64ToBytes(raw: string): Uint8Array {
  const clean = raw.replace(/^data:[^;]+;base64,/, "").trim();
  let bin: string;
  try {
    bin = atob(clean);
  } catch {
    throw new AppHttpError(400, "BAD_INPUT", "备份文件 Base64 格式无效。");
  }
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

export function registerBackupAndRestoreRoutes(app: NexSubHonoApp): void {
  app.get("/api/v1/backups", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: false });
    const data = await readBackupModuleStatus(db, c.env);
    return c.json(successEnvelope(data, c.get("requestId")), 200);
  });

  app.post("/api/v1/backups/export", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    let passphrase: string | undefined;
    try {
      const body = await parseJsonObject(c);
      passphrase = readOptionalString(body, "keyPassphrase");
    } catch {
      passphrase = undefined;
    }

    const res = await createEncryptedBackupSnapshot({
      db,
      env: c.env,
      backupKind: "manual_download",
      keyPassphrase: passphrase,
      requestId: c.get("requestId"),
    });
    if (!res.ok) {
      throw new AppHttpError(mapFailureCodeToStatus(res.code), res.code, res.message);
    }

    const bodyCopy = new Uint8Array(res.encryptedBytes.byteLength);
    bodyCopy.set(res.encryptedBytes);
    return new Response(bodyCopy, {
      status: 200,
      headers: {
        "Content-Type": res.encrypted ? "application/octet-stream" : "application/zip",
        "Content-Disposition": `attachment; filename="${res.filename}"`,
        "X-Backup-Id": res.backupId,
        "X-Backup-Encrypted": res.encrypted ? "1" : "0",
        "X-Backup-Restore-Validated": res.restoreValidated ? "1" : "0",
        "X-Backup-Manifest-Sha256": res.manifestSha256,
        "Cache-Control": "no-store",
      },
    });
  });

  app.delete("/api/v1/backups/logs", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const result = await clearBackupAndRestoreLogs({
      db,
      requestId: c.get("requestId"),
    });
    return c.json(successEnvelope(result, c.get("requestId")), 200);
  });

  app.patch("/api/v1/backups/schedule", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: false });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const autoBackupEnabled = readOptionalBoolean(body, "autoBackupEnabled");
    if (autoBackupEnabled === undefined) {
      throw new AppHttpError(400, "BAD_INPUT", "缺少 autoBackupEnabled 布尔参数。");
    }
    const frequency = (readOptionalString(body, "frequency") ?? "weekly") as
      | "weekly"
      | "daily";
    if (frequency !== "weekly" && frequency !== "daily") {
      throw new AppHttpError(400, "BAD_INPUT", "frequency 须为 weekly 或 daily。");
    }

    const res = await updateBackupScheduleConfig({
      db,
      env: c.env,
      autoBackupEnabled,
      frequency,
      requestId: c.get("requestId"),
    });
    if (!res.ok) {
      throw new AppHttpError(mapFailureCodeToStatus(res.code), res.code, res.message);
    }
    return c.json(successEnvelope(res.schedule, c.get("requestId")), 200);
  });

  app.post("/api/v1/backups/send-telegram", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    let passphrase: string | undefined;
    try {
      const body = await parseJsonObject(c);
      passphrase = readOptionalString(body, "keyPassphrase");
    } catch {
      passphrase = undefined;
    }

    const res = await sendEncryptedBackupToAdminDm({
      db,
      env: c.env,
      backupKind: "manual_download",
      keyPassphrase: passphrase,
      requestId: c.get("requestId"),
    });
    if (!res.ok) {
      throw new AppHttpError(mapFailureCodeToStatus(res.code), res.code, res.message);
    }
    return c.json(
      successEnvelope({ backupId: res.backupId, messageId: res.messageId }, c.get("requestId")),
      200,
    );
  });

  app.post("/api/v1/restore/preview", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const backupBase64 = readRequiredString(body, "backupBase64", "backupBase64");
    const keyPassphrase = readOptionalString(body, "keyPassphrase");

    const encryptedBytes = decodeBase64ToBytes(backupBase64);
    const res = await previewEncryptedRestore({
      encryptedBytes,
      env: c.env,
      keyPassphrase,
    });
    if (!res.ok) {
      throw new AppHttpError(mapFailureCodeToStatus(res.code), res.code, res.message);
    }
    return c.json(successEnvelope(res.preview, c.get("requestId")), 200);
  });

  app.post("/api/v1/restore/commit", async (c) => {
    // Allow restore while in maintenance mode (D211, AC-H06)!
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const backupBase64 = readRequiredString(body, "backupBase64", "backupBase64");
    const currentPassword = readRequiredString(
      body,
      "currentPassword",
      "currentPassword",
    );
    const confirmed = readOptionalBoolean(body, "confirmed") ?? false;
    const keyPassphrase = readOptionalString(body, "keyPassphrase");

    const encryptedBytes = decodeBase64ToBytes(backupBase64);
    const res = await commitEncryptedRestore({
      db,
      env: c.env,
      encryptedBytes,
      keyPassphrase,
      currentPassword,
      confirmed,
      checkpointBackupId: readOptionalString(body, "checkpointBackupId"),
      requestId: c.get("requestId"),
    });
    if (!res.ok) {
      throw new AppHttpError(mapFailureCodeToStatus(res.code), res.code, res.message);
    }
    return c.json(successEnvelope(res.result, c.get("requestId")), 200);
  });

  app.post("/api/v1/system/reset", async (c) => {
    const { db } = await requireSchemaGate(c, { allowMaintenance: true });
    await requireAuthenticatedSession(c, db, { verifyCsrf: true });
    const body = await parseJsonObject(c);
    const currentPassword = readRequiredString(
      body,
      "currentPassword",
      "currentPassword",
    );
    const confirmed = readOptionalBoolean(body, "confirmed") ?? false;

    const res = await resetSystemToInitialState({
      db,
      currentPassword,
      confirmed,
      requestId: c.get("requestId"),
    });
    if (!res.ok) {
      throw new AppHttpError(mapFailureCodeToStatus(res.code), res.code, res.message);
    }
    return c.json(
      successEnvelope(
        {
          reset: true,
          previousEpoch: res.previousEpoch,
          newEpoch: res.newEpoch,
        },
        c.get("requestId"),
      ),
      200,
    );
  });
}
