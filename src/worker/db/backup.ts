import {
  BACKUP_FORMAT_ID,
  BACKUP_FORMAT_VERSION,
  decryptBackupArchive,
  detectBackupContainerFormat,
  encryptBackupArchive,
  packStoreZip,
  sha256BytesHex,
  unpackStoreZip,
  validateUnpackedBackup,
  type BackupManifest,
  type BackupQrEntry,
} from "../../domain/backup/cryptoZip";
import { sanitizeBotErrorMessage } from "../../domain/notifications/reminders";
import { CURRENT_SCHEMA_VERSION } from "../../domain/system/schema";
import type {
  BackupModuleStatusData,
  BackupRecordItem,
  BackupScheduleConfig,
  RestoreCommitResult,
  RestoreJobItem,
  RestorePreviewResult,
} from "../../shared/api";
import type { WorkerBindings } from "../env";
import { TelegramApiClient, type TelegramTransport } from "../telegram/client";
import { prepareAuditStatement } from "./audit";
import { verifyOwnerCurrentPassword } from "./auth";
import { readInstallationState } from "./installation";
import { buildReferenceSeedStatements } from "./seed";
import { readTelegramConfig, resolveTelegramCredentials } from "./telegram";

/**
 * Exact parent-before-child order for portable backup & replace-restore (D204, D205).
 * Explicitly EXCLUDES owner_auth, sessions, auth_grants, auth_rate_limits,
 * telegram_bind_codes, telegram_callback_tokens, outbox_events, job_leases, job_runs.
 */
const BACKUP_BUSINESS_TABLES = [
  "preferences",
  "reference_categories",
  "reference_platforms",
  "reference_currencies",
  "reference_regions",
  "exchange_rates",
  "payment_channels",
  "payment_accounts",
  "members",
  "tg_identities",
  "subscriptions",
  "cars",
  "memberships",
  "cycle_schedules",
  "cycle_revisions",
  "bill_batches",
  "bills",
  "bill_adjustments",
  "settlements",
  "cash_allocations",
  "payment_claims",
  "account_ledger",
  "account_transfers",
  "command_receipts",
  "telegram_config",
  "telegram_targets",
  "telegram_member_discoveries",
  "car_notification_configs",
  "notification_rules",
  "message_templates",
  "telegram_message_bindings",
  "reminder_dispatches",
  "import_batches",
  "audit_events",
] as const;

