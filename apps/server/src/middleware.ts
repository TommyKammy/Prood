import type { Context, MiddlewareHandler } from "hono";
import {
  createIdentityUseCases,
  isEmailVerificationRequiredError,
  isIdentityConflictError,
  isUserDisabledError,
  type AuthPort,
  type AuthSessionInfo,
  type WorkUseCaseResult,
} from "@prood/application";
import { CONTRACT_VERSION, type ApiErrorResponse } from "@prood/contracts";
import {
  isValidEntityId,
  type AuditActorContext,
  type WorkspaceId,
} from "@prood/domain";

export interface AppVariables {
  session: AuthSessionInfo;
}

export type AppEnv = { Variables: AppVariables };
export type AppContext = Context<AppEnv>;
export type AuthFailureRecorder = (
  path: string,
  reasonCode: string,
  detail?: string,
) => Promise<void>;

export type IdentityUseCases = ReturnType<typeof createIdentityUseCases>;

export function errorBody(
  code: ApiErrorResponse["error"]["code"],
  messageKey: string,
  extra?: { currentVersion?: number; details?: Record<string, unknown> },
): ApiErrorResponse {
  return {
    contractVersion: CONTRACT_VERSION,
    error: {
      code,
      messageKey,
      ...(extra?.currentVersion !== undefined
        ? { currentVersion: extra.currentVersion }
        : {}),
      ...(extra?.details !== undefined ? { details: extra.details } : {}),
    },
  };
}

export function hasJsonContentType(c: Context): boolean {
  const rawContentType = c.req.header("content-type");
  if (rawContentType === undefined) {
    return false;
  }
  const mediaType = rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json";
}

function isAllowedMultipartAttachmentUpload(c: Context): boolean {
  if (c.req.method.toUpperCase() !== "POST" || c.req.path !== "/api/v1/attachments") {
    return false;
  }
  const rawContentType = c.req.header("content-type");
  if (rawContentType === undefined) {
    return false;
  }
  const mediaType = rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mediaType !== "multipart/form-data") {
    return false;
  }
  // Require a custom non-CORS-safelisted header so plain cross-site HTML forms
  // cannot submit multipart uploads even when Sec-Fetch-Site is absent.
  return c.req.header("x-prood-upload")?.trim() === "1";
}

const CSV_IMPORT_PATH_REGEX = /^\/api\/v1\/projects\/[^/]+\/tasks\/import-csv$/;

function isAllowedCsvImportUpload(c: Context): boolean {
  if (
    c.req.method.toUpperCase() !== "POST" ||
    !CSV_IMPORT_PATH_REGEX.test(c.req.path)
  ) {
    return false;
  }
  const rawContentType = c.req.header("content-type");
  if (rawContentType === undefined) {
    return false;
  }
  const mediaType = rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mediaType !== "text/csv") {
    return false;
  }
  return c.req.header("x-prood-upload")?.trim() === "1";
}

export function createMutatingApiGuardMiddleware(
  recordAuthFailure: AuthFailureRecorder,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
      return next();
    }

    const secFetchSite = c.req.header("sec-fetch-site");
    if (secFetchSite !== undefined) {
      const normalized = secFetchSite.trim().toLowerCase();
      if (normalized !== "same-origin" && normalized !== "none") {
        c.header("Cache-Control", "no-store");
        await recordAuthFailure(
          c.req.path,
          "CROSS_SITE_REQUEST",
          `Sec-Fetch-Site=${secFetchSite}`,
        );
        return c.json(errorBody("FORBIDDEN", "error.forbidden"), 403);
      }
    }

    const rawContentType = c.req.header("content-type");
    if (rawContentType !== undefined) {
      if (
        !hasJsonContentType(c) &&
        !isAllowedMultipartAttachmentUpload(c) &&
        !isAllowedCsvImportUpload(c)
      ) {
        c.header("Cache-Control", "no-store");
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
    } else {
      const contentLengthHeader = c.req.header("content-length");
      const hasBodyLength =
        contentLengthHeader !== undefined &&
        !/^0+$/.test(contentLengthHeader.trim());
      const hasTransferEncoding = c.req.header("transfer-encoding") !== undefined;
      if (
        method === "PATCH" ||
        method === "PUT" ||
        hasBodyLength ||
        hasTransferEncoding
      ) {
        c.header("Cache-Control", "no-store");
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
    }

    return next();
  };
}

