import type { Hono, MiddlewareHandler } from "hono";
import {
  createAttachmentUseCases,
  type AttachmentUseCaseResult,
} from "@prood/application";
import { buildContentDispositionHeader } from "@prood/domain";
import {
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

function respondAttachmentResult<T>(
  c: AppContext,
  result: AttachmentUseCaseResult<T>,
): Response {
  if (result.ok) {
    return c.json(result.data, result.status);
  }
  return c.json(
    errorBody(result.code, result.messageKey, {
      ...(result.currentVersion !== undefined
        ? { currentVersion: result.currentVersion }
        : {}),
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

    let formData: FormData;
    try {
      formData = await c.req.raw.formData();
    } catch {
      return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    }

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
      const headers = new Headers({
        "Content-Type": attachment.mimeType,
        "Content-Disposition": buildContentDispositionHeader(attachment.filename),
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": ATTACHMENT_DOWNLOAD_CSP,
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
      } else if (c.req.header("content-type")) {
        const body = await parseOptionalJsonBody(c);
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
      const result = await attachmentUseCases.deleteAttachment(resolved.actor, {
        attachmentId: c.req.param("attachmentId"),
        expectedVersion,
        idempotencyKey,
      });
      return respondAttachmentResult(c, result);
    },
  );
}