export async function readBackupModuleStatus(
  db: D1Database,
  env: WorkerBindings,
): Promise<BackupModuleStatusData> {
  const [instRow, schedRow, backupRows, restoreRows] = await Promise.all([
    db
      .prepare(`SELECT restore_state FROM installation WHERE id = 1 LIMIT 1`)
      .first<{ restore_state: "normal" | "restoring" | "failed" }>(),
    db
      .prepare(`SELECT * FROM backup_schedule_config WHERE id = 1 LIMIT 1`)
      .first<{
        auto_backup_enabled: number;
        frequency: "weekly" | "daily";
        last_sent_at: string | null;
        last_status: string | null;
        version: number;
        updated_at: string;
      }>(),
    db
      .prepare(`SELECT * FROM backup_records ORDER BY created_at DESC LIMIT 30`)
      .all<{
        id: string;
        backup_kind: BackupRecordItem["backupKind"];
        format_version: number;
        schema_version: number;
        runtime_epoch: number;
        snapshot_at: string;
        manifest_sha256: string;
        byte_size: number;
        record_counts_json: string;
        status: "succeeded" | "failed";
        delivery_status: BackupRecordItem["deliveryStatus"];
        error_message: string;
        created_at: string;
      }>(),
    db
      .prepare(`SELECT * FROM restore_jobs ORDER BY created_at DESC LIMIT 20`)
      .all<{
        id: string;
        source_manifest_sha256: string;
        source_schema_version: number;
        source_snapshot_at: string;
        pre_restore_checkpoint_id: string | null;
        previous_epoch: number;
        new_epoch: number | null;
        status: RestoreJobItem["status"];
        error_message: string;
        created_at: string;
        updated_at: string;
      }>(),
  ]);

  const keyConfigured = Boolean(
    env.BACKUP_ENCRYPTION_KEY && env.BACKUP_ENCRYPTION_KEY.trim().length > 0,
  );

  const schedule: BackupScheduleConfig = schedRow
    ? {
        autoBackupEnabled: schedRow.auto_backup_enabled === 1,
        frequency: schedRow.frequency,
        lastSentAt: schedRow.last_sent_at,
        lastStatus: schedRow.last_status,
        keyConfigured,
        version: schedRow.version,
        updatedAt: schedRow.updated_at,
      }
    : {
        autoBackupEnabled: false,
        frequency: "weekly",
        lastSentAt: null,
        lastStatus: null,
        keyConfigured,
        version: 1,
        updatedAt: new Date().toISOString(),
      };

  const backups: BackupRecordItem[] = backupRows.results.map((r) => {
    let counts: Record<string, number>;
    try {
      counts = JSON.parse(r.record_counts_json) as Record<string, number>;
    } catch {
      counts = {};
    }
    return {
      id: r.id,
      backupKind: r.backup_kind,
      formatVersion: r.format_version,
      schemaVersion: r.schema_version,
      runtimeEpoch: r.runtime_epoch,
      snapshotAt: r.snapshot_at,
      manifestSha256: r.manifest_sha256,
      byteSize: r.byte_size,
      recordCounts: counts,
      status: r.status,
      deliveryStatus: r.delivery_status,
      errorMessage: r.error_message,
      createdAt: r.created_at,
    };
  });

  const restores: RestoreJobItem[] = restoreRows.results.map((r) => ({
    id: r.id,
    sourceManifestSha256: r.source_manifest_sha256,
    sourceSchemaVersion: r.source_schema_version,
    sourceSnapshotAt: r.source_snapshot_at,
    preRestoreCheckpointId: r.pre_restore_checkpoint_id,
    previousEpoch: r.previous_epoch,
    newEpoch: r.new_epoch,
    status: r.status,
    errorMessage: r.error_message,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));

  return {
    restoreState: instRow?.restore_state ?? "normal",
    schedule,
    backups,
    restores,
  };
}

export async function updateBackupScheduleConfig(params: {
  db: D1Database;
  env: WorkerBindings;
  autoBackupEnabled: boolean;
  frequency: "weekly" | "daily";
  requestId: string;
}): Promise<
  | { ok: true; schedule: BackupScheduleConfig }
  | { ok: false; code: "UNPROCESSABLE_ENTITY"; message: string }
> {
  if (params.autoBackupEnabled) {
    const tg = await readTelegramConfig(params.db, params.env);
    if (!tg.botTokenConfigured || !tg.adminBound || !tg.adminPrivateChatId) {
      return {
        ok: false,
        code: "UNPROCESSABLE_ENTITY",
        message: "启用自动 Telegram 备份前，必须先配置 Bot Token 并绑定单管理员私聊。",
      };
    }
  }

  const nowIso = new Date().toISOString();
  await params.db.batch([
    params.db
      .prepare(
        `UPDATE backup_schedule_config
         SET auto_backup_enabled = ?, frequency = ?, version = version + 1, updated_at = ?
         WHERE id = 1`,
      )
      .bind(params.autoBackupEnabled ? 1 : 0, params.frequency, nowIso),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "backup.schedule.update",
      entityType: "backup_schedule_config",
      entityId: "1",
      summary: `更新自动加密备份策略：${params.autoBackupEnabled ? `开启 (${params.frequency})` : "关闭"}`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);

  const status = await readBackupModuleStatus(params.db, params.env);
  return { ok: true, schedule: status.schedule };
}

export async function createEncryptedBackupSnapshot(params: {
  db: D1Database;
  env: WorkerBindings;
  backupKind: BackupRecordItem["backupKind"];
  keyPassphrase?: string;
  requestId: string;
}): Promise<
  | {
      ok: true;
      backupId: string;
      filename: string;
      encrypted: boolean;
      encryptedBytes: Uint8Array;
      manifest: BackupManifest;
      manifestSha256: string;
    }
  | {
      ok: false;
      code: "BAD_INPUT" | "UNPROCESSABLE_ENTITY" | "INTERNAL_ERROR";
      message: string;
    }
> {
  // D294: Encryption is optional (any non-empty passphrase encrypts to .nxbk; empty string explicitly requests plain .zip;
  // undefined falls back to env.BACKUP_ENCRYPTION_KEY when set, otherwise plain .zip).
  const key =
    params.keyPassphrase !== undefined
      ? params.keyPassphrase.trim()
      : (params.env.BACKUP_ENCRYPTION_KEY?.trim() ?? "");
  const shouldEncrypt = key.length > 0;

  const installRes = await readInstallationState(params.db);
  if (installRes.status !== "connected" || !installRes.installation) {
    return { ok: false, code: "INTERNAL_ERROR", message: "数据库元数据未就绪。" };
  }

  const backupId = `bkp_${crypto.randomUUID().slice(0, 8)}`;
  const snapshotAt = new Date().toISOString();

  try {
    const tables: Record<string, Array<Record<string, unknown>>> = {};
    const counts: Record<string, number> = {};

    for (const table of BACKUP_BUSINESS_TABLES) {
      const res = await params.db
        .prepare(`SELECT * FROM ${table}`)
        .all<Record<string, unknown>>();
      tables[table] = res.results;
      counts[table] = res.results.length;
    }

    const qrRes = await params.db
      .prepare(
        `SELECT id, channel_id, label, content_type, byte_size, sha256_hex,
                image_base64, is_active, sort_order, created_at, updated_at
         FROM qr_assets`,
      )
      .all<BackupQrEntry>();
    const qrAssets = qrRes.results;
    counts.qr_assets = qrAssets.length;

    const encoder = new TextEncoder();
    const dataBytes = encoder.encode(JSON.stringify({ tables }));
    const qrBytes = encoder.encode(JSON.stringify(qrAssets));
    const [dataHash, qrHash] = await Promise.all([
      sha256BytesHex(dataBytes),
      sha256BytesHex(qrBytes),
    ]);

    const manifest: BackupManifest = {
      format: BACKUP_FORMAT_ID,
      formatVersion: BACKUP_FORMAT_VERSION,
      schemaVersion: installRes.installation.schemaVersion,
      runtimeEpoch: installRes.installation.runtimeEpoch,
      snapshotAt,
      counts,
      fileChecksums: {
        "data.json": dataHash,
        "qr_assets.json": qrHash,
      },
    };
    const manifestBytes = encoder.encode(JSON.stringify(manifest, null, 2));
    const manifestSha256 = await sha256BytesHex(manifestBytes);

    const zipBytes = packStoreZip([
      { name: "manifest.json", bytes: manifestBytes },
      { name: "data.json", bytes: dataBytes },
      { name: "qr_assets.json", bytes: qrBytes },
    ]);

    const outputBytes = shouldEncrypt ? await encryptBackupArchive(zipBytes, key) : zipBytes;
    const ext = shouldEncrypt ? "nxbk" : "zip";
    const filename = `nexsub-backup-${snapshotAt.slice(0, 10)}-v${manifest.schemaVersion}.${ext}`;
    const deliveryStatus =
      params.backupKind === "manual_download"
        ? "downloaded"
        : params.backupKind === "pre_restore_checkpoint"
          ? "local_only"
          : "local_only";

    await params.db.batch([
      params.db
        .prepare(
          `INSERT INTO backup_records (
             id, backup_kind, format_version, schema_version, runtime_epoch,
             snapshot_at, manifest_sha256, byte_size, record_counts_json,
             status, delivery_status, error_message, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'succeeded', ?, '', ?)`,
        )
        .bind(
          backupId,
          params.backupKind,
          BACKUP_FORMAT_VERSION,
          manifest.schemaVersion,
          manifest.runtimeEpoch,
          snapshotAt,
          manifestSha256,
          outputBytes.byteLength,
          JSON.stringify(counts),
          deliveryStatus,
          snapshotAt,
        ),
      prepareAuditStatement(params.db, {
        actor: "owner",
        action: "backup.export",
        entityType: "backup_record",
        entityId: backupId,
        summary: `生成全量${shouldEncrypt ? "加密" : "免密"}备份 (${params.backupKind}, ${outputBytes.byteLength} bytes)`,
        requestId: params.requestId,
        createdAt: snapshotAt,
      }),
    ]);

    return {
      ok: true,
      backupId,
      filename,
      encrypted: shouldEncrypt,
      encryptedBytes: outputBytes,
      manifest,
      manifestSha256,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : "备份导出失败";
    await params.db
      .prepare(
        `INSERT INTO backup_records (
           id, backup_kind, format_version, schema_version, runtime_epoch,
           snapshot_at, manifest_sha256, byte_size, record_counts_json,
           status, delivery_status, error_message, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, '', 0, '{}', 'failed', 'failed', ?, ?)`,
      )
      .bind(
        backupId,
        params.backupKind,
        BACKUP_FORMAT_VERSION,
        installRes.installation.schemaVersion,
        installRes.installation.runtimeEpoch,
        snapshotAt,
        msg.slice(0, 250),
        snapshotAt,
      )
      .run();
    return { ok: false, code: "INTERNAL_ERROR", message: msg };
  }
}

export async function sendEncryptedBackupToAdminDm(params: {
  db: D1Database;
  env: WorkerBindings;
  backupKind: "auto_telegram_dm" | "manual_download";
  keyPassphrase?: string;
  transport?: TelegramTransport;
  requestId: string;
}): Promise<
  | { ok: true; backupId: string; messageId: string }
  | { ok: false; code: "UNPROCESSABLE_ENTITY" | "INTERNAL_ERROR"; message: string }
> {
  const [creds, tgCfg] = await Promise.all([
    resolveTelegramCredentials(params.db, params.env),
    readTelegramConfig(params.db, params.env),
  ]);
  const token = creds.botToken;
  if (!token || !tgCfg.adminBound || !tgCfg.adminPrivateChatId) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: "未配置 Bot Token 或未绑定管理员 Telegram 私聊。",
    };
  }

  const exported = await createEncryptedBackupSnapshot({
    db: params.db,
    env: params.env,
    backupKind: params.backupKind === "auto_telegram_dm" ? "auto_telegram_dm" : "manual_download",
    keyPassphrase: params.keyPassphrase,
    requestId: params.requestId,
  });
  if (!exported.ok) {
    return {
      ok: false,
      code: exported.code === "BAD_INPUT" ? "UNPROCESSABLE_ENTITY" : exported.code,
      message: exported.message,
    };
  }

  const client = new TelegramApiClient({
    botToken: token,
    baseUrl: params.env.TELEGRAM_API_BASE_URL,
    transport: params.transport,
  });
  const sendRes = await client.sendDocumentByBytes({
    chatId: tgCfg.adminPrivateChatId,
    bytes: exported.encryptedBytes,
    filename: exported.filename,
    caption: `${exported.encrypted ? "🔐 NexSub 加密全量备份" : "📦 NexSub 全量备份"} (${exported.manifest.snapshotAt.slice(0, 10)}, schema v${exported.manifest.schemaVersion})`,
  });

  const nowIso = new Date().toISOString();
  if (!sendRes.ok) {
    // AC-H09 / D208: failed Telegram delivery MUST NOT mark sent
    const errText = sanitizeBotErrorMessage(sendRes.description, token);
    await params.db.batch([
      params.db
        .prepare(
          `UPDATE backup_records
           SET delivery_status = 'failed', error_message = ?
           WHERE id = ?`,
        )
        .bind(errText, exported.backupId),
      params.db
        .prepare(
          `UPDATE backup_schedule_config SET last_status = ?, updated_at = ? WHERE id = 1`,
        )
        .bind(`failed: ${errText}`.slice(0, 200), nowIso),
    ]);
    return {
      ok: false,
      code: "INTERNAL_ERROR",
      message: `Telegram 发送备份失败（未标记成功）：${errText}`,
    };
  }

  await params.db.batch([
    params.db
      .prepare(`UPDATE backup_records SET delivery_status = 'sent' WHERE id = ?`)
      .bind(exported.backupId),
    params.db
      .prepare(
        `UPDATE backup_schedule_config
         SET last_sent_at = ?, last_status = 'sent', updated_at = ?
         WHERE id = 1`,
      )
      .bind(nowIso, nowIso),
  ]);

  return {
    ok: true,
    backupId: exported.backupId,
    messageId: String(sendRes.result.message_id),
  };
}

async function extractZipBytesForRestore(params: {
  rawBytes: Uint8Array;
  env: WorkerBindings;
  keyPassphrase?: string;
}): Promise<
  | { ok: true; zipBytes: Uint8Array; encrypted: boolean }
  | { ok: false; code: "BAD_INPUT" | "UNPROCESSABLE_ENTITY"; message: string }
> {
  const format = detectBackupContainerFormat(params.rawBytes);
  if (format === "plain_zip") {
    return { ok: true, zipBytes: params.rawBytes, encrypted: false };
  }
  if (format === "unknown") {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: "不支持的备份文件格式，请选择 .zip 或 .nxbk 备份包。",
    };
  }
  const key = params.keyPassphrase?.trim() || params.env.BACKUP_ENCRYPTION_KEY?.trim() || "";
  if (!key) {
    return {
      ok: false,
      code: "BAD_INPUT",
      message: "该备份包已加密，请输入备份密码后再试。",
    };
  }
  try {
    const zipBytes = await decryptBackupArchive(params.rawBytes, key);
    return { ok: true, zipBytes, encrypted: true };
  } catch (err) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: err instanceof Error ? err.message : "备份包解密失败。",
    };
  }
}

