export const KDF_ALGORITHM = "pbkdf2-sha256" as const;
export const KDF_ITERATIONS = 100_000;
export const KDF_KEY_BYTES = 32;
export const KDF_SALT_BYTES = 16;

const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 128;

const WEAK_PASSWORDS = new Set([
  "123456789012",
  "password1234",
  "admin1234567",
  "qwertyuiop12",
  "nexsub123456",
]);

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    throw new Error("Invalid hex encoding.");
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) {
    diff |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return diff === 0;
}

export function generateRandomHex(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export async function sha256Bytes(input: string): Promise<Uint8Array> {
  const encoded = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", encoded);
  return new Uint8Array(digest);
}

export async function sha256Hex(input: string): Promise<string> {
  return bytesToHex(await sha256Bytes(input));
}

/**
 * Constant-time string comparison using fixed-length SHA-256 digests
 * so neither content nor length differences leak through timing.
 */
export async function timingSafeEqualStrings(
  a: string,
  b: string,
): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  return constantTimeEqualBytes(hashA, hashB);
}

export interface PasswordValidationResult {
  valid: boolean;
  reason?: string;
}

/**
 * Enforce strong single-owner password baseline (D194, D260).
 */
export function validatePasswordStrength(
  password: string,
): PasswordValidationResult {
  if (typeof password !== "string" || password.trim().length === 0) {
    return { valid: false, reason: "密码不能为空。" };
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return {
      valid: false,
      reason: `密码长度至少需要 ${MIN_PASSWORD_LENGTH} 位。`,
    };
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return {
      valid: false,
      reason: `密码长度不能超过 ${MAX_PASSWORD_LENGTH} 位。`,
    };
  }
  if (WEAK_PASSWORDS.has(password.toLowerCase())) {
    return { valid: false, reason: "密码过于常见，请使用更强的随机密码。" };
  }

  let classes = 0;
  if (/[a-z]/.test(password)) classes += 1;
  if (/[A-Z]/.test(password)) classes += 1;
  if (/[0-9]/.test(password)) classes += 1;
  if (/[^a-zA-Z0-9\s]/.test(password)) classes += 1;

  if (classes < 3 && !(password.length >= 16 && classes >= 2)) {
    return {
      valid: false,
      reason:
        "密码须包含大写字母、小写字母、数字、特殊符号中的至少 3 类（或 16 位以上含至少 2 类）。",
    };
  }

  return { valid: true };
}

export interface PasswordHashRecord {
  algorithm: typeof KDF_ALGORITHM;
  iterations: number;
  saltHex: string;
  hashHex: string;
}

async function derivePbkdf2Bits(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const derived = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: salt as BufferSource,
      iterations,
    },
    keyMaterial,
    KDF_KEY_BYTES * 8,
  );
  return new Uint8Array(derived);
}

export async function hashPassword(
  password: string,
): Promise<PasswordHashRecord> {
  const salt = new Uint8Array(KDF_SALT_BYTES);
  crypto.getRandomValues(salt);
  const derived = await derivePbkdf2Bits(password, salt, KDF_ITERATIONS);
  return {
    algorithm: KDF_ALGORITHM,
    iterations: KDF_ITERATIONS,
    saltHex: bytesToHex(salt),
    hashHex: bytesToHex(derived),
  };
}

export async function verifyPassword(
  password: string,
  stored: {
    algorithm: string;
    iterations: number;
    saltHex: string;
    hashHex: string;
  },
): Promise<boolean> {
  if (stored.algorithm !== KDF_ALGORITHM || stored.iterations < KDF_ITERATIONS) {
    return false;
  }
  try {
    const salt = hexToBytes(stored.saltHex);
    const expected = hexToBytes(stored.hashHex);
    const actual = await derivePbkdf2Bits(password, salt, stored.iterations);
    return constantTimeEqualBytes(actual, expected);
  } catch {
    return false;
  }
}