export function createTrustedOriginMiddleware(
  trustedOrigins: string[] | undefined,
  recordAuthFailure: AuthFailureRecorder,
): MiddlewareHandler<AppEnv> | null {
  if (!trustedOrigins) {
    return null;
  }
  const trustedOriginSet = new Set(
    trustedOrigins
      .map((origin) => {
        try {
          return new URL(origin).origin;
        } catch {
          return origin.replace(/\/+$/, "");
        }
      })
      .filter(Boolean),
  );

  return async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (method === "GET" || method === "HEAD" || method === "OPTIONS") {
      return next();
    }
    const rawOrigin = c.req.header("origin");
    if (rawOrigin !== undefined) {
      let normalizedOrigin: string | null = null;
      try {
        normalizedOrigin = new URL(rawOrigin).origin;
      } catch {
        normalizedOrigin = null;
      }
      if (!normalizedOrigin || !trustedOriginSet.has(normalizedOrigin)) {
        c.header("Cache-Control", "no-store");
        await recordAuthFailure(
          c.req.path,
          "UNTRUSTED_ORIGIN",
          "Untrusted Origin header",
        );
        return c.json(errorBody("FORBIDDEN", "error.forbidden"), 403);
      }
    }
    return next();
  };
}

export function createSessionMiddleware(
  auth: AuthPort,
  recordAuthFailure: AuthFailureRecorder,
  options?: { requireCoreDeps?: boolean; hasCoreDeps?: boolean },
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    c.header("Cache-Control", "no-store");
    const session = await auth.getSession(c.req.raw.headers);
    if (!session) {
      await recordAuthFailure(c.req.path, "UNAUTHORIZED");
      return c.json(errorBody("UNAUTHORIZED", "error.unauthorized"), 401);
    }
    if (options?.requireCoreDeps && !options.hasCoreDeps) {
      return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
    }
    if (["PATCH", "POST", "PUT", "DELETE"].includes(c.req.method)) {
      const route = c.req.routePath;
      const fields: string[] = [];
      if (/^\/api\/v1\/(tasks|approval-requests|approval-delegations|due-change-requests)(\/|$)/.test(route) ||
          /\/(csv-exports|custom-fields|import-csv)(\/|$)/.test(route) ||
          route === "/api/v1/me/profile") fields.push("workspaceId");
      if (c.req.method === "DELETE") {
        if (/\/(tasks|notes|views|messages|replies|portfolios|sections|projects|custom-fields|cycles|attachments|schedules)\/:[^/]+$|\/github-webhook$/.test(route)) {
          fields.push("expectedVersion");
        }
        if (/\/(schedules|portfolios|custom-fields)\/:[^/]+$/.test(route)) {
          const versions = c.req.queries("expectedVersion") ?? [];
          if (versions.length > 1 || versions.some(value => !/^[1-9]\d*$/.test(value))) {
            return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
          }
        }
        if (route.endsWith("/members/:userId")) fields.push("expectedMembershipVersion");
        if (route.endsWith("/custom-fields/:libraryFieldId")) fields.push("unlinkProjects");
        if (route.endsWith("/custom-fields/:fieldId")) fields.push("removalGuard", "undoCreation", "clearViewFilters");
      }
      if (route.endsWith("/investments/:quarter")) fields.push("revision");
      checkInputFields(new URL(c.req.url).searchParams.keys(), fields);
    }
    c.set("session", session);
    return next();
  };
}

export function createActorResolver(
  identityUseCases: IdentityUseCases | null,
  recordAuthFailure: AuthFailureRecorder,
) {
  return async function resolveActorOrRespond(
    c: AppContext,
    session: AuthSessionInfo,
  ): Promise<
    { ok: true; actor: AuditActorContext } | { ok: false; response: Response }
  > {
    if (!identityUseCases) {
      return {
        ok: false,
        response: c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500),
      };
    }
    try {
      const user = await identityUseCases.resolveProodUser(session);
      return {
        ok: true,
        actor: {
          userId: user.id,
          actorType: "user",
          channel: "web",
        },
      };
    } catch (error) {
      if (isUserDisabledError(error)) {
        await recordAuthFailure(c.req.path, "USER_DISABLED");
        return {
          ok: false,
          response: c.json(
            errorBody("UNAUTHORIZED", "error.userDisabled"),
            401,
          ),
        };
      }
      if (isEmailVerificationRequiredError(error)) {
        await recordAuthFailure(c.req.path, "EMAIL_VERIFICATION_REQUIRED");
        return {
          ok: false,
          response: c.json(
            errorBody("FORBIDDEN", "error.emailVerificationRequired"),
            403,
          ),
        };
      }
      if (isIdentityConflictError(error)) {
        await recordAuthFailure(c.req.path, "IDENTITY_CONFLICT");
        return {
          ok: false,
          response: c.json(
            errorBody("FORBIDDEN", "error.identityConflict"),
            403,
          ),
        };
      }
      throw error;
    }
  };
}