export async function previewEncryptedRestore(params: {
  encryptedBytes: Uint8Array;
  env: WorkerBindings;
  keyPassphrase?: string;
}): Promise<
  | { ok: true; preview: RestorePreviewResult }
  | { ok: false; code: "BAD_INPUT" | "UNPROCESSABLE_ENTITY"; message: string }
> {
  const extracted = await extractZipBytesForRestore({
    rawBytes: params.encryptedBytes,
    env: params.env,
    keyPassphrase: params.keyPassphrase,
  });
  if (!extracted.ok) {
    return extracted;
  }

  try {
    const files = unpackStoreZip(extracted.zipBytes);
    const validated = await validateUnpackedBackup({
      files,
      maxSupportedSchemaVersion: CURRENT_SCHEMA_VERSION,
    });
    const manifestSha256 = await sha256BytesHex(files.get("manifest.json") ?? new Uint8Array());

    const billByCur = new Map<
      string,
      { orig: number; final: number; net: number; rem: number }
    >();
    for (const b of validated.data.tables.bills ?? []) {
      if (String(b.status) === "voided") continue;
      const cur = String(b.currency_code);
      const acc = billByCur.get(cur) ?? { orig: 0, final: 0, net: 0, rem: 0 };
      acc.orig += Number(b.original_amount_minor);
      acc.final += Number(b.final_amount_minor);
      acc.net += Number(b.net_settled_minor);
      acc.rem += Number(b.remaining_minor);
      billByCur.set(cur, acc);
    }

    const ledgerByAcct = new Map<string, number>();
    for (const l of validated.data.tables.account_ledger ?? []) {
      const aid = String(l.account_id);
      ledgerByAcct.set(aid, (ledgerByAcct.get(aid) ?? 0) + Number(l.signed_minor));
    }
    const accountBalanceSums = (validated.data.tables.payment_accounts ?? []).map((a) => ({
      accountId: String(a.id),
      name: String(a.name),
      currencyCode: String(a.currency_code),
      ledgerSumMinor: ledgerByAcct.get(String(a.id)) ?? 0,
    }));

    return {
      ok: true,
      preview: {
        formatVersion: validated.manifest.formatVersion,
        schemaVersion: validated.manifest.schemaVersion,
        sourceEpoch: validated.manifest.runtimeEpoch,
        encrypted: extracted.encrypted,
        snapshotAt: validated.manifest.snapshotAt,
        manifestSha256,
        counts: validated.manifest.counts,
        billTotalsByCurrency: Array.from(billByCur.entries()).map(([currencyCode, v]) => ({
          currencyCode,
          originalMinor: v.orig,
          finalMinor: v.final,
          netSettledMinor: v.net,
          remainingMinor: v.rem,
        })),
        accountBalanceSums,
        warnings: validated.warnings,
      },
    };
  } catch (err) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: err instanceof Error ? err.message : "恢复包校验失败。",
    };
  }
}

