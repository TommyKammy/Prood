import type { Hono, MiddlewareHandler } from "hono";
import type {
  createWorkUseCases,
  WorkflowApprovalUseCases,
} from "@prood/application";
import type {
  AddTaskFollowerRequest,
  AnswerApprovalRequestBody,
  CreateApprovalDelegationBody,
  CreateDueChangeRequestBody,
  CreateTaskCommentRequest,
  DecideTaskApprovalRequest,
  ReassignApprovalRequestBody,
  RequestTaskApprovalRequest,
  SetMyTaskFollowRequest,
  SetPersonalTaskPriorityRequest,
  SubmitTaskTimelineCommentRequest,
  TaskBookmarkChange,
  ToggleReactionRequest,
  UpdateTaskCommentRequest,
  WithdrawDueChangeRequestBody,
} from "@prood/contracts";
import {
  isValidEntityId,
  isValidInboxCategoryFilter,
  type AuditActorContext,
  type InboxCategoryFilter,
  type TrashItemType,
  type WorkspaceId,
} from "@prood/domain";
import {
  errorBody,
  parseJsonBody,
  parseOptionalJsonBody,
  parseWorkspaceQueryParam,
  sendWorkResult,
  type AppContext,
  type AppEnv,
  type createActorResolver,
} from "../middleware.js";

export interface CollaborationRouteDeps {
  timelineHistory: { newer: boolean; summary: boolean; navigation?: boolean; bookmark?: boolean } | undefined;
  workUseCases: ReturnType<typeof createWorkUseCases> | null;
  workflowApprovalUseCases: WorkflowApprovalUseCases | null;
  requireSessionWithCore: MiddlewareHandler<AppEnv>;
  resolveActorOrRespond: ReturnType<typeof createActorResolver>;
  reactionsRateLimit?: MiddlewareHandler<AppEnv>;
}