export const DEFAULT_JSON_BODY_MAX_BYTES = 256 * 1024;

async function readBoundedTextBody(
  c: Context,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false }> {
  const rawLength = c.req.header("content-length");
  if (rawLength !== undefined) {
    const parsedLength = Number(rawLength.trim());
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      return { ok: false };
    }
  }
  const stream = c.req.raw.body;
  if (!stream) {
    try {
      const text = await c.req.text();
      if (new TextEncoder().encode(text).byteLength > maxBytes) {
        return { ok: false };
      }
      return { ok: true, text };
    } catch {
      return { ok: false };
    }
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return { ok: false };
        }
        chunks.push(value);
      }
    }
  } catch {
    return { ok: false };
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder("utf-8").decode(combined) };
}

export class UnknownInputFields extends Error {
  constructor(readonly fields: string[]) {
    super("Unknown request fields");
  }
}

export function checkInputFields(keys: Iterable<string>, fields: readonly string[]): void {
  const unknown = [...new Set(keys)].filter(key => !fields.includes(key));
  if (unknown.length) throw new UnknownInputFields(unknown);
}

export async function parseJsonBody<T extends Record<string, unknown>>(
  c: Context,
  fields: readonly string[],
  maxBytes: number = DEFAULT_JSON_BODY_MAX_BYTES,
): Promise<T | null> {
  if (!hasJsonContentType(c)) {
    return null;
  }
  const body = await readBoundedTextBody(c, maxBytes);
  if (!body.ok) {
    return null;
  }
  try {
    const parsed = JSON.parse(body.text) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    checkInputFields(Object.keys(parsed), fields);
    return parsed as T;
  } catch (error) {
    if (error instanceof UnknownInputFields) throw error;
    return null;
  }
}

export async function parseOptionalJsonBody<T extends Record<string, unknown>>(
  c: Context,
  fields: readonly string[],
  maxBytes: number = DEFAULT_JSON_BODY_MAX_BYTES,
): Promise<T | null> {
  const body = await readBoundedTextBody(c, maxBytes);
  if (!body.ok) {
    return null;
  }
  if (!body.text.trim()) {
    return {} as T;
  }
  if (!hasJsonContentType(c)) {
    return null;
  }
  try {
    const parsed = JSON.parse(body.text) as unknown;
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    checkInputFields(Object.keys(parsed), fields);
    return parsed as T;
  } catch (error) {
    if (error instanceof UnknownInputFields) throw error;
    return null;
  }
}

// Preserve empty requests and legacy {} payloads, but never ignore supplied fields.
export const requireNoInputFields: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (!(await parseOptionalJsonBody(c, [], 8192))) {
    return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
  }
  return next();
};

export async function readBoundedRawBytes(
  c: Context,
  maxBytes: number,
): Promise<
  | { ok: true; bytes: Uint8Array }
  | { ok: false; response: Response }
> {
  const rawContentLength = c.req.header("content-length");
  if (rawContentLength) {
    const trimmedLength = rawContentLength.trim();
    if (/^\d+$/.test(trimmedLength)) {
      const declaredBytes = Number(trimmedLength);
      if (Number.isSafeInteger(declaredBytes) && declaredBytes > maxBytes) {
        return {
          ok: false,
          response: c.json(
            errorBody("PAYLOAD_TOO_LARGE", "error.payloadTooLarge"),
            413,
          ),
        };
      }
    }
  }

  const stream = c.req.raw.body;
  if (!stream) {
    let buffer: ArrayBuffer;
    try {
      buffer = await c.req.raw.arrayBuffer();
    } catch {
      return {
        ok: false,
        response: c.json(
          errorBody("VALIDATION_ERROR", "error.validation"),
          400,
        ),
      };
    }
    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength > maxBytes) {
      return {
        ok: false,
        response: c.json(
          errorBody("PAYLOAD_TOO_LARGE", "error.payloadTooLarge"),
          413,
        ),
      };
    }
    return { ok: true, bytes };
  }

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        return {
          ok: false,
          response: c.json(
            errorBody("PAYLOAD_TOO_LARGE", "error.payloadTooLarge"),
            413,
          ),
        };
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    return {
      ok: false,
      response: c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400),
    };
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes: combined };
}

