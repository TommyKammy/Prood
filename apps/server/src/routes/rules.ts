import { checkInputFields } from "../middleware.js";
import type { Context, Hono, MiddlewareHandler } from "hono";
import {
  isEmailVerificationRequiredError,
  isIdentityConflictError,
  isUserDisabledError,
  type createRulePublicationUseCases,
  type RulePublishRefusal,
} from "@prood/application";
import {
  CONTRACT_VERSION,
  type ApiErrorCode,
  type PublishedRuleRevisionDetailResponse,
  type PublishedRuleRevisionListResponse,
  type PublishRuleDefinitionRefusedResponse,
  type PublishRuleDefinitionResponse,
} from "@prood/contracts";
import { isValidEntityId, type WorkspaceId } from "@prood/domain";
import {
  errorBody,
  type AppEnv,
  type AuthFailureRecorder,
  type createActorResolver,
  type IdentityUseCases,
} from "../middleware.js";

/**
 * Hard body limit for rule / decision-table publish requests (256 KiB UTF-8).
 * Structural limits (e.g. `maxRows`, condition counts) are validated by
 * `@draflow/rules/manage` `checkPublication` inside the use case.
 */
export const MAX_RULE_PUBLISH_BODY_BYTES = 256 * 1024;

const MAX_PG_INT4 = 2_147_483_647;
const STRICT_POSITIVE_INT_RE = /^[1-9]\d*$/;
const ALLOWED_PUBLISH_BODY_KEYS = new Set(["definition", "tests"]);

export interface RulePublicationRouteDeps {
  rulePublicationUseCases: ReturnType<typeof createRulePublicationUseCases> | null;
  identityUseCases: IdentityUseCases | null;
  recordAuthFailure: AuthFailureRecorder;
  requireSessionWithCore: MiddlewareHandler<AppEnv>;
  resolveActorOrRespond: ReturnType<typeof createActorResolver>;
}

function parseWorkspaceId(c: { req: { param: (name: string) => string } }):
  | { ok: true; workspaceId: WorkspaceId }
  | { ok: false } {
  const workspaceId = c.req.param("workspaceId");
  if (!isValidEntityId("wks", workspaceId)) {
    return { ok: false };
  }
  return { ok: true, workspaceId };
}

function parseStrictRevisionParam(raw: string): number | null {
  if (!STRICT_POSITIVE_INT_RE.test(raw)) {
    return null;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_PG_INT4) {
    return null;
  }
  return value;
}

function hasJsonContentType(c: Context): boolean {
  const rawContentType = c.req.header("content-type");
  if (rawContentType === undefined) {
    return false;
  }
  const mediaType = rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json";
}

async function readBoundedPublishJsonBody(
  c: Context<AppEnv>,
  maxBodyBytes: number,
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | {
      ok: false;
      status: 400 | 413;
      code: "VALIDATION_ERROR" | "PAYLOAD_TOO_LARGE";
      messageKey: string;
    }
> {
  if (!hasJsonContentType(c)) {
    return {
      ok: false,
      status: 400,
      code: "VALIDATION_ERROR",
      messageKey: "error.validation",
    };
  }

  const contentLengthHeader = c.req.header("content-length");
  if (contentLengthHeader !== undefined) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBodyBytes) {
      return {
        ok: false,
        status: 413,
        code: "PAYLOAD_TOO_LARGE",
        messageKey: "error.payloadTooLarge",
      };
    }
  }

  const stream = c.req.raw.body;
  if (!stream) {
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
          messageKey: "error.payloadTooLarge",
        };
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const text = new TextDecoder().decode(merged);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {
      ok: false,
      status: 400,
      code: "VALIDATION_ERROR",
      messageKey: "error.validation",
    };
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      status: 400,
      code: "VALIDATION_ERROR",
      messageKey: "error.validation",
    };
  }

  return { ok: true, data: parsed as Record<string, unknown> };
}

function classifyPublishRefusal(reasons: readonly RulePublishRefusal[]): {
  status: 403 | 409 | 422;
  code: ApiErrorCode;
  messageKey: string;
} {
  if (reasons.includes("forbidden")) {
    return { status: 403, code: "FORBIDDEN", messageKey: "error.forbidden" };
  }
  const primary = reasons[0];
  if (
    primary === "revision_conflict" ||
    primary === "already_published" ||
    primary === "revision_not_newer"
  ) {
    return { status: 409, code: "CONFLICT", messageKey: "error.conflict" };
  }
  return {
    status: 422,
    code: "VALIDATION_ERROR",
    messageKey: "error.validation",
  };
}

function buildRefusedResponse(
  reasons: readonly RulePublishRefusal[],
): {
  status: 403 | 409 | 422;
  body: PublishRuleDefinitionRefusedResponse;
} {
  const mapped = classifyPublishRefusal(reasons);
  const orderedReasons = [...reasons];
  const baseError = errorBody(mapped.code, mapped.messageKey, {
    details: { reasons: orderedReasons },
  });
  return {
    status: mapped.status,
    body: {
      contractVersion: CONTRACT_VERSION,
      status: "refused",
      reasons: orderedReasons,
      error: baseError.error,
    },
  };
}

/**
 * Headless HTTP API for Draflow R2 rule and decision-table publication
 * (`publish`, `list revisions`, `get exact revision`).
 *
 * Intentionally provides NO `latest` resolution endpoint (ADR 0005 / ADR 0007):
 * callers must always reference an exact `(ruleId, revision)`.
 */
