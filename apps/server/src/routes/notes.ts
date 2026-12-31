import { checkInputFields, UnknownInputFields } from "../middleware.js";
import type { Context, Hono, MiddlewareHandler } from "hono";
import type {
  KnowledgeUseCaseResult,
  KnowledgeUseCases,
} from "@prood/feature-knowledge/server";
import type {
  CreateNoteRequest,
  DeleteNoteRequest,
  RestoreNoteRevisionRequest,
  UpdateNoteRequest,
} from "@prood/contracts";
import { DEFAULT_NOTE_MAX_BYTES, HARD_NOTE_MAX_BYTES, normalizeIdempotencyKey } from "@prood/domain";
import {
  applyAuditBackpressureHeaders,
  errorBody,
  type AppEnv,
  type createActorResolver,
} from "../middleware.js";

const NOTE_JSON_OVERHEAD_BYTES = 64 * 1024;

export interface NoteRouteDeps {
  knowledgeUseCases: KnowledgeUseCases | null;
  noteMaxBytes?: number;
  requireSessionWithCore: MiddlewareHandler<AppEnv>;
  resolveActorOrRespond: ReturnType<typeof createActorResolver>;
}

function respondKnowledgeResult<T>(
  c: Context<AppEnv>,
  result: KnowledgeUseCaseResult<T>,
) {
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
      ...(result.detail ? { detail: result.detail } : {}),
      ...(result.details !== undefined ? { details: result.details } : {}),
    }),
    result.status,
  );
}

async function readBoundedJsonBody<T>(
  c: Context<AppEnv>,
  fields: readonly string[],
  maxBodyBytes: number,
  options: { allowEmpty?: boolean } = {},
): Promise<
  | { ok: true; data: T | null }
  | { ok: false; status: 400 | 413; code: "VALIDATION_ERROR" | "PAYLOAD_TOO_LARGE"; messageKey: string }
> {
  const contentLengthHeader = c.req.header("content-length");
  if (contentLengthHeader !== undefined) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBodyBytes) {
      return {
        ok: false,
        status: 413,
        code: "PAYLOAD_TOO_LARGE",
        messageKey: "error.noteTooLarge",
      };
    }
  }

  const stream = c.req.raw.body;
  if (!stream) {
    if (options.allowEmpty) return { ok: true, data: null };
    return {
      ok: false,
      status: 400,
      code: "VALIDATION_ERROR",
      messageKey: "error.validation",
    };
  }

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBodyBytes) {
        await reader.cancel().catch(() => undefined);
        return {
          ok: false,
          status: 413,
          code: "PAYLOAD_TOO_LARGE",
          messageKey: "error.noteTooLarge",
        };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  if (total === 0) {
    if (options.allowEmpty) return { ok: true, data: null };
    return {
      ok: false,
      status: 400,
      code: "VALIDATION_ERROR",
      messageKey: "error.validation",
    };
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder("utf-8").decode(merged);
  if (!text.trim()) {
    if (options.allowEmpty) return { ok: true, data: null };
    return {
      ok: false,
      status: 400,
      code: "VALIDATION_ERROR",
      messageKey: "error.validation",
    };
  }
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        status: 400,
        code: "VALIDATION_ERROR",
        messageKey: "error.validation",
      };
    }
    checkInputFields(Object.keys(parsed), fields);
    return { ok: true, data: parsed as T };
  } catch (error) {
    if (error instanceof UnknownInputFields) throw error;
    return {
      ok: false,
      status: 400,
      code: "VALIDATION_ERROR",
      messageKey: "error.validation",
    };
  }
}

function parseProjectFilter(raw: string | undefined): string | null | undefined {
  if (raw === undefined || raw === "") return undefined;
  if (raw === "workspace" || raw === "null") return null;
  return raw;
}

