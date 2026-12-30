import { checkInputFields, UnknownInputFields } from "../middleware.js";
import type { Hono, MiddlewareHandler } from "hono";
import type { AiUseCases } from "@prood/application";
import type {
  AiAutomationRuleDraftRequest,
  AiNoteDraftRequest,
  AiSearchAssistRequest,
  AiTaskSummaryRequest,
  UpdateWorkspaceAiSettingsRequest,
} from "@prood/contracts";
import { isCloudProvider, isValidEntityId, type WorkspaceId } from "@prood/domain";
import {
  errorBody,
  sendWorkResult,
  type AppContext,
  type AppEnv,
  type createActorResolver,
} from "../middleware.js";

const MAX_AI_JSON_BODY_BYTES = 64 * 1024; // 64 KiB

export interface AiRouteDeps {
  readonly aiUseCases: AiUseCases | null;
  readonly requireSessionWithCore: MiddlewareHandler<AppEnv>;
  readonly resolveActorOrRespond: ReturnType<typeof createActorResolver>;
}

async function readBoundedJsonBody<T extends Record<string, unknown>>(
  c: AppContext,
  fields: readonly string[],
): Promise<
  | { ok: true; body: T }
  | { ok: false; response: Response }
> {
  const rawContentType = c.req.header("content-type");
  const mediaType =
    rawContentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (mediaType !== "application/json") {
    return {
      ok: false,
      response: c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400),
    };
  }

  const stream = c.req.raw.body;
  if (!stream) {
    return {
      ok: false,
      response: c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400),
    };
  }

  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > MAX_AI_JSON_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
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
    return {
      ok: false,
      response: c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400),
    };
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(merged));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        response: c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400),
      };
    }
    checkInputFields(Object.keys(parsed), fields);
    return { ok: true, body: parsed as T };
  } catch (error) {
    if (error instanceof UnknownInputFields) throw error;
    return {
      ok: false,
      response: c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400),
    };
  }
}

function parseLimitQuery(
  c: AppContext,
): { ok: true; limit: number } | { ok: false; response: Response } {
  const rawLimit = c.req.query("limit");
  if (rawLimit === undefined) {
    return { ok: true, limit: 50 };
  }
  const parsed = Number(rawLimit);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
    return {
      ok: false,
      response: c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400),
    };
  }
  return { ok: true, limit: parsed };
}

