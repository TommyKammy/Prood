import { resolve } from "node:path";
import type { AttachmentStoragePort } from "@prood/application";
import { createLocalFsAttachmentStorage } from "./local.js";
import { createS3AttachmentStorage, type S3Fetch } from "./s3.js";

export type AttachmentStorageEnv = Record<string, string | undefined>;

export type AttachmentStorageEnvConfig =
  | {
      backend: "local";
      localDir: string;
    }
  | {
      backend: "s3";
      endpoint: string;
      region: string;
      bucket: string;
      accessKeyId: string;
      secretAccessKey: string;
      forcePathStyle: boolean;
      timeoutMs?: number;
    };

export interface AttachmentLimitsEnvConfig {
  maxBytes?: number;
  uploadGraceMs?: number;
  deletedRetentionMs?: number;
}

const MAX_ATTACHMENT_RETENTION_SECONDS = 36_500 * 86_400; // 100 years (36,500 days)

function parsePositiveInt(
  raw: string | undefined,
  label: string,
  maxValue?: number,
): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return undefined;
  }
  const value = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN;
  if (
    !Number.isSafeInteger(value) ||
    value <= 0 ||
    (maxValue !== undefined && value > maxValue)
  ) {
    const bound =
      maxValue !== undefined ? `1..${maxValue}` : "a positive integer";
    throw new RangeError(`${label} must be ${bound}`);
  }
  return value;
}

function parseBoolean(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no") {
    return false;
  }
  throw new RangeError(`Expected boolean value, got "${raw}"`);
}

export function resolveAttachmentStorageEnvConfig(
  env: AttachmentStorageEnv = process.env,
  cwd: string = process.cwd(),
): AttachmentStorageEnvConfig {
  const backendRaw = (env.PROOD_ATTACHMENT_STORAGE_BACKEND ?? "local")
    .trim()
    .toLowerCase();

  if (backendRaw === "" || backendRaw === "local") {
    const dirRaw = env.PROOD_ATTACHMENT_LOCAL_DIR?.trim();
    const localDir = dirRaw ? resolve(cwd, dirRaw) : resolve(cwd, "data/attachments");
    return {
      backend: "local",
      localDir,
    };
  }

  if (backendRaw === "s3") {
    const endpoint = env.PROOD_S3_ENDPOINT?.trim() ?? "";
    const bucket = env.PROOD_S3_BUCKET?.trim() ?? "";
    const region = env.PROOD_S3_REGION?.trim() || "us-east-1";
    const accessKeyId = env.PROOD_S3_ACCESS_KEY_ID?.trim() ?? "";
    const secretAccessKey = env.PROOD_S3_SECRET_ACCESS_KEY?.trim() ?? "";
    const missing: string[] = [];
    if (!endpoint) missing.push("PROOD_S3_ENDPOINT");
    if (!bucket) missing.push("PROOD_S3_BUCKET");
    if (!accessKeyId) missing.push("PROOD_S3_ACCESS_KEY_ID");
    if (!secretAccessKey) missing.push("PROOD_S3_SECRET_ACCESS_KEY");
    if (missing.length > 0) {
      throw new RangeError(
        `Missing required S3 storage configuration: ${missing.join(", ")}`,
      );
    }
    const timeoutMs = parsePositiveInt(
      env.PROOD_S3_TIMEOUT_MS,
      "PROOD_S3_TIMEOUT_MS",
    );
    const forcePathStyle = parseBoolean(env.PROOD_S3_FORCE_PATH_STYLE, true);
    return {
      backend: "s3",
      endpoint,
      region,
      bucket,
      accessKeyId,
      secretAccessKey,
      forcePathStyle,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    };
  }

  throw new RangeError(
    `Unsupported PROOD_ATTACHMENT_STORAGE_BACKEND: ${backendRaw} (expected "local" or "s3")`,
  );
}

export function resolveAttachmentLimitsFromEnv(
  env: AttachmentStorageEnv = process.env,
): AttachmentLimitsEnvConfig {
  const maxBytes = parsePositiveInt(
    env.PROOD_ATTACHMENT_MAX_BYTES,
    "PROOD_ATTACHMENT_MAX_BYTES",
  );
  const graceSeconds = parsePositiveInt(
    env.PROOD_ATTACHMENT_UPLOAD_GRACE_SECONDS,
    "PROOD_ATTACHMENT_UPLOAD_GRACE_SECONDS",
    MAX_ATTACHMENT_RETENTION_SECONDS,
  );
  const retentionSeconds = parsePositiveInt(
    env.PROOD_ATTACHMENT_DELETED_RETENTION_SECONDS,
    "PROOD_ATTACHMENT_DELETED_RETENTION_SECONDS",
    MAX_ATTACHMENT_RETENTION_SECONDS,
  );
  return {
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    ...(graceSeconds !== undefined ? { uploadGraceMs: graceSeconds * 1000 } : {}),
    ...(retentionSeconds !== undefined
      ? { deletedRetentionMs: retentionSeconds * 1000 }
      : {}),
  };
}

export function createAttachmentStorageFromEnv(
  env: AttachmentStorageEnv = process.env,
  options?: { cwd?: string; fetch?: S3Fetch },
): AttachmentStoragePort {
  const config = resolveAttachmentStorageEnvConfig(env, options?.cwd);
  if (config.backend === "local") {
    return createLocalFsAttachmentStorage({ rootDir: config.localDir });
  }
  return createS3AttachmentStorage({
    endpoint: config.endpoint,
    region: config.region,
    bucket: config.bucket,
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    forcePathStyle: config.forcePathStyle,
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
    ...(options?.fetch ? { fetch: options.fetch } : {}),
  });
}