export function registerNoteRoutes(
  app: Hono<AppEnv>,
  deps: NoteRouteDeps,
): void {
  const { knowledgeUseCases, requireSessionWithCore, resolveActorOrRespond } =
    deps;
  const maxNoteBytes = Math.min(
    deps.noteMaxBytes ?? DEFAULT_NOTE_MAX_BYTES,
    HARD_NOTE_MAX_BYTES,
  );
  // Valid JSON text embedded inside the outer `{ docJson: "..." }` JSON string
  // expands by at most 2x when quotes and backslashes are escaped. The exact
  // decoded `maxNoteBytes` ceiling is enforced inside `parseAndNormalizeNoteDoc`.
  const maxJsonBodyBytes = maxNoteBytes * 2 + NOTE_JSON_OVERHEAD_BYTES;

  app.get(
    "/api/v1/workspaces/:workspaceId/notes",
    requireSessionWithCore,
    async (c) => {
      const resolved = await resolveActorOrRespond(c, c.get("session"));
      if (!resolved.ok) return resolved.response;

      const projectFilter = parseProjectFilter(c.req.query("projectId"));
      const q = c.req.query("q");
      const limitParam = c.req.query("limit");
      const parsedLimit =
        limitParam !== undefined && limitParam !== ""
          ? Number(limitParam)
          : undefined;
      if (
        parsedLimit !== undefined &&
        (!Number.isInteger(parsedLimit) || parsedLimit < 1)
      ) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      if (q !== undefined && q.trim().length > 0) {
        const result = await knowledgeUseCases!.searchNotes(
          resolved.actor,
          c.req.param("workspaceId"),
          {
            query: q,
            ...(projectFilter !== undefined ? { projectId: projectFilter } : {}),
            ...(parsedLimit !== undefined ? { limit: parsedLimit } : {}),
          },
        );
        return respondKnowledgeResult(c, result);
      }

      const result = await knowledgeUseCases!.listNotes(
        resolved.actor,
        c.req.param("workspaceId"),
        {
          ...(projectFilter !== undefined ? { projectId: projectFilter } : {}),
        },
      );
      return respondKnowledgeResult(c, result);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/notes/search",
    requireSessionWithCore,
    async (c) => {
      const resolved = await resolveActorOrRespond(c, c.get("session"));
      if (!resolved.ok) return resolved.response;

      const projectFilter = parseProjectFilter(c.req.query("projectId"));
      const limitParam = c.req.query("limit");
      const parsedLimit =
        limitParam !== undefined && limitParam !== ""
          ? Number(limitParam)
          : undefined;
      if (
        parsedLimit !== undefined &&
        (!Number.isInteger(parsedLimit) || parsedLimit < 1)
      ) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const result = await knowledgeUseCases!.searchNotes(
        resolved.actor,
        c.req.param("workspaceId"),
        {
          query: c.req.query("q") ?? "",
          ...(projectFilter !== undefined ? { projectId: projectFilter } : {}),
          ...(parsedLimit !== undefined ? { limit: parsedLimit } : {}),
        },
      );
      return respondKnowledgeResult(c, result);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/pages/suggest",
    requireSessionWithCore,
    async (c) => {
      const resolved = await resolveActorOrRespond(c, c.get("session"));
      if (!resolved.ok) return resolved.response;

      const result = await knowledgeUseCases!.suggestPages(
        resolved.actor,
        c.req.param("workspaceId"),
        c.req.query("q") ?? "",
      );
      return respondKnowledgeResult(c, result);
    },
  );

  app.post(
    "/api/v1/workspaces/:workspaceId/notes",
    requireSessionWithCore,
    async (c) => {
      const resolved = await resolveActorOrRespond(c, c.get("session"));
      if (!resolved.ok) return resolved.response;

      const parsed = await readBoundedJsonBody<CreateNoteRequest>(
        c, ["workspaceId", "projectId", "title", "icon", "docJson"],
        maxJsonBodyBytes,
      );
      if (!parsed.ok) {
        return c.json(errorBody(parsed.code, parsed.messageKey), parsed.status);
      }

      const key = normalizeIdempotencyKey(c.req.header("idempotency-key") ?? "");
      if (!key) return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      const result = await knowledgeUseCases!.createNote(
        resolved.actor,
        c.req.param("workspaceId"),
        parsed.data ?? {},
        key,
      );
      return respondKnowledgeResult(c, result);
    },
  );

  app.get("/api/v1/notes/:noteId", requireSessionWithCore, async (c) => {
    const resolved = await resolveActorOrRespond(c, c.get("session"));
    if (!resolved.ok) return resolved.response;

    const result = await knowledgeUseCases!.getNote(
      resolved.actor,
      c.req.param("noteId"),
    );
    return respondKnowledgeResult(c, result);
  });

  app.patch("/api/v1/notes/:noteId", requireSessionWithCore, async (c) => {
    const resolved = await resolveActorOrRespond(c, c.get("session"));
    if (!resolved.ok) return resolved.response;

    const parsed = await readBoundedJsonBody<UpdateNoteRequest>(
      c, ["title", "icon", "docJson", "expectedVersion"],
      maxJsonBodyBytes,
    );
    if (!parsed.ok || !parsed.data) {
      if (!parsed.ok) {
        return c.json(errorBody(parsed.code, parsed.messageKey), parsed.status);
      }
      return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    }

    const result = await knowledgeUseCases!.updateNote(
      resolved.actor,
      c.req.param("noteId"),
      parsed.data,
      c.req.header("idempotency-key") ?? null,
    );
    return respondKnowledgeResult(c, result);
  });

  app.delete("/api/v1/notes/:noteId", requireSessionWithCore, async (c) => {
    const resolved = await resolveActorOrRespond(c, c.get("session"));
    if (!resolved.ok) return resolved.response;

    const parsed = await readBoundedJsonBody<DeleteNoteRequest>(
      c, ["expectedVersion"],
      16 * 1024,
      { allowEmpty: true },
    );
    if (!parsed.ok) {
      return c.json(errorBody(parsed.code, parsed.messageKey), parsed.status);
    }

    const version = c.req.query("expectedVersion");
    if (version !== undefined && (!/^[1-9]\d*$/.test(version) ||
        (parsed.data?.expectedVersion !== undefined && parsed.data.expectedVersion !== Number(version)))) {
      return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    }
    const result = await knowledgeUseCases!.deleteNote(
      resolved.actor,
      c.req.param("noteId"),
      version === undefined ? parsed.data ?? {} : { expectedVersion: Number(version) },
      c.req.header("idempotency-key") ?? null,
    );
    return respondKnowledgeResult(c, result);
  });

  app.get(
    "/api/v1/notes/:noteId/revisions",
    requireSessionWithCore,
    async (c) => {
      const resolved = await resolveActorOrRespond(c, c.get("session"));
      if (!resolved.ok) return resolved.response;

      const result = await knowledgeUseCases!.listRevisions(
        resolved.actor,
        c.req.param("noteId"),
      );
      return respondKnowledgeResult(c, result);
    },
  );

  app.get(
    "/api/v1/notes/:noteId/revisions/:revisionId",
    requireSessionWithCore,
    async (c) => {
      const resolved = await resolveActorOrRespond(c, c.get("session"));
      if (!resolved.ok) return resolved.response;

      const result = await knowledgeUseCases!.getRevision(
        resolved.actor,
        c.req.param("noteId"),
        c.req.param("revisionId"),
      );
      return respondKnowledgeResult(c, result);
    },
  );

  app.post(
    "/api/v1/notes/:noteId/revisions/:revisionId/restore",
    requireSessionWithCore,
    async (c) => {
      const resolved = await resolveActorOrRespond(c, c.get("session"));
      if (!resolved.ok) return resolved.response;

      const parsed = await readBoundedJsonBody<{ expectedVersion: number }>(
        c, ["expectedVersion"],
        16 * 1024,
      );
      if (!parsed.ok || !parsed.data) {
        if (!parsed.ok) {
          return c.json(
            errorBody(parsed.code, parsed.messageKey),
            parsed.status,
          );
        }
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }

      const input: RestoreNoteRevisionRequest = {
        revisionId: c.req.param("revisionId") as RestoreNoteRevisionRequest["revisionId"],
        expectedVersion: parsed.data.expectedVersion,
      };
      const result = await knowledgeUseCases!.restoreRevision(
        resolved.actor,
        c.req.param("noteId"),
        input,
        c.req.header("idempotency-key") ?? null,
      );
      return respondKnowledgeResult(c, result);
    },
  );
}