function buildInsertRowStatement(
  db: D1Database,
  table: string,
  row: Record<string, unknown>,
): D1PreparedStatement {
  const cols = Object.keys(row);
  if (cols.length === 0) {
    throw new Error(`表 ${table} 存在空列记录。`);
  }
  const colList = cols.map((c) => `"${c.replaceAll('"', "")}"`).join(", ");
  const placeholders = cols.map(() => "?").join(", ");
  const values = cols.map((c) => (row[c] === undefined ? null : row[c]));
  return db
    .prepare(`INSERT INTO ${table} (${colList}) VALUES (${placeholders})`)
    .bind(...values);
}

/**
 * Controlled replacement restore (D211–213, D259, AC-H06, AC-H09):
 * 1) Re-authenticates owner password + explicit confirmation
 * 2) Enters maintenance_mode=1, automation_paused=1, restore_state='restoring'
 * 3) Creates pre-restore checkpoint when business rows exist
 * 4) Atomically replaces business tables inside D1 batch while preserving owner_auth/sessions
 * 5) Bumps runtime_epoch (never reusing backup epoch) so old TG buttons fail immediately
 * 6) Remains in maintenance_mode=1 & automation_paused=1 until manual verification
 */
export async function commitEncryptedRestore(params: {
  db: D1Database;
  env: WorkerBindings;
  encryptedBytes: Uint8Array;
  keyPassphrase?: string;
  currentPassword: string;
  confirmed: boolean;
  requestId: string;
  __injectMidRestoreFailure?: boolean;
}): Promise<
  | { ok: true; result: RestoreCommitResult }
  | {
      ok: false;
      code: "BAD_INPUT" | "UNAUTHORIZED" | "UNPROCESSABLE_ENTITY" | "INTERNAL_ERROR";
      message: string;
    }