export function registerAiRoutes(app: Hono<AppEnv>, deps: AiRouteDeps): void {
  const { aiUseCases, requireSessionWithCore, resolveActorOrRespond } = deps;

  function parseWorkspaceId(c: AppContext):
    | { ok: true; workspaceId: WorkspaceId }
    | { ok: false } {
    const workspaceId = c.req.param("workspaceId");
    if (typeof workspaceId !== "string" || !isValidEntityId("wks", workspaceId)) {
      return { ok: false };
    }
    return { ok: true, workspaceId };
  }

  app.get(
    "/api/v1/workspaces/:workspaceId/ai/settings",
    requireSessionWithCore,
    async (c) => {
      if (!aiUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsed = parseWorkspaceId(c);
      if (!parsed.ok) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const result = await aiUseCases.getAiSettings(
        actor.actor,
        parsed.workspaceId,
      );
      return sendWorkResult(c, result);
    },
  );

  app.patch(
    "/api/v1/workspaces/:workspaceId/ai/settings",
    requireSessionWithCore,
    async (c) => {
      if (!aiUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsed = parseWorkspaceId(c);
      if (!parsed.ok) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const bodyResult = await readBoundedJsonBody<
        UpdateWorkspaceAiSettingsRequest & Record<string, unknown>
      >(c, [
        "enabled", "providerKind", "baseUrl", "apiKey", "clearApiKey",
        "selectCloudModel", "refreshProvider", "cloudKeys", "cloudRoutes", "models", "monthlyBudgetMicros", "monthlyTokenLimit", "timeoutMs", "expectedUpdatedAt",
      ]);
      if (!bodyResult.ok) return bodyResult.response;
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const result = await aiUseCases.updateAiSettings(
        actor.actor,
        parsed.workspaceId,
        bodyResult.body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post("/api/v1/workspaces/:workspaceId/ai/connection-test", requireSessionWithCore, async (c) => {
    const parsed = parseWorkspaceId(c);
    if (!parsed.ok || !aiUseCases) return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
    const body = await readBoundedJsonBody<Record<string, unknown>>(c, ["provider", "expectedUpdatedAt"]);
    if (!body.ok) return body.response;
    const { provider, expectedUpdatedAt } = body.body;
    if (!isCloudProvider(provider) || typeof expectedUpdatedAt !== "string")
      return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    const actor = await resolveActorOrRespond(c, c.get("session"));
    if (!actor.ok) return actor.response;
    return sendWorkResult(
      c,
      await aiUseCases.directGeneration(actor.actor, parsed.workspaceId, {
        probe: provider,
        version: expectedUpdatedAt,
      }),
    );
  });

  app.post(
    "/api/v1/workspaces/:workspaceId/ai/task-summary",
    requireSessionWithCore,
    async (c) => {
      if (!aiUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsed = parseWorkspaceId(c);
      if (!parsed.ok) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const bodyResult = await readBoundedJsonBody<
        AiTaskSummaryRequest & Record<string, unknown>
      >(c, ["taskId", "saveAsNewNote", "instructions"]);
      if (!bodyResult.ok) return bodyResult.response;
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const result = await aiUseCases.generateTaskSummary(
        actor.actor,
        parsed.workspaceId,
        bodyResult.body,
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.post(
    "/api/v1/workspaces/:workspaceId/ai/note-draft",
    requireSessionWithCore,
    async (c) => {
      if (!aiUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsed = parseWorkspaceId(c);
      if (!parsed.ok) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const bodyResult = await readBoundedJsonBody<
        AiNoteDraftRequest & Record<string, unknown>
      >(c, ["projectId", "title", "prompt", "sourceTaskIds", "sourceNoteIds", "saveAsNewNote"]);
      if (!bodyResult.ok) return bodyResult.response;
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const result = await aiUseCases.generateNoteDraft(
        actor.actor,
        parsed.workspaceId,
        bodyResult.body,
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.post(
    "/api/v1/workspaces/:workspaceId/ai/search-assist",
    requireSessionWithCore,
    async (c) => {
      if (!aiUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsed = parseWorkspaceId(c);
      if (!parsed.ok) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const bodyResult = await readBoundedJsonBody<
        AiSearchAssistRequest & Record<string, unknown>
      >(c, ["query", "projectId"]);
      if (!bodyResult.ok) return bodyResult.response;
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const result = await aiUseCases.generateSearchAssist(
        actor.actor,
        parsed.workspaceId,
        bodyResult.body,
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.post(
    "/api/v1/workspaces/:workspaceId/ai/automation-rule-draft",
    requireSessionWithCore,
    async (c) => {
      if (!aiUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsed = parseWorkspaceId(c);
      if (!parsed.ok) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const bodyResult = await readBoundedJsonBody<
        AiAutomationRuleDraftRequest & Record<string, unknown>
      >(c, ["projectId", "prompt"]);
      if (!bodyResult.ok) return bodyResult.response;
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const result = await aiUseCases.generateAutomationRuleDraft(
        actor.actor,
        parsed.workspaceId,
        bodyResult.body,
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/ai/proposals",
    requireSessionWithCore,
    async (c) => {
      if (!aiUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsed = parseWorkspaceId(c);
      if (!parsed.ok) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const limitResult = parseLimitQuery(c);
      if (!limitResult.ok) return limitResult.response;
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const result = await aiUseCases.listAiProposals(
        actor.actor,
        parsed.workspaceId,
        { limit: limitResult.limit },
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/ai/executions",
    requireSessionWithCore,
    async (c) => {
      if (!aiUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsed = parseWorkspaceId(c);
      if (!parsed.ok) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const limitResult = parseLimitQuery(c);
      if (!limitResult.ok) return limitResult.response;
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const result = await aiUseCases.listAiExecutions(
        actor.actor,
        parsed.workspaceId,
        { limit: limitResult.limit },
      );
      return sendWorkResult(c, result);
    },
  );
}
