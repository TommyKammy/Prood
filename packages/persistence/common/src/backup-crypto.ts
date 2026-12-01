const BACKUP_MAGIC = new Uint8Array([
  0x50, 0x52, 0x4f, 0x4f, 0x44, 0x42, 0x41, 0x4b, // "PROODBAK"
]);
const FORMAT_VERSION = 1;
const KEY_MODE_RAW = 1;
const KEY_MODE_PASSPHRASE = 2;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = BACKUP_MAGIC.length + 1 + 1 + 4 + SALT_BYTES + IV_BYTES; // 42
const RAW_KEY_BYTES = 32;
const HKDF_INFO = new TextEncoder().encode("prood-backup-aes-256-gcm-v1");

export const DEFAULT_PBKDF2_ITERATIONS = 600_000;
export const MIN_PBKDF2_ITERATIONS = 100_000;
export const MAX_PBKDF2_ITERATIONS = 2_000_000;
export const MIN_BACKUP_PASSPHRASE_LENGTH = 12;

export type BackupKeyMaterial =
  | {
      readonly kind: "raw-key";
      readonly keyBytes: Uint8Array;
    }
  | {
      readonly kind: "passphrase";
      readonly passphrase: string;
      readonly iterations?: number;
    };

export interface BackupEnvelopeHeader {
  readonly version: number;
  readonly mode: "raw-key" | "passphrase";
  readonly iterations: number;
  readonly salt: Uint8Array;
  readonly iv: Uint8Array;
}

function getSubtleCrypto(): SubtleCrypto {
  if (!globalThis.crypto?.subtle) {
    throw new Error("Web Crypto API (crypto.subtle) is unavailable in this runtime");
  }
  return globalThis.crypto.subtle;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function decodeHex32(hex: string): Uint8Array | null {
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    return null;
  }
  const out = new Uint8Array(RAW_KEY_BYTES);
  for (let i = 0; i < RAW_KEY_BYTES; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function decodeBase6432(encoded: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) || encoded.length % 4 !== 0) {
    return null;
  }
  try {
    const binary = globalThis.atob(encoded);
    if (binary.length !== RAW_KEY_BYTES) {
      return null;
    }
    const out = new Uint8Array(RAW_KEY_BYTES);
    for (let i = 0; i < RAW_KEY_BYTES; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Parses a 256-bit backup key from raw binary (32 bytes), hex (`hex:...` or 64 hex chars),
 * or base64 (`base64:...` or 44-char base64 of 32 bytes).
 */
export function parseBackupKeyMaterial(
  raw: Uint8Array | string,
): Extract<BackupKeyMaterial, { kind: "raw-key" }> {
  if (raw instanceof Uint8Array && raw.byteLength === RAW_KEY_BYTES) {
    return { kind: "raw-key", keyBytes: new Uint8Array(raw) };
  }
  const text = (
    typeof raw === "string" ? raw : new TextDecoder().decode(raw)
  ).trim();
  if (text.startsWith("hex:")) {
    const decoded = decodeHex32(text.slice(4).trim());
    if (decoded) {
      return { kind: "raw-key", keyBytes: decoded };
    }
  } else if (text.startsWith("base64:")) {
    const decoded = decodeBase6432(text.slice(7).trim());
    if (decoded) {
      return { kind: "raw-key", keyBytes: decoded };
    }
  } else {
    const hexDecoded = decodeHex32(text);
    if (hexDecoded) {
      return { kind: "raw-key", keyBytes: hexDecoded };
    }
    const base64Decoded = decodeBase6432(text);
    if (base64Decoded) {
      return { kind: "raw-key", keyBytes: base64Decoded };
    }
  }
  throw new Error(
    "Invalid backup key material: expected 32 raw bytes, 64 hex characters, or 32-byte base64 key",
  );
}

/**
 * Validates and constructs passphrase-based key material using PBKDF2-HMAC-SHA256.
 */
export function createPassphraseKeyMaterial(
  passphrase: string,
  iterations = DEFAULT_PBKDF2_ITERATIONS,
): Extract<BackupKeyMaterial, { kind: "passphrase" }> {
  if (passphrase.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
    throw new Error(
      `Backup passphrase must be at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters`,
    );
  }
  if (
    !Number.isInteger(iterations) ||
    iterations < MIN_PBKDF2_ITERATIONS ||
    iterations > MAX_PBKDF2_ITERATIONS
  ) {
    throw new RangeError(
      `PBKDF2 iterations must be an integer between ${MIN_PBKDF2_ITERATIONS} and ${MAX_PBKDF2_ITERATIONS}`,
    );
  }
  return {
    kind: "passphrase",
    passphrase,
    iterations,
  };
}

export function isEncryptedBackupBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength < BACKUP_MAGIC.length) {
    return false;
  }
  for (let i = 0; i < BACKUP_MAGIC.length; i++) {
    if (bytes[i] !== BACKUP_MAGIC[i]) {
      return false;
    }
  }
  return true;
}

export function inspectBackupEnvelopeHeader(
  bytes: Uint8Array,
): BackupEnvelopeHeader {
  if (!isEncryptedBackupBytes(bytes)) {
    throw new Error("Input is not an encrypted Prood backup archive (bad magic)");
  }
  if (bytes.byteLength < HEADER_BYTES + TAG_BYTES) {
    throw new Error("Encrypted Prood backup archive is truncated");
  }
  const version = bytes[8]!;
  if (version !== FORMAT_VERSION) {
    throw new Error(`Unsupported Prood backup archive version: ${version}`);
  }
  const modeByte = bytes[9]!;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const iterations = view.getUint32(10, false);
  const salt = bytes.slice(14, 14 + SALT_BYTES);
  const iv = bytes.slice(14 + SALT_BYTES, HEADER_BYTES);

  if (modeByte === KEY_MODE_RAW) {
    if (iterations !== 0) {
      throw new Error("Corrupted backup header: unexpected iterations for raw-key mode");
    }
    return { version, mode: "raw-key", iterations, salt, iv };
  }
  if (modeByte === KEY_MODE_PASSPHRASE) {
    if (
      iterations < MIN_PBKDF2_ITERATIONS ||
      iterations > MAX_PBKDF2_ITERATIONS
    ) {
      throw new Error(
        `Corrupted backup header: invalid PBKDF2 iterations (${iterations})`,
      );
    }
    return { version, mode: "passphrase", iterations, salt, iv };
  }
  throw new Error(`Unsupported Prood backup key mode: ${modeByte}`);
}

async function deriveAesKey(
  keyMaterial: BackupKeyMaterial,
  salt: Uint8Array,
  iterations: number,
  usage: "encrypt" | "decrypt",
): Promise<CryptoKey> {
  const subtle = getSubtleCrypto();
  if (keyMaterial.kind === "raw-key") {
    if (keyMaterial.keyBytes.byteLength !== RAW_KEY_BYTES) {
      throw new Error("Raw backup key must be exactly 32 bytes");
    }
    const baseKey = await subtle.importKey(
      "raw",
      toArrayBuffer(keyMaterial.keyBytes),
      "HKDF",
      false,
      ["deriveKey"],
    );
    return subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: toArrayBuffer(salt),
        info: toArrayBuffer(HKDF_INFO),
      },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      [usage],
    );
  }

  const baseKey = await subtle.importKey(
    "raw",
    toArrayBuffer(new TextEncoder().encode(keyMaterial.passphrase)),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return subtle.deriveKey(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: toArrayBuffer(salt),
      iterations,
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    [usage],
  );
}

