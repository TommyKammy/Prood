import { readSubmissionKey } from "../submission-key.js";
import type { Hono, MiddlewareHandler } from "hono";
import type {
  ConvertProjectMessageToTaskRequest,
  CreateProjectMessageReplyRequest,
  CreateProjectMessageRequest,
  PinProjectMessageRequest,
  UpdateProjectMessageReplyRequest,
  UpdateProjectMessageRequest,
} from "@prood/contracts";
import type { createWorkUseCases } from "@prood/application";
import {
  createActorResolver,
  errorBody,
  parseOptionalJsonBody,
  sendWorkResult,
  type AppEnv,
  requireNoInputFields,
} from "../middleware.js";

export interface MessageRouteDeps {
  workUseCases: ReturnType<typeof createWorkUseCases> | null;
  requireSessionWithCore: MiddlewareHandler<AppEnv>;
  resolveActorOrRespond: ReturnType<typeof createActorResolver>;
  reactionsRateLimit: MiddlewareHandler<AppEnv>;
}

function parseExpectedVersionFromQueryOrBody(
  rawQuery: string | undefined,
  body: Record<string, unknown>,
): number {
  if (typeof body.expectedVersion === "number") {
    return body.expectedVersion;
  }
  if (rawQuery !== undefined && /^\d+$/.test(rawQuery.trim())) {
    return Number(rawQuery.trim());
  }
  return NaN;
}