> {
  if (!params.confirmed) {
    return {
      ok: false,
      code: "BAD_INPUT",
      message: "替换式恢复必须明确传入确认标志 confirmed: true。",
    };
  }

  if (!(await verifyOwnerCurrentPassword(params.db, params.currentPassword))) {
    return { ok: false, code: "UNAUTHORIZED", message: "当前管理员密码校验失败。" };
  }

  const extracted = await extractZipBytesForRestore({
    rawBytes: params.encryptedBytes,
    env: params.env,
    keyPassphrase: params.keyPassphrase,
  });
  if (!extracted.ok) {
    return extracted;
  }

  let validated: Awaited<ReturnType<typeof validateUnpackedBackup>>;
  let manifestSha256: string;
  try {
    const files = unpackStoreZip(extracted.zipBytes);
    validated = await validateUnpackedBackup({
      files,
      maxSupportedSchemaVersion: CURRENT_SCHEMA_VERSION,
    });
    manifestSha256 = await sha256BytesHex(files.get("manifest.json") ?? new Uint8Array());
  } catch (err) {
    return {
      ok: false,
      code: "UNPROCESSABLE_ENTITY",
      message: err instanceof Error ? err.message : "恢复包解密或校验失败。",
    };
  }

  const installRes = await readInstallationState(params.db);
  if (installRes.status !== "connected" || !installRes.installation) {
    return { ok: false, code: "INTERNAL_ERROR", message: "数据库安装状态异常。" };
  }
  const prevEpoch = installRes.installation.runtimeEpoch;
  const nextEpoch = Math.max(prevEpoch, validated.manifest.runtimeEpoch) + 1;
  const restoreJobId = `rst_${crypto.randomUUID().slice(0, 8)}`;
  const nowIso = new Date().toISOString();

  // Pre-restore checkpoint on existing environments (D211, works in both plain and encrypted modes)
  let checkpointBackupId: string | null = null;
  const cp = await createEncryptedBackupSnapshot({
    db: params.db,
    env: params.env,
    backupKind: "pre_restore_checkpoint",
    keyPassphrase: params.keyPassphrase?.trim() || params.env.BACKUP_ENCRYPTION_KEY?.trim() || "",
    requestId: params.requestId,
  });
  if (cp.ok) {
    checkpointBackupId = cp.backupId;
  }

  // Freeze installation writes & enter restoring state first
  await params.db.batch([
    params.db
      .prepare(
        `UPDATE installation
         SET maintenance_mode = 1,
             automation_paused = 1,
             restore_state = 'restoring',
             updated_at = ?
         WHERE id = 1`,
      )
      .bind(nowIso),
    params.db
      .prepare(
        `INSERT INTO restore_jobs (
           id, source_manifest_sha256, source_schema_version, source_snapshot_at,
           pre_restore_checkpoint_id, previous_epoch, new_epoch, status, summary_json,
           error_message, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, NULL, 'applying', ?, '', ?, ?)`,
      )
      .bind(
        restoreJobId,
        manifestSha256,
        validated.manifest.schemaVersion,
        validated.manifest.snapshotAt,
        checkpointBackupId,
        prevEpoch,
        JSON.stringify(validated.manifest.counts),
        nowIso,
        nowIso,
      ),
  ]);

  const guardId = crypto.randomUUID();
  const stmts: D1PreparedStatement[] = [
    // Clear transient runtime queues/tokens (never replaying historical notifications D259)
    params.db.prepare(`DELETE FROM outbox_events`),
    params.db.prepare(`DELETE FROM telegram_callback_tokens`),
    params.db.prepare(`DELETE FROM telegram_bind_codes`),
    params.db.prepare(`DELETE FROM job_leases`),
  ];

  // Delete qr_assets before payment_channels (qr_assets.channel_id REFERENCES payment_channels(id))
  stmts.push(params.db.prepare(`DELETE FROM qr_assets`));

  // Delete business tables in reverse dependency order (child before parent)
  for (let i = BACKUP_BUSINESS_TABLES.length - 1; i >= 0; i -= 1) {
    const tbl = BACKUP_BUSINESS_TABLES[i];
    if (tbl) {
      stmts.push(params.db.prepare(`DELETE FROM ${tbl}`));
    }
  }

  // Re-insert restored tables in parent-before-child order
  for (const tbl of BACKUP_BUSINESS_TABLES) {
    const rows = validated.data.tables[tbl] ?? [];
    for (const row of rows) {
      // Strip any secret/volatile fields if older/custom export included them
      if (tbl === "telegram_config") {
        stmts.push(
          buildInsertRowStatement(params.db, tbl, {
            id: 1,
            bot_id: row.bot_id ?? null,
            bot_username: row.bot_username ?? null,
            admin_tg_user_id: row.admin_tg_user_id ?? null,
            admin_tg_username: row.admin_tg_username ?? null,
            admin_private_chat_id: row.admin_private_chat_id ?? null,
            webhook_url: null,
            webhook_verified_at: null,
            pin_bills_default: row.pin_bills_default ?? 0,
            updated_at: row.updated_at ?? nowIso,
          }),
        );
      } else {
        stmts.push(buildInsertRowStatement(params.db, tbl, row));
      }
    }
  }

  for (const qr of validated.qrAssets) {
    stmts.push(
      params.db
        .prepare(
          `INSERT INTO qr_assets (
             id, channel_id, label, content_type, byte_size, sha256_hex,
             image_base64, telegram_file_id, is_active, sort_order, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`,
        )
        .bind(
          qr.id,
          qr.channel_id ?? null,
          qr.label,
          qr.content_type,
          qr.byte_size,
          qr.sha256_hex,
          qr.image_base64,
          qr.is_active ?? 1,
          qr.sort_order ?? 0,
          qr.created_at,
          qr.updated_at,
        ),
    );
  }

  if (params.__injectMidRestoreFailure) {
    stmts.push(
      params.db
        .prepare(`INSERT INTO _d1_guards (id, must_be_one) VALUES (?, 0)`)
        .bind(guardId),
    );
  }

  // Finalize new runtime_epoch while keeping maintenance_mode = 1 & automation_paused = 1 (D211, AC-H06)
  stmts.push(
    params.db
      .prepare(
        `UPDATE installation
         SET runtime_epoch = ?,
             maintenance_mode = 1,
             automation_paused = 1,
             restore_state = 'normal',
             updated_at = ?
         WHERE id = 1`,
      )
      .bind(nextEpoch, nowIso),
    params.db
      .prepare(
        `UPDATE restore_jobs
         SET new_epoch = ?, status = 'completed', updated_at = ?
         WHERE id = ?`,
      )
      .bind(nextEpoch, nowIso, restoreJobId),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "restore.commit",
      entityType: "restore_job",
      entityId: restoreJobId,
      summary: `替换式恢复完成：代次 ${prevEpoch} -> ${nextEpoch}（保持只读维护态待核实）`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  );

  try {
    await params.db.batch(stmts);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : "恢复写入事务失败";
    await params.db.batch([
      params.db
        .prepare(
          `UPDATE installation
           SET maintenance_mode = 1,
               automation_paused = 1,
               restore_state = 'failed',
               updated_at = ?
           WHERE id = 1`,
        )
        .bind(new Date().toISOString()),
      params.db
        .prepare(
          `UPDATE restore_jobs
           SET status = 'failed', error_message = ?, updated_at = ?
           WHERE id = ?`,
        )
        .bind(errMsg.slice(0, 250), new Date().toISOString(), restoreJobId),
    ]);
    return {
      ok: false,
      code: "INTERNAL_ERROR",
      message: `恢复失败，已锁定维护态并保留原库回滚状态：${errMsg}`,
    };
  }

  return {
    ok: true,
    result: {
      restoreJobId,
      checkpointBackupId,
      previousEpoch: prevEpoch,
      newEpoch: nextEpoch,
      maintenanceMode: true,
      automationPaused: true,
      restoredCounts: validated.manifest.counts,
    },
  };
}

