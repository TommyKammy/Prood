import type { Hono, MiddlewareHandler } from "hono";
import {
  createAttachmentUseCases,
  type AttachmentUseCaseResult,
} from "@prood/application";
import { buildContentDispositionHeader } from "@prood/domain";
import {
  checkInputFields,
  applyAuditBackpressureHeaders,
  createActorResolver,
  errorBody,
  parseOptionalJsonBody,
  type AppContext,
  type AppEnv,
} from "../middleware.js";

export type AttachmentUseCases = ReturnType<typeof createAttachmentUseCases>;
export type ActorResolver = ReturnType<typeof createActorResolver>;

export interface AttachmentRouteDeps {
  attachmentUseCases: AttachmentUseCases | null;
  requireSessionWithCore: MiddlewareHandler<AppEnv>;
  resolveActorOrRespond: ActorResolver;
}

const ATTACHMENT_DOWNLOAD_CSP =
  "sandbox; default-src 'none'; frame-ancestors 'none'";
// Only used for verified `application/pdf` with `?preview=inline` so Chromium's
// built-in PDF viewer can render inside a same-origin <iframe> without weakening
// the HTML shell CSP or non-PDF attachment downloads.
const ATTACHMENT_INLINE_PDF_CSP =
  "default-src 'none'; frame-ancestors 'self'";
// Multipart boundaries + metadata field overhead allowed above `maxBytes`.
const MULTIPART_OVERHEAD_BYTES = 256 * 1024;

class RequestBodyTooLargeError extends Error {
  constructor() {
    super("Request body exceeded maximum allowed size");
  }
}

async function readBoundedRequestBody(
  request: Request,
  maxBodyBytes: number,
): Promise<Uint8Array> {
  const contentLengthRaw = request.headers.get("content-length");
  if (contentLengthRaw !== null && contentLengthRaw.trim() !== "") {
    const declaredLength = Number(contentLengthRaw);
    if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
      await request.body?.cancel().catch(() => undefined);
      throw new RequestBodyTooLargeError();
    }
  }

  if (!request.body) {
    return new Uint8Array(0);
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (!value || value.byteLength === 0) {
        continue;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBodyBytes) {
        await reader.cancel().catch(() => undefined);
        throw new RequestBodyTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function respondAttachmentResult<T>(
  c: AppContext,
  result: AttachmentUseCaseResult<T>,
): Response {
  if (result.ok) {
    return c.json(result.data, result.status);
  }
  if (result.status === 503 && result.code === "AUDIT_BACKPRESSURE") {
    applyAuditBackpressureHeaders(c, result.details);
  }
  return c.json(
    errorBody(result.code, result.messageKey, {
      ...(result.currentVersion !== undefined
        ? { currentVersion: result.currentVersion }
        : {}),
      ...(result.details !== undefined ? { details: result.details } : {}),
    }),
    result.status,
  );
}

function isBlobLike(value: unknown): value is Blob & { name?: string } {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as Blob).arrayBuffer === "function"
  );
}

/**
 * Registers the same-origin attachment upload, list, download proxy, and
 * soft-delete routes (ADR-0004 §4). Never exposes storage credentials or
 * presigned URLs to the browser.
 */