export function registerMessageRoutes(
  app: Hono<AppEnv>,
  deps: MessageRouteDeps,
): void {
  const {
    workUseCases,
    requireSessionWithCore,
    resolveActorOrRespond,
    reactionsRateLimit,
  } = deps;

  app.get(
    "/api/v1/projects/:projectId/messages",
    requireSessionWithCore,
    async (c) => {
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const pinnedRaw = c.req.query("pinnedOnly");
      const pinnedOnly = pinnedRaw === "true" || pinnedRaw === "1";
      const q = c.req.query("q");
      if (q !== undefined && q.trim().length > 200) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const limitRaw = c.req.query("limit");
      const limit =
        limitRaw !== undefined && /^\d+$/.test(limitRaw.trim())
          ? Number(limitRaw.trim())
          : undefined;
      const cursor = c.req.query("cursor") ?? null;
      const result = await workUseCases!.listProjectMessages(
        actorResult.actor,
        c.req.param("projectId"),
        {
          ...(pinnedOnly ? { pinnedOnly: true } : {}),
          ...(q !== undefined ? { q } : {}),
          ...(limit !== undefined ? { limit } : {}),
          cursor,
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/messages",
    requireSessionWithCore,
    async (c) => {
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const body = await parseOptionalJsonBody<
        Partial<CreateProjectMessageRequest> & Record<string, unknown>
      >(c, ["title", "body"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const result = await workUseCases!.createProjectMessage(
        actorResult.actor,
        c.req.param("projectId"),
        {
          title: typeof body.title === "string" ? body.title : "",
          body: typeof body.body === "string" ? body.body : "",
        },
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.get(
    "/api/v1/projects/:projectId/messages/:messageId",
    requireSessionWithCore,
    async (c) => {
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.getProjectMessageDetail(
        actorResult.actor,
        c.req.param("projectId"),
        c.req.param("messageId"),
      );
      return sendWorkResult(c, result);
    },
  );

  app.patch(
    "/api/v1/projects/:projectId/messages/:messageId",
    requireSessionWithCore,
    async (c) => {
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const body = await parseOptionalJsonBody<
        Partial<UpdateProjectMessageRequest> & Record<string, unknown>
      >(c, ["expectedVersion", "title", "body"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const result = await workUseCases!.updateProjectMessage(
        actorResult.actor,
        c.req.param("projectId"),
        c.req.param("messageId"),
        body as UpdateProjectMessageRequest,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/messages/:messageId/pin",
    requireSessionWithCore,
    async (c) => {
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const body = await parseOptionalJsonBody<
        Partial<PinProjectMessageRequest> & Record<string, unknown>
      >(c, ["expectedVersion", "pinned"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const result = await workUseCases!.pinProjectMessage(
        actorResult.actor,
        c.req.param("projectId"),
        c.req.param("messageId"),
        body as PinProjectMessageRequest,
      );
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/projects/:projectId/messages/:messageId",
    requireSessionWithCore,
    async (c) => {
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const body = await parseOptionalJsonBody<Record<string, unknown>>(c, ["expectedVersion"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const expectedVersion = parseExpectedVersionFromQueryOrBody(
        c.req.query("expectedVersion"),
        body,
      );
      const result = await workUseCases!.deleteProjectMessage(
        actorResult.actor,
        c.req.param("projectId"),
        c.req.param("messageId"),
        expectedVersion,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/messages/:messageId/convert-to-task",
    requireSessionWithCore,
    async (c) => {
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const body = await parseOptionalJsonBody<
        ConvertProjectMessageToTaskRequest & Record<string, unknown>
      >(c, ["expectedVersion", "replyId", "title", "sectionId", "assigneeId", "dueOn", "idempotencyKey"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      if (!readSubmissionKey(body, c.req.header("idempotency-key"))) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const result = await workUseCases!.convertProjectMessageToTask(
        actorResult.actor,
        c.req.param("projectId"),
        c.req.param("messageId"),
        body,
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/messages/:messageId/replies",
    requireSessionWithCore,
    async (c) => {
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const body = await parseOptionalJsonBody<
        Partial<CreateProjectMessageReplyRequest> & Record<string, unknown>
      >(c, ["body"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const result = await workUseCases!.createProjectMessageReply(
        actorResult.actor,
        c.req.param("projectId"),
        c.req.param("messageId"),
        { body: typeof body.body === "string" ? body.body : "" },
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.patch(
    "/api/v1/projects/:projectId/messages/:messageId/replies/:replyId",
    requireSessionWithCore,
    async (c) => {
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const body = await parseOptionalJsonBody<
        Partial<UpdateProjectMessageReplyRequest> & Record<string, unknown>
      >(c, ["expectedVersion", "body"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const result = await workUseCases!.updateProjectMessageReply(
        actorResult.actor,
        c.req.param("projectId"),
        c.req.param("messageId"),
        c.req.param("replyId"),
        body as UpdateProjectMessageReplyRequest,
      );
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/projects/:projectId/messages/:messageId/replies/:replyId",
    requireSessionWithCore,
    async (c) => {
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const body = await parseOptionalJsonBody<Record<string, unknown>>(c, ["expectedVersion"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const expectedVersion = parseExpectedVersionFromQueryOrBody(
        c.req.query("expectedVersion"),
        body,
      );
      const result = await workUseCases!.deleteProjectMessageReply(
        actorResult.actor,
        c.req.param("projectId"),
        c.req.param("messageId"),
        c.req.param("replyId"),
        expectedVersion,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/messages/:messageId/reactions",
    requireSessionWithCore,
    reactionsRateLimit,
    async (c) => {
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const body = await parseOptionalJsonBody<Record<string, unknown>>(c, ["emoji"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const emoji = String(body.emoji ?? "");
      const result = await workUseCases!.addProjectMessageReaction(
        actorResult.actor,
        c.req.param("projectId"),
        c.req.param("messageId"),
        emoji,
      );
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/projects/:projectId/messages/:messageId/reactions/:emoji",
    requireSessionWithCore,
    requireNoInputFields,
    reactionsRateLimit,
    async (c) => {
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.removeProjectMessageReaction(
        actorResult.actor,
        c.req.param("projectId"),
        c.req.param("messageId"),
        c.req.param("emoji"),
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/messages/:messageId/replies/:replyId/reactions",
    requireSessionWithCore,
    reactionsRateLimit,
    async (c) => {
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const body = await parseOptionalJsonBody<Record<string, unknown>>(c, ["emoji"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const emoji = String(body.emoji ?? "");
      const result = await workUseCases!.addProjectMessageReplyReaction(
        actorResult.actor,
        c.req.param("projectId"),
        c.req.param("messageId"),
        c.req.param("replyId"),
        emoji,
      );
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/projects/:projectId/messages/:messageId/replies/:replyId/reactions/:emoji",
    requireSessionWithCore,
    requireNoInputFields,
    reactionsRateLimit,
    async (c) => {
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.removeProjectMessageReplyReaction(
        actorResult.actor,
        c.req.param("projectId"),
        c.req.param("messageId"),
        c.req.param("replyId"),
        c.req.param("emoji"),
      );
      return sendWorkResult(c, result);
    },
  );
}
