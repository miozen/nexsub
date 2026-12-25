import { computeBillBalances } from "../bills/accounting";

export const BACKUP_FORMAT_ID = "nexsub-backup-v1";
export const BACKUP_FORMAT_VERSION = 1;
const CONTAINER_MAGIC = new Uint8Array([0x4e, 0x58, 0x42, 0x4b, 0x30, 0x31]); // "NXBK01"
const ZIP_LOCAL_HEADER_MAGIC = new Uint8Array([0x50, 0x4b, 0x03, 0x04]); // "PK\x03\x04"
const BACKUP_PBKDF2_ITERATIONS = 100_000;

export type BackupContainerFormat = "encrypted" | "plain_zip" | "unknown";

export function detectBackupContainerFormat(bytes: Uint8Array): BackupContainerFormat {
  if (bytes.length >= CONTAINER_MAGIC.length) {
    let isEncrypted = true;
    for (let i = 0; i < CONTAINER_MAGIC.length; i += 1) {
      if (bytes[i] !== CONTAINER_MAGIC[i]) {
        isEncrypted = false;
        break;
      }
    }
    if (isEncrypted) return "encrypted";
  }
  if (bytes.length >= ZIP_LOCAL_HEADER_MAGIC.length) {
    let isZip = true;
    for (let i = 0; i < ZIP_LOCAL_HEADER_MAGIC.length; i += 1) {
      if (bytes[i] !== ZIP_LOCAL_HEADER_MAGIC[i]) {
        isZip = false;
        break;
      }
    }
    if (isZip) return "plain_zip";
  }
  return "unknown";
}

export const BACKUP_BUSINESS_TABLES = [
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

export const ALLOWED_BACKUP_TABLES = new Set<string>(BACKUP_BUSINESS_TABLES);

export const FORBIDDEN_BACKUP_TABLES = new Set([
  "owner_auth",
  "sessions",
  "auth_grants",
  "auth_rate_limits",
  "telegram_bot_secrets",
  "nexbot_gateway_config",
  "telegram_bind_codes",
  "telegram_callback_tokens",
  "outbox_events",
  "job_leases",
  "job_runs",
  "backup_records",
  "restore_jobs",
  "installation",
  "_d1_guards",
]);

export interface BackupManifest {
  format: typeof BACKUP_FORMAT_ID;
  formatVersion: number;
  schemaVersion: number;
  runtimeEpoch: number;
  snapshotAt: string;
  counts: Record<string, number>;
  fileChecksums: {
    "data.json": string;
    "qr_assets.json": string;
  };
}

export interface BackupQrEntry {
  id: string;
  channel_id: string | null;
  label: string;
  content_type: string;
  byte_size: number;
  sha256_hex: string;
  image_base64: string;
  is_active: number;
  is_generated?: number;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

export interface BackupDataPayload {
  tables: Record<string, Array<Record<string, unknown>>>;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    const idx = (c ^ (bytes[i] ?? 0)) & 0xff;
    c = (CRC_TABLE[idx] ?? 0) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export async function sha256BytesHex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Minimal standard PKZIP Store (compression=0) archive builder with zero npm dependencies.
 */
export function packStoreZip(
  entries: ReadonlyArray<{ name: string; bytes: Uint8Array }>,
): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const data = entry.bytes;
    const sum = crc32(data);

    // Local file header (30 bytes + name)
    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8
    lv.setUint16(8, 0, true); // Store
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0x5421, true);
    lv.setUint32(14, sum, true);
    lv.setUint32(18, data.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    lfh.set(nameBytes, 30);

    localParts.push(lfh, data);

    // Central directory header (46 bytes + name)
    const cdh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 0, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x5421, true);
    cv.setUint32(16, sum, true);
    cv.setUint32(20, data.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);
    centralParts.push(cdh);

    offset += lfh.length + data.length;
  }

  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalLen = offset + centralSize + eocd.length;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const p of localParts) {
    out.set(p, pos);
    pos += p.length;
  }
  for (const p of centralParts) {
    out.set(p, pos);
    pos += p.length;
  }
  out.set(eocd, pos);
  return out;
}