export function registerCollaborationRoutes(
  app: Hono<AppEnv>,
  deps: CollaborationRouteDeps,
): void {
  const {
    workUseCases,
    workflowApprovalUseCases,
    requireSessionWithCore,
    resolveActorOrRespond,
  } = deps;
  const reactionsRateLimit: MiddlewareHandler<AppEnv> =
    deps.reactionsRateLimit ?? (async (_c, next) => next());

  async function resolveWorkspaceActor(
    c: AppContext,
  ): Promise<
    | { ok: true; workspaceId: WorkspaceId; actor: AuditActorContext }
    | { ok: false; response: Response }
  > {
    const workspaceId = c.req.param("workspaceId") ?? "";
    if (!isValidEntityId("wks", workspaceId)) {
      return {
        ok: false,
        response: c.json(errorBody("NOT_FOUND", "error.notFound"), 404),
      };
    }
    const actorResult = await resolveActorOrRespond(c, c.get("session"));
    if (!actorResult.ok) {
      return { ok: false, response: actorResult.response };
    }
    return { ok: true, workspaceId, actor: actorResult.actor };
  }

  // Task comments -----------------------------------------------------------

  app.get(
    "/api/v1/tasks/:taskRef/comments",
    requireSessionWithCore,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.listTaskComments(
        actorResult.actor,
        c.req.param("taskRef"),
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/tasks/:taskRef/comments",
    requireSessionWithCore,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const body = await parseJsonBody<
        CreateTaskCommentRequest & Record<string, unknown>
      >(c, ["body", "idempotencyKey"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const headerIdempotencyKey = c.req.header("idempotency-key");
      if (headerIdempotencyKey !== undefined) {
        if (
          body.idempotencyKey !== undefined &&
          (typeof body.idempotencyKey !== "string" ||
            body.idempotencyKey.trim() !== headerIdempotencyKey.trim())
        ) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        body.idempotencyKey = headerIdempotencyKey;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.createTaskComment(
        actorResult.actor,
        c.req.param("taskRef"),
        body,
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
        },
      );
      const status = result.ok && result.data.idempotentReplay ? 200 : 201;
      return sendWorkResult(c, result, status);
    },
  );

  app.patch(
    "/api/v1/tasks/:taskRef/comments/:commentId",
    requireSessionWithCore,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const body = await parseJsonBody<
        UpdateTaskCommentRequest & Record<string, unknown>
      >(c, ["body", "expectedVersion"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.updateTaskComment(
        actorResult.actor,
        c.req.param("taskRef"),
        c.req.param("commentId"),
        body,
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/tasks/:taskRef/comments/:commentId",
    requireSessionWithCore,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const body = await parseOptionalJsonBody<{ expectedVersion?: number }>(c, ["expectedVersion"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.deleteTaskComment(
        actorResult.actor,
        c.req.param("taskRef"),
        c.req.param("commentId"),
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
          ...(body.expectedVersion !== undefined
            ? { expectedVersion: body.expectedVersion }
            : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  // Task followers ----------------------------------------------------------

  app.get(
    "/api/v1/tasks/:taskRef/followers",
    requireSessionWithCore,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.listTaskFollowers(
        actorResult.actor,
        c.req.param("taskRef"),
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.put(
    "/api/v1/tasks/:taskRef/followers/me",
    requireSessionWithCore,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const body = await parseJsonBody<
        SetMyTaskFollowRequest & Record<string, unknown>
      >(c, ["following"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.setMyTaskFollow(
        actorResult.actor,
        c.req.param("taskRef"),
        body,
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/tasks/:taskRef/followers",
    requireSessionWithCore,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const body = await parseJsonBody<
        AddTaskFollowerRequest & Record<string, unknown>
      >(c, ["userId"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.addTaskFollower(
        actorResult.actor,
        c.req.param("taskRef"),
        body,
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/tasks/:taskRef/followers/:userId",
    requireSessionWithCore,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.removeTaskFollower(
        actorResult.actor,
        c.req.param("taskRef"),
        c.req.param("userId"),
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  // Task & comment reactions ------------------------------------------------

  app.get(
    "/api/v1/tasks/:taskRef/reactions",
    requireSessionWithCore,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.listTaskReactions(
        actorResult.actor,
        c.req.param("taskRef"),
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/tasks/:taskRef/reactions",
    requireSessionWithCore,
    reactionsRateLimit,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const body = await parseJsonBody<
        ToggleReactionRequest & Record<string, unknown>
      >(c, ["emoji"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.addTaskReaction(
        actorResult.actor,
        c.req.param("taskRef"),
        body,
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/tasks/:taskRef/reactions/:emoji",
    requireSessionWithCore,
    reactionsRateLimit,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.removeTaskReaction(
        actorResult.actor,
        c.req.param("taskRef"),
        c.req.param("emoji"),
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/tasks/:taskRef/comments/:commentId/reactions",
    requireSessionWithCore,
    reactionsRateLimit,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const body = await parseJsonBody<
        ToggleReactionRequest & Record<string, unknown>
      >(c, ["emoji"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.addCommentReaction(
        actorResult.actor,
        c.req.param("taskRef"),
        c.req.param("commentId"),
        body,
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/tasks/:taskRef/comments/:commentId/reactions/:emoji",
    requireSessionWithCore,
    reactionsRateLimit,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.removeCommentReaction(
        actorResult.actor,
        c.req.param("taskRef"),
        c.req.param("commentId"),
        c.req.param("emoji"),
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  // Normal task approvals ---------------------------------------------------

  app.get(
    "/api/v1/tasks/:taskRef/approvals",
    requireSessionWithCore,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.listTaskApprovals(
        actorResult.actor,
        c.req.param("taskRef"),
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/tasks/:taskRef/approvals",
    requireSessionWithCore,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const body = await parseOptionalJsonBody<
        RequestTaskApprovalRequest & Record<string, unknown>
      >(c, ["approverUserId", "note", "idempotencyKey"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const headerIdempotencyKey = c.req.header("idempotency-key");
      if (headerIdempotencyKey !== undefined) {
        if (
          body.idempotencyKey !== undefined &&
          (typeof body.idempotencyKey !== "string" ||
            body.idempotencyKey.trim() !== headerIdempotencyKey.trim())
        ) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        body.idempotencyKey = headerIdempotencyKey;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.requestTaskApproval(
        actorResult.actor,
        c.req.param("taskRef"),
        body,
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
        },
      );
      const status = result.ok && result.data.idempotentReplay ? 200 : 201;
      return sendWorkResult(c, result, status);
    },
  );

  app.post(
    "/api/v1/tasks/:taskRef/approvals/:approvalId/decide",
    requireSessionWithCore,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const body = await parseJsonBody<
        DecideTaskApprovalRequest & Record<string, unknown>
      >(c, ["decision", "note", "expectedVersion"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.decideTaskApproval(
        actorResult.actor,
        c.req.param("taskRef"),
        c.req.param("approvalId"),
        body,
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/tasks/:taskRef/approvals/:approvalId/cancel",
    requireSessionWithCore,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const body = await parseOptionalJsonBody<{ expectedVersion?: number }>(c, ["expectedVersion"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.cancelTaskApproval(
        actorResult.actor,
        c.req.param("taskRef"),
        c.req.param("approvalId"),
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
          ...(body.expectedVersion !== undefined
            ? { expectedVersion: body.expectedVersion }
            : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/tasks/:taskRef/activity",
    requireSessionWithCore,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.listTaskActivity(
        actorResult.actor,
        c.req.param("taskRef"),
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  // Unified Task Timeline (Stage 3.5 / TimelineKit v1) ----------------------

  const bookmarkEnabled = deps.timelineHistory?.bookmark === true;
  const newerEnabled = deps.timelineHistory?.newer === true;
  const summaryEnabled = newerEnabled && deps.timelineHistory?.summary === true;
  const timeline = (newer: boolean) => async (c: AppContext) => {
    c.header("Cache-Control", "private, no-store");
    if (newer && !newerEnabled) return c.json({ code: "UNSUPPORTED" }, 501);
    const parsedWs = parseWorkspaceQueryParam(c);
    if (!parsedWs.ok) {
      return parsedWs.response;
    }
    const rawLimit = c.req.query("limit");
    let limit: number | undefined;
    if (rawLimit !== undefined && rawLimit !== "") {
      if (!/^\d+$/.test(rawLimit)) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      limit = Number(rawLimit);
    }
    const cursor = c.req.query("cursor");
    const anchorId = c.req.query("anchorId");
    if (newer && (!parsedWs.workspaceId || !anchorId || cursor !== undefined || !limit ||
        Object.entries(c.req.queries()).some(([key, values]) =>
          key !== "eventType" && (!["workspaceId", "anchorId", "limit"].includes(key) || values.length !== 1)))) {
      return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    }
    const rawEventTypes = c.req.queries("eventType");
    const eventTypes =
      rawEventTypes && rawEventTypes.length > 0 ? rawEventTypes : undefined;

    const actorResult = await resolveActorOrRespond(c, c.get("session"));
    if (!actorResult.ok) {
      return actorResult.response;
    }
    const result = await workUseCases!.listTaskTimeline(
      actorResult.actor,
      c.req.param("taskRef") ?? "",
      {
        newer,
        ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(anchorId !== undefined ? { anchorId } : {}),
        ...(eventTypes !== undefined ? { eventTypes } : {}),
      },
    );
    // Advertise only on an authorized page. Older clients ignore this header.
    const features = [newerEnabled && "newer", summaryEnabled && "summary",
      deps.timelineHistory?.navigation && "navigation", bookmarkEnabled && "bookmark"].filter(Boolean);
    if (result.ok && features.length) c.header("X-Prood-Timeline", features.join(","));
    return sendWorkResult(c, result);
  };
  app.get("/api/v1/tasks/:taskRef/timeline", requireSessionWithCore, timeline(false));
  app.get("/api/v1/tasks/:taskRef/timeline/newer", requireSessionWithCore, timeline(true));
  app.on(["GET", "PUT"], "/api/v1/tasks/:taskRef/timeline/bookmark", requireSessionWithCore, async c => {
    c.header("Cache-Control", "private, no-store");
    if (!bookmarkEnabled) return c.json({ code: "UNSUPPORTED" }, 501);
    const parsed = parseWorkspaceQueryParam(c);
    if (!parsed.ok) return parsed.response;
    if (!parsed.workspaceId || Object.entries(c.req.queries()).some(([key, values]) =>
        key !== "workspaceId" || values.length !== 1)) {
      return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    }
    const resolved = await resolveActorOrRespond(c, c.get("session"));
    if (!resolved.ok) return resolved.response;
    const update = c.req.method === "PUT";
    const body = update ? await parseJsonBody<TaskBookmarkChange & Record<string, unknown>>(c, ["accessVersion", "operationId", "expectedRevision", "target"]) : undefined;
    if (update && !body) return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    return sendWorkResult(c, await workUseCases!.taskTimelineBookmark(
      resolved.actor, c.req.param("taskRef") ?? "", parsed.workspaceId, body ?? undefined,
    ));
  });
  app.get("/api/v1/tasks/:taskRef/timeline/summary", requireSessionWithCore, async c => {
    c.header("Cache-Control", "private, no-store");
    if (!summaryEnabled) return c.json({ code: "UNSUPPORTED" }, 501);
    const parsed = parseWorkspaceQueryParam(c);
    if (!parsed.ok) return parsed.response;
    const hours = c.req.query("periodHours");
    if (!parsed.workspaceId || (hours !== "24" && hours !== "168") ||
        Object.entries(c.req.queries()).some(([key, values]) =>
          !["workspaceId", "periodHours"].includes(key) || values.length !== 1)) {
      return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    }
    const resolved = await resolveActorOrRespond(c, c.get("session"));
    if (!resolved.ok) return resolved.response;
    return sendWorkResult(c, await workUseCases!.summarizeTaskTimeline(
      resolved.actor, c.req.param("taskRef"), parsed.workspaceId, hours === "24" ? 24 : 168,
    ));
  });

  app.post(
    "/api/v1/tasks/:taskRef/timeline/comments",
    requireSessionWithCore,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const body = await parseJsonBody<
        SubmitTaskTimelineCommentRequest & Record<string, unknown>
      >(c, ["submissionId", "audience", "body"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.submitTaskTimelineComment(
        actorResult.actor,
        c.req.param("taskRef"),
        body,
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
        },
      );
      if (!result.ok) {
        return sendWorkResult(c, result);
      }
      const status = result.data.idempotentReplay ? 200 : 201;
      return c.json(
        {
          contractVersion: result.data.contractVersion,
          submission: result.data.submission,
        },
        status,
      );
    },
  );

  app.get(
    "/api/v1/tasks/:taskRef/timeline/submissions/:submissionId",
    requireSessionWithCore,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.getTaskTimelineSubmissionStatus(
        actorResult.actor,
        c.req.param("taskRef"),
        c.req.param("submissionId"),
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  // Workspace home / my tasks / inbox --------------------------------------

  app.get(
    "/api/v1/workspaces/:workspaceId/home",
    requireSessionWithCore,
    async (c) => {
      const resolved = await resolveWorkspaceActor(c);
      if (!resolved.ok) {
        return resolved.response;
      }
      const asOfDate = c.req.query("asOfDate");
      const result = await workUseCases!.getHomeSummary(
        resolved.actor,
        resolved.workspaceId,
        asOfDate ? { asOfDate } : undefined,
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/my-tasks",
    requireSessionWithCore,
    async (c) => {
      const resolved = await resolveWorkspaceActor(c);
      if (!resolved.ok) {
        return resolved.response;
      }
      const asOfDate = c.req.query("asOfDate");
      const result = await workUseCases!.listMyTasks(
        resolved.actor,
        resolved.workspaceId,
        asOfDate ? { asOfDate } : undefined,
      );
      return sendWorkResult(c, result);
    },
  );

  app.put(
    "/api/v1/workspaces/:workspaceId/my-tasks/:taskId/priority",
    requireSessionWithCore,
    async (c) => {
      const resolved = await resolveWorkspaceActor(c);
      if (!resolved.ok) return resolved.response;
      const input = await parseJsonBody<SetPersonalTaskPriorityRequest & Record<string, unknown>>(c, ["priority", "expectedPriority"]);
      if (!input) return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      return sendWorkResult(c, await workUseCases!.setPersonalTaskPriority(
        resolved.actor, resolved.workspaceId, c.req.param("taskId"), input,
      ));
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/inbox",
    requireSessionWithCore,
    async (c) => {
      const resolved = await resolveWorkspaceActor(c);
      if (!resolved.ok) {
        return resolved.response;
      }
      const archived = c.req.query("archived");
      if (archived !== undefined && archived !== "true" && archived !== "false") {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const rawCategory = c.req.query("category");
      let category: InboxCategoryFilter | undefined;
      if (rawCategory !== undefined && rawCategory !== "") {
        if (!isValidInboxCategoryFilter(rawCategory)) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        category = rawCategory;
      }
      const rawLimit = c.req.query("limit");
      let limit: number | undefined;
      if (rawLimit !== undefined && rawLimit !== "") {
        if (!/^\d+$/.test(rawLimit)) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        const parsedLimit = Number(rawLimit);
        if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        limit = parsedLimit;
      }
      const rawCursor = c.req.query("cursor");
      const cursor = rawCursor !== undefined && rawCursor !== "" ? rawCursor : undefined;
      const result = await workUseCases!.listInbox(
        resolved.actor,
        resolved.workspaceId,
        {
          archived: archived === "true",
          ...(category !== undefined ? { category } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/workspaces/:workspaceId/inbox/read-all",
    requireSessionWithCore,
    async (c) => {
      const resolved = await resolveWorkspaceActor(c);
      if (!resolved.ok) {
        return resolved.response;
      }
      let category: InboxCategoryFilter | undefined;
      const body = await parseOptionalJsonBody(c, ["category"]);
      if (!body || (body.category !== undefined && !isValidInboxCategoryFilter(body.category))) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      category = body.category;
      const result = await workUseCases!.markAllInboxRead(
        resolved.actor,
        resolved.workspaceId,
        category !== undefined ? { category } : undefined,
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/inbox/unread-count",
    requireSessionWithCore,
    async (c) => {
      const resolved = await resolveWorkspaceActor(c);
      if (!resolved.ok) return resolved.response;
      return sendWorkResult(c, await workUseCases!.countUnreadInbox(
        resolved.actor, resolved.workspaceId,
      ));
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/inbox/:inboxItemId",
    requireSessionWithCore,
    async (c) => {
      const resolved = await resolveWorkspaceActor(c);
      if (!resolved.ok) {
        return resolved.response;
      }
      const result = await workUseCases!.getInboxItemDetail(
        resolved.actor,
        resolved.workspaceId,
        c.req.param("inboxItemId"),
      );
      return sendWorkResult(c, result);
    },
  );

  for (const action of ["read", "unread", "archive", "unarchive"] as const) {
    app.post(
      `/api/v1/workspaces/:workspaceId/inbox/:inboxItemId/${action}`,
      requireSessionWithCore,
      async (c) => {
        const resolved = await resolveWorkspaceActor(c);
        if (!resolved.ok) {
          return resolved.response;
        }
        const result = await workUseCases!.updateInboxItem(
          resolved.actor,
          resolved.workspaceId,
          c.req.param("inboxItemId"),
          action,
        );
        return sendWorkResult(c, result);
      },
    );
  }

  // Trash -------------------------------------------------------------------

  app.get(
    "/api/v1/workspaces/:workspaceId/trash",
    requireSessionWithCore,
    async (c) => {
      const resolved = await resolveWorkspaceActor(c);
      if (!resolved.ok) {
        return resolved.response;
      }
      const result = await workUseCases!.listTrash(
        resolved.actor,
        resolved.workspaceId,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/workspaces/:workspaceId/trash/:itemType/:itemId/restore",
    requireSessionWithCore,
    async (c) => {
      const resolved = await resolveWorkspaceActor(c);
      if (!resolved.ok) {
        return resolved.response;
      }
      const itemType = c.req.param("itemType");
      if (itemType !== "task" && itemType !== "note") {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const result = await workUseCases!.restoreTrashItem(
        resolved.actor,
        resolved.workspaceId,
        itemType as TrashItemType,
        c.req.param("itemId"),
      );
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/workspaces/:workspaceId/trash/:itemType/:itemId",
    requireSessionWithCore,
    async (c) => {
      const resolved = await resolveWorkspaceActor(c);
      if (!resolved.ok) {
        return resolved.response;
      }
      const itemType = c.req.param("itemType");
      if (itemType !== "task" && itemType !== "note") {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const result = await workUseCases!.purgeTrashItem(
        resolved.actor,
        resolved.workspaceId,
        itemType as TrashItemType,
        c.req.param("itemId"),
      );
      return sendWorkResult(c, result);
    },
  );

  // Workflow due-date change requests & pending approvals (Draflow U-01) ----

  app.get(
    "/api/v1/tasks/:taskRef/due-change-requests",
    requireSessionWithCore,
    async (c) => {
      if (!workflowApprovalUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workflowApprovalUseCases.listTaskDueChangeRequests(
        actorResult.actor,
        c.req.param("taskRef"),
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/tasks/:taskRef/due-change-requests",
    requireSessionWithCore,
    async (c) => {
      if (!workflowApprovalUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const body = await parseJsonBody<
        CreateDueChangeRequestBody & Record<string, unknown>
      >(c, ["requestedDueOn", "reason", "idempotencyKey"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const headerIdempotencyKey = c.req.header("idempotency-key");
      if (headerIdempotencyKey !== undefined) {
        if (
          body.idempotencyKey !== undefined &&
          (typeof body.idempotencyKey !== "string" ||
            body.idempotencyKey.trim() !== headerIdempotencyKey.trim())
        ) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        body.idempotencyKey = headerIdempotencyKey;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workflowApprovalUseCases.requestDueChange(
        actorResult.actor,
        c.req.param("taskRef"),
        body,
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
        },
      );
      const status = result.ok && result.data.idempotentReplay ? 200 : 201;
      return sendWorkResult(c, result, status);
    },
  );

  app.post(
    "/api/v1/due-change-requests/:operationId/withdraw",
    requireSessionWithCore,
    async (c) => {
      if (!workflowApprovalUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      if (!parsedWs.workspaceId) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const body = await parseOptionalJsonBody<
        WithdrawDueChangeRequestBody & Record<string, unknown>
      >(c, ["idempotencyKey"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const headerIdempotencyKey = c.req.header("idempotency-key");
      if (headerIdempotencyKey !== undefined) {
        if (
          body.idempotencyKey !== undefined &&
          (typeof body.idempotencyKey !== "string" ||
            body.idempotencyKey.trim() !== headerIdempotencyKey.trim())
        ) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        body.idempotencyKey = headerIdempotencyKey;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workflowApprovalUseCases.withdrawDueChangeRequest(
        actorResult.actor,
        parsedWs.workspaceId,
        c.req.param("operationId"),
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/approval-requests",
    requireSessionWithCore,
    async (c) => {
      if (!workflowApprovalUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      if (!parsedWs.workspaceId) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const scopeParam = c.req.query("scope");
      if (
        scopeParam !== undefined &&
        scopeParam !== "mine" &&
        scopeParam !== "workspace"
      ) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workflowApprovalUseCases.listPendingApprovalRequests(
        actorResult.actor,
        parsedWs.workspaceId,
        scopeParam ? { scope: scopeParam } : undefined,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/approval-requests/:requestId/answer",
    requireSessionWithCore,
    async (c) => {
      if (!workflowApprovalUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      if (!parsedWs.workspaceId) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const body = await parseJsonBody<
        AnswerApprovalRequestBody & Record<string, unknown>
      >(c, ["answer", "onBehalfOfUserId", "requestKey"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const headerIdempotencyKey = c.req.header("idempotency-key");
      if (headerIdempotencyKey !== undefined) {
        if (
          body.requestKey !== undefined &&
          (typeof body.requestKey !== "string" ||
            body.requestKey.trim() !== headerIdempotencyKey.trim())
        ) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        body.requestKey = headerIdempotencyKey;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workflowApprovalUseCases.answerPendingApprovalRequest(
        actorResult.actor,
        parsedWs.workspaceId,
        c.req.param("requestId"),
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/approval-requests/:requestId/reassign",
    requireSessionWithCore,
    async (c) => {
      if (!workflowApprovalUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      if (!parsedWs.workspaceId) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const body = await parseJsonBody<
        ReassignApprovalRequestBody & Record<string, unknown>
      >(c, ["fromUserId", "toUserId", "reason", "requestKey"], 16_384);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const headerIdempotencyKey = c.req.header("idempotency-key");
      if (headerIdempotencyKey !== undefined) {
        if (
          body.requestKey !== undefined &&
          (typeof body.requestKey !== "string" ||
            body.requestKey.trim() !== headerIdempotencyKey.trim())
        ) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        body.requestKey = headerIdempotencyKey;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result =
        await workflowApprovalUseCases.reassignPendingApprovalRequest(
          actorResult.actor,
          parsedWs.workspaceId,
          c.req.param("requestId"),
          body,
        );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/approval-delegations",
    requireSessionWithCore,
    async (c) => {
      if (!workflowApprovalUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      if (!parsedWs.workspaceId) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workflowApprovalUseCases.listUserApprovalDelegations(
        actorResult.actor,
        parsedWs.workspaceId,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/approval-delegations",
    requireSessionWithCore,
    async (c) => {
      if (!workflowApprovalUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      if (!parsedWs.workspaceId) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const body = await parseJsonBody<
        CreateApprovalDelegationBody & Record<string, unknown>
      >(c, ["toUserId", "startsAt", "endsAt", "requestKey"], 16_384);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const headerIdempotencyKey = c.req.header("idempotency-key");
      if (headerIdempotencyKey !== undefined) {
        if (
          body.requestKey !== undefined &&
          (typeof body.requestKey !== "string" ||
            body.requestKey.trim() !== headerIdempotencyKey.trim())
        ) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        body.requestKey = headerIdempotencyKey;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workflowApprovalUseCases.createUserApprovalDelegation(
        actorResult.actor,
        parsedWs.workspaceId,
        body,
      );
      return sendWorkResult(
        c,
        result,
        result.ok && !result.data.replayed ? 201 : 200,
      );
    },
  );

  app.delete(
    "/api/v1/approval-delegations/:delegationId",
    requireSessionWithCore,
    async (c) => {
      if (!workflowApprovalUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      if (!parsedWs.workspaceId) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workflowApprovalUseCases.revokeUserApprovalDelegation(
        actorResult.actor,
        parsedWs.workspaceId,
        c.req.param("delegationId"),
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/approval-requests/:requestId",
    requireSessionWithCore,
    async (c) => {
      if (!workflowApprovalUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      if (!parsedWs.workspaceId) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workflowApprovalUseCases.getApprovalRequestDetail(
        actorResult.actor,
        parsedWs.workspaceId,
        c.req.param("requestId"),
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/approval-snapshots/:snapshotId",
    requireSessionWithCore,
    async (c) => {
      if (!workflowApprovalUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      if (!parsedWs.workspaceId) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workflowApprovalUseCases.getApprovalSnapshot(
        actorResult.actor,
        parsedWs.workspaceId,
        c.req.param("snapshotId"),
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/change-set-requests",
    requireSessionWithCore,
    async (c) => {
      if (!workflowApprovalUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      if (!parsedWs.workspaceId) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workflowApprovalUseCases.listChangeSetRequests(
        actorResult.actor,
        parsedWs.workspaceId,
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/change-set-requests/:operationId",
    requireSessionWithCore,
    async (c) => {
      if (!workflowApprovalUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      if (!parsedWs.workspaceId) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workflowApprovalUseCases.getChangeSetRequest(
        actorResult.actor,
        parsedWs.workspaceId,
        c.req.param("operationId"),
      );
      return sendWorkResult(c, result);
    },
  );
}