export function registerAttachmentRoutes(
  api: Hono<AppEnv>,
  deps: AttachmentRouteDeps,
): void {
  const { attachmentUseCases, requireSessionWithCore, resolveActorOrRespond } =
    deps;

  api.post("/api/v1/attachments", requireSessionWithCore, async (c) => {
    if (!attachmentUseCases) {
      return c.json(errorBody("SERVICE_UNAVAILABLE", "error.storageUnavailable"), 503);
    }
    const resolved = await resolveActorOrRespond(c, c.get("session"));
    if (!resolved.ok) {
      return resolved.response;
    }

    const maxMultipartBytes =
      attachmentUseCases.maxBytes + MULTIPART_OVERHEAD_BYTES;
    let boundedBody: Uint8Array;
    try {
      boundedBody = await readBoundedRequestBody(c.req.raw, maxMultipartBytes);
    } catch (error) {
      if (error instanceof RequestBodyTooLargeError) {
        return c.json(
          errorBody("PAYLOAD_TOO_LARGE", "error.attachmentTooLarge"),
          413,
        );
      }
      return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    }

    let formData: FormData;
    try {
      const parseHeaders = new Headers();
      const contentType = c.req.raw.headers.get("content-type");
      if (contentType) {
        parseHeaders.set("content-type", contentType);
      }
      formData = await new Request(c.req.raw.url, {
        method: "POST",
        headers: parseHeaders,
        body: boundedBody.buffer as ArrayBuffer,
      }).formData();
    } catch {
      return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    }

    checkInputFields(formData.keys(), ["workspaceId", "ownerType", "ownerId", "filename", "file"]);
    const workspaceIdRaw = formData.get("workspaceId");
    const ownerTypeRaw = formData.get("ownerType");
    const ownerIdRaw = formData.get("ownerId");
    const fileEntry = formData.get("file");

    if (
      typeof workspaceIdRaw !== "string" ||
      typeof ownerTypeRaw !== "string" ||
      typeof ownerIdRaw !== "string" ||
      !isBlobLike(fileEntry)
    ) {
      return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    }

    const filenameField = formData.get("filename");
    const filename =
      typeof filenameField === "string" && filenameField.trim()
        ? filenameField
        : typeof fileEntry.name === "string" && fileEntry.name.trim()
          ? fileEntry.name
          : "attachment";

    const bytes = new Uint8Array(await fileEntry.arrayBuffer());
    const idempotencyKey = c.req.header("idempotency-key") ?? undefined;

    const result = await attachmentUseCases.uploadAttachment(resolved.actor, {
      workspaceId: workspaceIdRaw,
      ownerType: ownerTypeRaw,
      ownerId: ownerIdRaw,
      filename,
      declaredMime: fileEntry.type || undefined,
      bytes,
      idempotencyKey,
    });
    return respondAttachmentResult(c, result);
  });

  api.get(
    "/api/v1/tasks/:taskId/attachments",
    requireSessionWithCore,
    async (c) => {
      if (!attachmentUseCases) {
        return c.json(errorBody("SERVICE_UNAVAILABLE", "error.storageUnavailable"), 503);
      }
      const resolved = await resolveActorOrRespond(c, c.get("session"));
      if (!resolved.ok) {
        return resolved.response;
      }
      const result = await attachmentUseCases.listOwnerAttachments(
        resolved.actor,
        {
          ownerType: "task",
          ownerId: c.req.param("taskId"),
        },
      );
      return respondAttachmentResult(c, result);
    },
  );

  api.get(
    "/api/v1/notes/:noteId/attachments",
    requireSessionWithCore,
    async (c) => {
      if (!attachmentUseCases) {
        return c.json(errorBody("SERVICE_UNAVAILABLE", "error.storageUnavailable"), 503);
      }
      const resolved = await resolveActorOrRespond(c, c.get("session"));
      if (!resolved.ok) {
        return resolved.response;
      }
      const result = await attachmentUseCases.listOwnerAttachments(
        resolved.actor,
        {
          ownerType: "note",
          ownerId: c.req.param("noteId"),
        },
      );
      return respondAttachmentResult(c, result);
    },
  );

  api.get(
    "/api/v1/projects/:projectId/files",
    requireSessionWithCore,
    async (c) => {
      if (!attachmentUseCases) {
        return c.json(errorBody("SERVICE_UNAVAILABLE", "error.storageUnavailable"), 503);
      }
      const resolved = await resolveActorOrRespond(c, c.get("session"));
      if (!resolved.ok) {
        return resolved.response;
      }
      let limit: number | undefined;
      const limitRaw = c.req.query("limit");
      if (limitRaw !== undefined && limitRaw.trim() !== "") {
        const parsed = Number(limitRaw);
        if (!Number.isSafeInteger(parsed) || parsed < 1) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        limit = parsed;
      }
      const result = await attachmentUseCases.listProjectFiles(resolved.actor, {
        projectId: c.req.param("projectId"),
        ...(c.req.query("type") !== undefined ? { type: c.req.query("type") } : {}),
        ...(c.req.query("status") !== undefined ? { status: c.req.query("status") } : {}),
        ...(c.req.query("q") !== undefined ? { q: c.req.query("q") } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(c.req.query("cursor") !== undefined ? { cursor: c.req.query("cursor") } : {}),
      });
      return respondAttachmentResult(c, result);
    },
  );

  api.get(
    "/api/v1/attachments/:attachmentId",
    requireSessionWithCore,
    async (c) => {
      if (!attachmentUseCases) {
        return c.json(errorBody("SERVICE_UNAVAILABLE", "error.storageUnavailable"), 503);
      }
      const resolved = await resolveActorOrRespond(c, c.get("session"));
      if (!resolved.ok) {
        return resolved.response;
      }

      const result = await attachmentUseCases.downloadAttachment(
        resolved.actor,
        c.req.param("attachmentId"),
      );
      if (!result.ok) {
        return respondAttachmentResult(c, result);
      }

      const { attachment, body, sizeBytes } = result.data;
      const allowInlinePdf =
        c.req.query("preview") === "inline" &&
        attachment.mimeType === "application/pdf";
      const headers = new Headers({
        "Content-Type": attachment.mimeType,
        "Content-Disposition": buildContentDispositionHeader(
          attachment.filename,
          allowInlinePdf ? "inline" : "attachment",
        ),
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": allowInlinePdf
          ? ATTACHMENT_INLINE_PDF_CSP
          : ATTACHMENT_DOWNLOAD_CSP,
        "Cache-Control": "private, no-store",
        "Referrer-Policy": "no-referrer",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Content-Length": String(sizeBytes),
      });

      const responseBody: BodyInit =
        body instanceof Uint8Array
          ? (() => {
              const copy = new Uint8Array(body.byteLength);
              copy.set(body);
              return copy.buffer;
            })()
          : body;

      return new Response(responseBody, {
        status: 200,
        headers,
      });
    },
  );

  api.delete(
    "/api/v1/attachments/:attachmentId",
    requireSessionWithCore,
    async (c) => {
      if (!attachmentUseCases) {
        return c.json(errorBody("SERVICE_UNAVAILABLE", "error.storageUnavailable"), 503);
      }
      const resolved = await resolveActorOrRespond(c, c.get("session"));
      if (!resolved.ok) {
        return resolved.response;
      }

      let expectedVersion: number | undefined;
      const queryVersion = c.req.query("expectedVersion");
      if (queryVersion !== undefined && queryVersion.trim() !== "") {
        const parsed = Number(queryVersion);
        if (!Number.isSafeInteger(parsed) || parsed < 1) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        expectedVersion = parsed;
      }
      if (c.req.header("content-type")) {
        const body = await parseOptionalJsonBody(c, ["expectedVersion"]);
        if (!body) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        if (body.expectedVersion !== undefined) {
          if (
            typeof body.expectedVersion !== "number" ||
            !Number.isSafeInteger(body.expectedVersion) ||
            body.expectedVersion < 1
          ) {
            return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
          }
          if (expectedVersion !== undefined && expectedVersion !== body.expectedVersion) {
            return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
          }
          expectedVersion = body.expectedVersion;
        }
      }

      const idempotencyKey = c.req.header("idempotency-key") ?? undefined;
      const result = await attachmentUseCases.deleteAttachment(resolved.actor, {
        attachmentId: c.req.param("attachmentId"),
        expectedVersion,
        idempotencyKey,
      });
      return respondAttachmentResult(c, result);
    },
  );

  api.post(
    "/api/v1/attachments/:attachmentId/restore",
    requireSessionWithCore,
    async (c) => {
      if (!attachmentUseCases) {
        return c.json(errorBody("SERVICE_UNAVAILABLE", "error.storageUnavailable"), 503);
      }
      const resolved = await resolveActorOrRespond(c, c.get("session"));
      if (!resolved.ok) {
        return resolved.response;
      }

      let expectedVersion: number | undefined;
      if (c.req.header("content-type")) {
        const body = await parseOptionalJsonBody(c, ["expectedVersion"]);
        if (!body) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        if (body.expectedVersion !== undefined) {
          if (
            typeof body.expectedVersion !== "number" ||
            !Number.isSafeInteger(body.expectedVersion) ||
            body.expectedVersion < 1
          ) {
            return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
          }
          expectedVersion = body.expectedVersion;
        }
      }

      const idempotencyKey = c.req.header("idempotency-key") ?? undefined;
      const result = await attachmentUseCases.restoreAttachment(resolved.actor, {
        attachmentId: c.req.param("attachmentId"),
        expectedVersion,
        idempotencyKey,
      });
      return respondAttachmentResult(c, result);
    },
  );
}