export function registerRulePublicationRoutes(
  app: Hono<AppEnv>,
  deps: RulePublicationRouteDeps,
): void {
  const {
    rulePublicationUseCases,
    identityUseCases,
    recordAuthFailure,
    requireSessionWithCore,
    resolveActorOrRespond,
  } = deps;

  app.post(
    "/api/v1/workspaces/:workspaceId/rules/publish",
    requireSessionWithCore,
    async (c) => {
      c.header("Cache-Control", "no-store");
      if (!rulePublicationUseCases || !identityUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsedWs = parseWorkspaceId(c);
      if (!parsedWs.ok) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }

      // Resolve session user without duplicating workspace admin authorization
      // in the route; `publishRuleDefinition` is the single authority for
      // active workspace admin checks and refusal reasons.
      let actorUserId: string;
      try {
        const user = await identityUseCases.resolveProodUser(c.get("session"));
        actorUserId = user.id;
      } catch (error) {
        if (isUserDisabledError(error)) {
          await recordAuthFailure(c.req.path, "USER_DISABLED");
          const refused = buildRefusedResponse(["forbidden"]);
          return c.json(refused.body, refused.status);
        }
        if (isEmailVerificationRequiredError(error)) {
          await recordAuthFailure(c.req.path, "EMAIL_VERIFICATION_REQUIRED");
          return c.json(
            errorBody("FORBIDDEN", "error.emailVerificationRequired"),
            403,
          );
        }
        if (isIdentityConflictError(error)) {
          await recordAuthFailure(c.req.path, "IDENTITY_CONFLICT");
          return c.json(
            errorBody("FORBIDDEN", "error.identityConflict"),
            403,
          );
        }
        throw error;
      }

      const bodyResult = await readBoundedPublishJsonBody(
        c,
        MAX_RULE_PUBLISH_BODY_BYTES,
      );
      if (!bodyResult.ok) {
        return c.json(
          errorBody(bodyResult.code, bodyResult.messageKey),
          bodyResult.status,
        );
      }
      const body = bodyResult.data;
      checkInputFields(Object.keys(body), [...ALLOWED_PUBLISH_BODY_KEYS]);
      if (!("definition" in body)) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }

      const outcome = await rulePublicationUseCases.publishRuleDefinition({
        workspaceId: parsedWs.workspaceId,
        actorUserId,
        definition: body.definition,
        ...(body.tests !== undefined ? { tests: body.tests } : {}),
        actorType: "user",
        channel: "web",
      });

      if (outcome.status === "refused") {
        const refused = buildRefusedResponse(outcome.reasons);
        return c.json(refused.body, refused.status);
      }

      const response: PublishRuleDefinitionResponse = {
        contractVersion: CONTRACT_VERSION,
        status: "published",
        id: outcome.id,
        revision: outcome.revision,
        contentDigest: outcome.contentDigest,
      };
      return c.json(response, 201);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/rules/:ruleId/revisions",
    requireSessionWithCore,
    async (c) => {
      c.header("Cache-Control", "no-store");
      if (!rulePublicationUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsedWs = parseWorkspaceId(c);
      if (!parsedWs.ok) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const ruleId = c.req.param("ruleId");
      if (!ruleId || ruleId.length > 256) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      if (!actor.actor.userId) {
        return c.json(errorBody("UNAUTHORIZED", "error.unauthorized"), 401);
      }

      const result = await rulePublicationUseCases.listRevisionsForMember({
        workspaceId: parsedWs.workspaceId,
        actorUserId: actor.actor.userId,
        id: ruleId,
      });
      if (!result.ok) {
        return c.json(
          errorBody(result.code, result.messageKey),
          result.status,
        );
      }
      const response: PublishedRuleRevisionListResponse = {
        contractVersion: CONTRACT_VERSION,
        workspaceId: parsedWs.workspaceId,
        ruleId,
        revisions: result.data,
      };
      return c.json(response, 200);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/rules/:ruleId/revisions/:revision",
    requireSessionWithCore,
    async (c) => {
      c.header("Cache-Control", "no-store");
      if (!rulePublicationUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsedWs = parseWorkspaceId(c);
      if (!parsedWs.ok) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const ruleId = c.req.param("ruleId");
      const revision = parseStrictRevisionParam(c.req.param("revision"));
      if (!ruleId || ruleId.length > 256 || revision === null) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      if (!actor.actor.userId) {
        return c.json(errorBody("UNAUTHORIZED", "error.unauthorized"), 401);
      }

      const result = await rulePublicationUseCases.getRevisionForMember({
        workspaceId: parsedWs.workspaceId,
        actorUserId: actor.actor.userId,
        id: ruleId,
        revision,
      });
      if (!result.ok) {
        return c.json(
          errorBody(result.code, result.messageKey),
          result.status,
        );
      }
      const response: PublishedRuleRevisionDetailResponse = {
        contractVersion: CONTRACT_VERSION,
        workspaceId: parsedWs.workspaceId,
        id: result.data.id,
        revision: result.data.revision,
        definition: result.data.definition,
        contentDigest: result.data.contentDigest,
        publishedBy: result.data.publishedBy,
        publishedAt: result.data.publishedAt,
        legacyDigest: result.data.legacyDigest,
        ...(result.data.tests !== undefined ? { tests: result.data.tests } : {}),
      };
      return c.json(response, 200);
    },
  );
}