export async function clearBackupAndRestoreLogs(params: {
  db: D1Database;
  requestId: string;
}): Promise<{ deletedBackups: number; deletedRestores: number }> {
  const [bCount, rCount] = await Promise.all([
    params.db
      .prepare(`SELECT COUNT(*) AS cnt FROM backup_records`)
      .first<{ cnt: number }>(),
    params.db
      .prepare(`SELECT COUNT(*) AS cnt FROM restore_jobs WHERE status <> 'applying'`)
      .first<{ cnt: number }>(),
  ]);
  const deletedBackups = bCount?.cnt ?? 0;
  const deletedRestores = rCount?.cnt ?? 0;
  const nowIso = new Date().toISOString();

  await params.db.batch([
    params.db.prepare(`DELETE FROM backup_records`),
    params.db.prepare(`DELETE FROM restore_jobs WHERE status <> 'applying'`),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "backup.logs.clear",
      entityType: "backup_record",
      entityId: "all",
      summary: `清理备份与恢复过程日志（备份 ${deletedBackups} 条、恢复 ${deletedRestores} 条）`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  ]);

  return { deletedBackups, deletedRestores };
}

/**
 * Controlled factory reset to clean initial state (D295):
 * - Re-authenticates owner password + explicit confirmation
 * - Clears all business data, QR assets, Telegram bot secrets/config/bindings, queues, and logs
 * - Preserves owner_auth & active sessions so owner is never locked out
 * - Re-seeds default preferences, telegram_config, notification_rules, message_templates & reference data
 * - Bumps runtime_epoch so all legacy TG callback buttons fail immediately
 */
