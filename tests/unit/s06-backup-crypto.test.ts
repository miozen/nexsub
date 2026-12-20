import { describe, expect, it } from "vitest";
import {
  BACKUP_BUSINESS_TABLES,
  BACKUP_FORMAT_ID,
  BACKUP_FORMAT_VERSION,
  decryptBackupArchive,
  detectBackupContainerFormat,
  encryptBackupArchive,
  packStoreZip,
  sha256BytesHex,
  unpackStoreZip,
  validateUnpackedBackup,
} from "../../src/domain/backup/cryptoZip";

const SYNTHETIC_KEY = "SyntheticBackupKey-AtLeast16Chars!";

describe("S06 Backup Container, WebCrypto Encryption & Manifest Validation (AC-H09)", () => {
  it("packs, encrypts, decrypts, and rejects 1-bit tampering, wrong key, or unknown format", async () => {
    const encoder = new TextEncoder();
    const tables: Record<string, unknown[]> = {};
    const counts: Record<string, number> = { qr_assets: 0 };
    for (const tbl of BACKUP_BUSINESS_TABLES) {
      tables[tbl] = [];
      counts[tbl] = 0;
    }
    const dataBytes = encoder.encode(JSON.stringify({ tables }));
    const qrBytes = encoder.encode(JSON.stringify([]));
    const manifest = {
      format: BACKUP_FORMAT_ID,
      formatVersion: BACKUP_FORMAT_VERSION,
      schemaVersion: 9,
      runtimeEpoch: 1,
      snapshotAt: "2026-12-15T00:00:00Z",
      counts,
      fileChecksums: {
        "data.json": await sha256BytesHex(dataBytes),
        "qr_assets.json": await sha256BytesHex(qrBytes),
      },
    };
    const zipBytes = packStoreZip([
      { name: "manifest.json", bytes: encoder.encode(JSON.stringify(manifest)) },
      { name: "data.json", bytes: dataBytes },
      { name: "qr_assets.json", bytes: qrBytes },
    ]);

    const encrypted = await encryptBackupArchive(zipBytes, SYNTHETIC_KEY);
    expect(detectBackupContainerFormat(zipBytes)).toBe("plain_zip");
    expect(detectBackupContainerFormat(encrypted)).toBe("encrypted");
    expect(detectBackupContainerFormat(encoder.encode("UNKNOWN"))).toBe("unknown");

    // Valid roundtrip
    const decryptedZip = await decryptBackupArchive(encrypted, SYNTHETIC_KEY);
    const files = unpackStoreZip(decryptedZip);
    const validated = await validateUnpackedBackup({
      files,
      maxSupportedSchemaVersion: 9,
    });
    expect(validated.manifest.schemaVersion).toBe(9);

    // Wrong key rejected
    await expect(
      decryptBackupArchive(encrypted, "WrongBackupKey-1234567890"),
    ).rejects.toThrow();

    // 1-bit tamper rejected
    const tampered = encrypted.slice();
    tampered[tampered.length - 5] = (tampered[tampered.length - 5] ?? 0) ^ 0xff;
    await expect(decryptBackupArchive(tampered, SYNTHETIC_KEY)).rejects.toThrow();

    // Unknown format rejected
    await expect(
      decryptBackupArchive(encoder.encode("NOT_A_NEXSUB_BACKUP_0123456789012345"), SYNTHETIC_KEY),
    ).rejects.toThrow();
  });

  it("rejects future unknown schemaVersion and forbidden security tables inside backup payload", async () => {
    const encoder = new TextEncoder();
    const badData = encoder.encode(
      JSON.stringify({
        tables: {
          owner_auth: [{ id: 1, password_hash: "leak" }],
        },
      }),
    );
    const qrBytes = encoder.encode(JSON.stringify([]));
    const manifestFuture = {
      format: BACKUP_FORMAT_ID,
      formatVersion: BACKUP_FORMAT_VERSION,
      schemaVersion: 99,
      runtimeEpoch: 1,
      snapshotAt: "2026-12-15T00:00:00Z",
      counts: { owner_auth: 1, qr_assets: 0 },
      fileChecksums: {
        "data.json": await sha256BytesHex(badData),
        "qr_assets.json": await sha256BytesHex(qrBytes),
      },
    };
    const zipFuture = packStoreZip([
      { name: "manifest.json", bytes: encoder.encode(JSON.stringify(manifestFuture)) },
      { name: "data.json", bytes: badData },
      { name: "qr_assets.json", bytes: qrBytes },
    ]);
    await expect(
      validateUnpackedBackup({
        files: unpackStoreZip(zipFuture),
        maxSupportedSchemaVersion: 9,
      }),
    ).rejects.toThrow("99");

    const manifestForbidden = {
      ...manifestFuture,
      schemaVersion: 9,
    };
    const zipForbidden = packStoreZip([
      { name: "manifest.json", bytes: encoder.encode(JSON.stringify(manifestForbidden)) },
      { name: "data.json", bytes: badData },
      { name: "qr_assets.json", bytes: qrBytes },
    ]);
    await expect(
      validateUnpackedBackup({
        files: unpackStoreZip(zipForbidden),
        maxSupportedSchemaVersion: 9,
      }),
    ).rejects.toThrow("owner_auth");
  });
});