/**
 * Encrypts a backup payload using AES-256-GCM with an authenticated 42-byte header (AAD).
 */
export async function encryptBackupBytes(
  plaintext: Uint8Array,
  keyMaterial: BackupKeyMaterial,
): Promise<Uint8Array> {
  const subtle = getSubtleCrypto();
  const salt = new Uint8Array(SALT_BYTES);
  const iv = new Uint8Array(IV_BYTES);
  globalThis.crypto.getRandomValues(salt);
  globalThis.crypto.getRandomValues(iv);

  let modeByte: number;
  let iterations: number;
  if (keyMaterial.kind === "raw-key") {
    modeByte = KEY_MODE_RAW;
    iterations = 0;
  } else {
    const validated = createPassphraseKeyMaterial(
      keyMaterial.passphrase,
      keyMaterial.iterations ?? DEFAULT_PBKDF2_ITERATIONS,
    );
    modeByte = KEY_MODE_PASSPHRASE;
    iterations = validated.iterations!;
  }

  const header = new Uint8Array(HEADER_BYTES);
  header.set(BACKUP_MAGIC, 0);
  header[8] = FORMAT_VERSION;
  header[9] = modeByte;
  new DataView(header.buffer).setUint32(10, iterations, false);
  header.set(salt, 14);
  header.set(iv, 14 + SALT_BYTES);

  const aesKey = await deriveAesKey(keyMaterial, salt, iterations, "encrypt");
  const encrypted = await subtle.encrypt(
    {
      name: "AES-GCM",
      iv: toArrayBuffer(iv),
      additionalData: toArrayBuffer(header),
      tagLength: TAG_BYTES * 8,
    },
    aesKey,
    toArrayBuffer(plaintext),
  );
  const ciphertext = new Uint8Array(encrypted);
  const output = new Uint8Array(HEADER_BYTES + ciphertext.byteLength);
  output.set(header, 0);
  output.set(ciphertext, HEADER_BYTES);
  return output;
}

/**
 * Decrypts and authenticates an encrypted Prood backup payload.
 * Throws on wrong key/passphrase, mode mismatch, header tampering, or ciphertext tampering.
 */
export async function decryptBackupBytes(
  archive: Uint8Array,
  keyMaterial: BackupKeyMaterial,
): Promise<Uint8Array> {
  const header = inspectBackupEnvelopeHeader(archive);
  if (header.mode !== keyMaterial.kind) {
    throw new Error(
      `Backup archive was encrypted with ${header.mode} mode, but ${keyMaterial.kind} material was provided`,
    );
  }
  const subtle = getSubtleCrypto();
  const aad = archive.slice(0, HEADER_BYTES);
  const ciphertext = archive.slice(HEADER_BYTES);
  const aesKey = await deriveAesKey(
    keyMaterial,
    header.salt,
    header.iterations,
    "decrypt",
  );
  try {
    const decrypted = await subtle.decrypt(
      {
        name: "AES-GCM",
        iv: toArrayBuffer(header.iv),
        additionalData: toArrayBuffer(aad),
        tagLength: TAG_BYTES * 8,
      },
      aesKey,
      toArrayBuffer(ciphertext),
    );
    return new Uint8Array(decrypted);
  } catch {
    throw new Error(
      "Backup decryption failed: wrong key/passphrase or corrupted/tampered archive",
    );
  }
}