export function unpackStoreZip(zipBytes: Uint8Array): Map<string, Uint8Array> {
  if (zipBytes.length < 22) {
    throw new Error("备份 ZIP 压缩包损坏或长度不足。");
  }
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const decoder = new TextDecoder("utf-8");
  const files = new Map<string, Uint8Array>();

  let pos = 0;
  while (pos + 4 <= zipBytes.length) {
    const sig = view.getUint32(pos, true);
    if (sig !== 0x04034b50) {
      break;
    }
    if (pos + 30 > zipBytes.length) {
      throw new Error("备份 ZIP 文件头损坏。");
    }
    const method = view.getUint16(pos + 8, true);
    if (method !== 0) {
      throw new Error(`不支持的 ZIP 压缩方式 (${method})，仅支持 Store (0)。`);
    }
    const expectedCrc = view.getUint32(pos + 14, true);
    const compSize = view.getUint32(pos + 18, true);
    const uncompSize = view.getUint32(pos + 22, true);
    const nameLen = view.getUint16(pos + 26, true);
    const extraLen = view.getUint16(pos + 28, true);
    if (compSize !== uncompSize) {
      throw new Error("备份 ZIP 条目尺寸不一致。");
    }

    const nameStart = pos + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > zipBytes.length) {
      throw new Error("备份 ZIP 数据区越界。");
    }

    const name = decoder.decode(zipBytes.subarray(nameStart, nameStart + nameLen));
    const slice = zipBytes.slice(dataStart, dataEnd);
    if (crc32(slice) !== expectedCrc) {
      throw new Error(`备份 ZIP 条目 ${name} CRC 校验失败。`);
    }
    files.set(name, slice);
    pos = dataEnd;
  }

  if (files.size === 0) {
    throw new Error("备份 ZIP 中不包含任何有效文件。");
  }
  return files;
}

async function deriveBackupAesKey(
  passphrase: string,
  salt: Uint8Array,
): Promise<CryptoKey> {
  if (passphrase.trim().length === 0) {
    throw new Error("备份加密密码不能为空。");
  }
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(passphrase),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  const saltCopy = new Uint8Array(salt.byteLength);
  saltCopy.set(salt);
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      salt: saltCopy,
      iterations: BACKUP_PBKDF2_ITERATIONS,
      hash: "SHA-256",
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function encryptBackupArchive(
  zipBytes: Uint8Array,
  passphrase: string,
): Promise<Uint8Array> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveBackupAesKey(passphrase, salt);
  const plainCopy = new Uint8Array(zipBytes.byteLength);
  plainCopy.set(zipBytes);
  const cipherBuf = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    plainCopy,
  );
  const cipherBytes = new Uint8Array(cipherBuf);
  const out = new Uint8Array(
    CONTAINER_MAGIC.length + salt.length + iv.length + cipherBytes.length,
  );
  out.set(CONTAINER_MAGIC, 0);
  out.set(salt, CONTAINER_MAGIC.length);
  out.set(iv, CONTAINER_MAGIC.length + salt.length);
  out.set(cipherBytes, CONTAINER_MAGIC.length + salt.length + iv.length);
  return out;
}

export async function decryptBackupArchive(
  encryptedBytes: Uint8Array,
  passphrase: string,
): Promise<Uint8Array> {
  const headerLen = CONTAINER_MAGIC.length + 16 + 12;
  if (encryptedBytes.length <= headerLen) {
    throw new Error("备份文件格式未知或长度无效。");
  }
  for (let i = 0; i < CONTAINER_MAGIC.length; i += 1) {
    if (encryptedBytes[i] !== CONTAINER_MAGIC[i]) {
      throw new Error("备份文件魔数不匹配，不支持的未知格式。");
    }
  }
  const salt = encryptedBytes.subarray(CONTAINER_MAGIC.length, CONTAINER_MAGIC.length + 16);
  const iv = encryptedBytes.subarray(CONTAINER_MAGIC.length + 16, headerLen);
  const ciphertext = encryptedBytes.subarray(headerLen);
  const key = await deriveBackupAesKey(passphrase, salt);

  try {
    const plainBuf = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv },
      key,
      ciphertext,
    );
    return new Uint8Array(plainBuf);
  } catch {
    throw new Error("解密失败：备份密钥错误或文件内容已被篡改。");
  }
}