export async function resetSystemToInitialState(params: {
  db: D1Database;
  currentPassword: string;
  confirmed: boolean;
  requestId: string;
}): Promise<
  | { ok: true; previousEpoch: number; newEpoch: number }
  | { ok: false; code: "BAD_INPUT" | "UNAUTHORIZED" | "INTERNAL_ERROR"; message: string }
> {
  if (!params.confirmed) {
    return {
      ok: false,
      code: "BAD_INPUT",
      message: "恢复初始状态必须明确传入确认标志 confirmed: true。",
    };
  }
  if (!(await verifyOwnerCurrentPassword(params.db, params.currentPassword))) {
    return { ok: false, code: "UNAUTHORIZED", message: "当前管理员密码校验失败。" };
  }

  const installRes = await readInstallationState(params.db);
  if (installRes.status !== "connected" || !installRes.installation) {
    return { ok: false, code: "INTERNAL_ERROR", message: "数据库安装状态异常。" };
  }

  const prevEpoch = installRes.installation.runtimeEpoch;
  const nextEpoch = prevEpoch + 1;
  const nowIso = new Date().toISOString();

  const stmts: D1PreparedStatement[] = [
    // Clear queues, tokens, secrets, logs, and QR assets (qr_assets before payment_channels!)
    params.db.prepare(`DELETE FROM outbox_events`),
    params.db.prepare(`DELETE FROM telegram_callback_tokens`),
    params.db.prepare(`DELETE FROM telegram_bind_codes`),
    params.db.prepare(`DELETE FROM reminder_dispatches`),
    params.db.prepare(`DELETE FROM job_leases`),
    params.db.prepare(`DELETE FROM job_runs`),
    params.db.prepare(`DELETE FROM backup_records`),
    params.db.prepare(`DELETE FROM restore_jobs`),
    params.db.prepare(`DELETE FROM import_batches`),
    params.db
      .prepare(
        `UPDATE telegram_bot_secrets
         SET bot_token_enc = NULL, bot_token_hint = NULL, webhook_secret_enc = NULL, updated_at = ?
         WHERE id = 1`,
      )
      .bind(nowIso),
    params.db.prepare(`DELETE FROM qr_assets`),
  ];

  // Clear all business tables in reverse dependency order (child before parent)
  for (let i = BACKUP_BUSINESS_TABLES.length - 1; i >= 0; i -= 1) {
    const tbl = BACKUP_BUSINESS_TABLES[i];
    if (tbl) {
      stmts.push(params.db.prepare(`DELETE FROM ${tbl}`));
    }
  }

  // Re-initialize default singletons & builtin reference data
  stmts.push(
    params.db
      .prepare(`INSERT INTO preferences (id, updated_at) VALUES (1, ?)`)
      .bind(nowIso),
    params.db
      .prepare(`INSERT INTO telegram_config (id, updated_at) VALUES (1, ?)`)
      .bind(nowIso),
    params.db
      .prepare(`INSERT INTO notification_rules (id, updated_at) VALUES (1, ?)`)
      .bind(nowIso),
    params.db
      .prepare(`INSERT INTO message_templates (id, updated_at) VALUES (1, ?)`)
      .bind(nowIso),
    params.db
      .prepare(
        `UPDATE backup_schedule_config
         SET auto_backup_enabled = 0,
             frequency = 'weekly',
             last_sent_at = NULL,
             last_status = NULL,
             version = version + 1,
             updated_at = ?
         WHERE id = 1`,
      )
      .bind(nowIso),
    ...buildReferenceSeedStatements(params.db),
    params.db
      .prepare(
        `UPDATE installation
         SET runtime_epoch = ?,
             maintenance_mode = 0,
             automation_paused = 0,
             restore_state = 'normal',
             updated_at = ?
         WHERE id = 1`,
      )
      .bind(nextEpoch, nowIso),
    prepareAuditStatement(params.db, {
      actor: "owner",
      action: "system.factory_reset",
      entityType: "installation",
      entityId: "1",
      summary: `恢复系统至初始状态（清空全部业务数据与 Telegram 配置，代次 #${prevEpoch} -> #${nextEpoch}）`,
      requestId: params.requestId,
      createdAt: nowIso,
    }),
  );

  await params.db.batch(stmts);
  return { ok: true, previousEpoch: prevEpoch, newEpoch: nextEpoch };
}