export function parseWorkspaceQueryParam(
  c: Context,
): { ok: true; workspaceId?: WorkspaceId } | { ok: false; response: Response } {
  const raw = c.req.query("workspaceId");
  if (raw === undefined || raw === "") {
    return { ok: true };
  }
  if (!isValidEntityId("wks", raw)) {
    return {
      ok: false,
      response: c.json(errorBody("NOT_FOUND", "error.notFound"), 404),
    };
  }
  return { ok: true, workspaceId: raw };
}

export interface RouteRateLimitOptions {
  /** Maximum requests allowed per authenticated principal within windowMs. Set <= 0 to disable. */
  maxRequests?: number;
  /** Fixed window duration in milliseconds (default 60_000). */
  windowMs?: number;
  /** Maximum distinct keys retained in memory before pruning expired/oldest entries. */
  maxEntries?: number;
  /** Optional clock provider (milliseconds since epoch) for deterministic testing. */
  now?: () => number;
}

const DEFAULT_RATE_LIMIT_MAX_REQUESTS = 120;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_RATE_LIMIT_MAX_ENTRIES = 10_000;

export function createRouteRateLimiter(
  scope: string,
  options?: RouteRateLimitOptions | false,
): MiddlewareHandler<AppEnv> {
  if (options === false) {
    return async (_c, next) => next();
  }
  const maxRequests = options?.maxRequests ?? DEFAULT_RATE_LIMIT_MAX_REQUESTS;
  if (!Number.isFinite(maxRequests) || maxRequests <= 0) {
    return async (_c, next) => next();
  }
  const windowMs =
    options?.windowMs !== undefined &&
    Number.isFinite(options.windowMs) &&
    options.windowMs > 0
      ? Math.trunc(options.windowMs)
      : DEFAULT_RATE_LIMIT_WINDOW_MS;
  const maxEntries =
    options?.maxEntries !== undefined &&
    Number.isFinite(options.maxEntries) &&
    options.maxEntries > 0
      ? Math.trunc(options.maxEntries)
      : DEFAULT_RATE_LIMIT_MAX_ENTRIES;
  const getNow = options?.now ?? (() => Date.now());
  const buckets = new Map<string, { count: number; resetAtMs: number }>();

  return async (c, next) => {
    const session = c.get("session");
    const principal = session?.authSubject ?? "anonymous";
    const key = `${scope}:${principal}`;
    const nowMs = getNow();
    const existing = buckets.get(key);
    if (!existing || nowMs >= existing.resetAtMs) {
      if (existing) {
        buckets.delete(key);
      }
      if (buckets.size >= maxEntries) {
        for (const [entryKey, entryVal] of buckets) {
          if (nowMs >= entryVal.resetAtMs) {
            buckets.delete(entryKey);
          }
        }
        if (buckets.size >= maxEntries) {
          const oldestKey = buckets.keys().next().value;
          if (oldestKey !== undefined) {
            buckets.delete(oldestKey);
          }
        }
      }
      buckets.set(key, { count: 1, resetAtMs: nowMs + windowMs });
      return next();
    }
    if (existing.count >= maxRequests) {
      const retryAfterSec = Math.max(
        1,
        Math.ceil((existing.resetAtMs - nowMs) / 1000),
      );
      c.header("Retry-After", String(retryAfterSec));
      c.header("Cache-Control", "no-store");
      return c.json(errorBody("RATE_LIMITED", "error.rateLimited"), 429);
    }
    existing.count += 1;
    return next();
  };
}

export function applyAuditBackpressureHeaders(
  c: Context,
  details?: Record<string, unknown>,
): void {
  const rawRetry = details?.retryAfterSeconds;
  const retryAfter =
    typeof rawRetry === "number" && Number.isFinite(rawRetry) && rawRetry >= 1
      ? Math.trunc(rawRetry)
      : 30;
  c.header("Retry-After", String(retryAfter));
  c.header("Cache-Control", "no-store");
}

export function sendWorkResult<T>(
  c: Context,
  result: WorkUseCaseResult<T>,
  successStatus: 200 | 201 = 200,
): Response {
  if (!result.ok) {
    if (result.status === 503 && result.code === "AUDIT_BACKPRESSURE") {
      applyAuditBackpressureHeaders(c, result.details);
    }
    return c.json(
      errorBody(result.code, result.messageKey, {
        currentVersion: result.currentVersion,
        details: result.details,
      }),
      result.status,
    );
  }
  return c.json(result.data, successStatus);
}