export async function validateUnpackedBackup(params: {
  files: Map<string, Uint8Array>;
  maxSupportedSchemaVersion: number;
}): Promise<{
  manifest: BackupManifest;
  data: BackupDataPayload;
  qrAssets: BackupQrEntry[];
  warnings: string[];
}> {
  const decoder = new TextDecoder("utf-8");
  const manifestBytes = params.files.get("manifest.json");
  const dataBytes = params.files.get("data.json");
  const qrBytes = params.files.get("qr_assets.json");

  if (!manifestBytes || !dataBytes || !qrBytes) {
    throw new Error("备份包缺少必要清单或数据文件 (manifest.json / data.json / qr_assets.json)。");
  }

  let manifest: BackupManifest;
  let data: BackupDataPayload;
  let qrAssets: BackupQrEntry[];
  try {
    manifest = JSON.parse(decoder.decode(manifestBytes)) as BackupManifest;
    data = JSON.parse(decoder.decode(dataBytes)) as BackupDataPayload;
    qrAssets = JSON.parse(decoder.decode(qrBytes)) as BackupQrEntry[];
  } catch {
    throw new Error("备份 JSON 解析失败，文件内容已损坏。");
  }

  if (
    manifest.format !== BACKUP_FORMAT_ID ||
    manifest.formatVersion !== BACKUP_FORMAT_VERSION
  ) {
    throw new Error(`不支持的备份格式版本：${String(manifest.format)} v${String(manifest.formatVersion)}。`);
  }

  if (
    !Number.isSafeInteger(manifest.schemaVersion) ||
    manifest.schemaVersion < 1 ||
    manifest.schemaVersion > params.maxSupportedSchemaVersion
  ) {
    throw new Error(
      `不支持未来的或无效的数据库 Schema 版本 v${String(manifest.schemaVersion)}（当前最高支持 v${params.maxSupportedSchemaVersion}）。`,
    );
  }

  const actualDataHash = await sha256BytesHex(dataBytes);
  const actualQrHash = await sha256BytesHex(qrBytes);
  if (
    actualDataHash !== manifest.fileChecksums?.["data.json"] ||
    actualQrHash !== manifest.fileChecksums?.["qr_assets.json"]
  ) {
    throw new Error("备份文件 SHA-256 摘要校验失败。");
  }

  if (!data.tables || typeof data.tables !== "object" || Array.isArray(data.tables)) {
    throw new Error("备份数据缺少 tables 结构。");
  }

  for (const tableName of Object.keys(data.tables)) {
    if (FORBIDDEN_BACKUP_TABLES.has(tableName)) {
      throw new Error(`备份包包含禁止包含的安全/临时表：${tableName}`);
    }
    if (!ALLOWED_BACKUP_TABLES.has(tableName)) {
      throw new Error(`备份包包含未知业务表：${tableName}`);
    }
  }

  for (const requiredTable of BACKUP_BUSINESS_TABLES) {
    if (!Object.prototype.hasOwnProperty.call(data.tables, requiredTable)) {
      throw new Error(`备份包缺少必需业务表：${requiredTable}`);
    }
  }

  if (!Array.isArray(qrAssets)) {
    throw new Error("qr_assets.json 格式无效。");
  }

  // Verify row counts and row/column structures against manifest
  const validColumnPattern = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
  for (const [tableName, rows] of Object.entries(data.tables)) {
    if (!Array.isArray(rows)) {
      throw new Error(`表 ${tableName} 行数据格式无效。`);
    }
    const expectedCount = manifest.counts[tableName];
    if (expectedCount !== undefined && expectedCount !== rows.length) {
      throw new Error(`表 ${tableName} 记录数与清单不一致（期望 ${expectedCount}，实际 ${rows.length}）。`);
    }
    for (let idx = 0; idx < rows.length; idx += 1) {
      const row = rows[idx];
      if (row === null || typeof row !== "object" || Array.isArray(row)) {
        throw new Error(`表 ${tableName} 第 ${idx + 1} 行结构无效。`);
      }
      const cols = Object.keys(row);
      if (cols.length === 0) {
        throw new Error(`表 ${tableName} 存在空列记录。`);
      }
      for (const col of cols) {
        if (!validColumnPattern.test(col)) {
          throw new Error(`表 ${tableName} 存在非法列名：${col}`);
        }
      }
    }
  }

  for (let idx = 0; idx < qrAssets.length; idx += 1) {
    const qr = qrAssets[idx] as unknown;
    if (qr === null || typeof qr !== "object" || Array.isArray(qr)) {
      throw new Error(`qr_assets 第 ${idx + 1} 条记录结构无效。`);
    }
    const rec = qr as Record<string, unknown>;
    for (const reqField of [
      "id",
      "label",
      "content_type",
      "sha256_hex",
      "image_base64",
      "created_at",
      "updated_at",
    ]) {
      if (typeof rec[reqField] !== "string" || rec[reqField].length === 0) {
        throw new Error(`qr_assets 第 ${idx + 1} 条记录缺少有效字段 ${reqField}。`);
      }
    }
    if (!Number.isSafeInteger(rec.byte_size) || (rec.byte_size as number) < 0) {
      throw new Error(`qr_assets 第 ${idx + 1} 条记录 byte_size 无效。`);
    }
  }

  if (Array.isArray(data.tables.settlements)) {
    const totals = new Map<string, bigint>();
    for (const settlement of data.tables.settlements) {
      const amount = Number(settlement.signed_bill_minor);
      if (!Number.isSafeInteger(amount)) throw new Error("结算金额不合法。");
      const id = String(settlement.bill_id);
      totals.set(id, (totals.get(id) ?? 0n) + BigInt(amount));
    }
    for (const bill of data.tables.bills ?? []) {
      const net = Number(bill.net_settled_minor);
      if (!Number.isSafeInteger(net) || BigInt(net) !== (totals.get(String(bill.id)) ?? 0n)) {
        throw new Error(`账单 ${String(bill.id)} 与结算记录合计不一致，请先核查备份数据。`);
      }
    }
  }

  // Validate core business invariants on restored bills and cars (D210)
  const bills = data.tables.bills ?? [];
  for (const b of bills) {
    const orig = Number(b.original_amount_minor);
    const adj = Number(b.adjustment_minor ?? 0);
    const net = Number(b.net_settled_minor);
    const rem = Number(b.remaining_minor);
    if (String(b.status) === "voided") {
      if (net !== 0 || rem !== 0) {
        throw new Error(`已作废账单 ${String(b.id)} 金额不变量校验失败。`);
      }
      continue;
    }
    const check = computeBillBalances(orig, adj, net);
    if (!check.ok || check.value.remainingMinor !== rem) {
      throw new Error(`账单 ${String(b.id)} 金额不变量校验失败。`);
    }
  }

  const cars = data.tables.cars ?? [];
  for (const c of cars) {
    const cap = Number(c.total_capacity);
    const owner = Number(c.reserved_owner_seats);
    const pend = Number(c.reserved_pending_seats);
    const dis = Number(c.disabled_seats);
    if (owner + pend + dis > cap) {
      throw new Error(`合租车 ${String(c.id)} 席位容量约束校验失败。`);
    }
  }

  const warnings: string[] = [];
  if (qrAssets.length !== (manifest.counts.qr_assets ?? qrAssets.length)) {
    throw new Error("二维码资源数量与清单不一致。");
  }
  const hasTelegramConfig = (data.tables.telegram_config ?? []).length > 0;
  if (hasTelegramConfig) {
    warnings.push(
      "恢复后请在 Cloudflare 重新核对 Bot Token / Webhook Secret，旧代次所有群消息按钮将自动作废。",
    );
  }
  warnings.push(
    "恢复完成后系统将保持只读维护模式与暂停自动化，请核对备份点后真实资金与未结清账单再手动退出维护。",
  );

  return { manifest, data, qrAssets, warnings };
}
