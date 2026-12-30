import type { Hono, MiddlewareHandler } from "hono";
import type { createWorkUseCases } from "@prood/application";
import {
  isValidEntityId,
  MAX_GITHUB_WEBHOOK_BODY_BYTES,
} from "@prood/domain";
import {
  errorBody,
  hasJsonContentType,
  parseJsonBody,
  readBoundedRawBytes,
  sendWorkResult,
  type AppEnv,
  type createActorResolver,
  type RouteRateLimitOptions,
  requireNoInputFields,
} from "../middleware.js";

export interface DevFlowRouteDeps {
  workUseCases: ReturnType<typeof createWorkUseCases> | null;
  requireSessionWithCore: MiddlewareHandler<AppEnv>;
  resolveActorOrRespond: ReturnType<typeof createActorResolver>;
}

export interface GithubWebhookReceiverDeps {
  workUseCases: ReturnType<typeof createWorkUseCases> | null;
  rateLimit?: RouteRateLimitOptions | false;
}

function parsePositiveIntQuery(raw: string | undefined): {
  ok: boolean;
  value?: number;
} {
  if (raw === undefined || raw === "") {
    return { ok: true };
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    return { ok: false };
  }
  return { ok: true, value: parsed };
}

/**
 * Registers authenticated Stage 5B PR 40 Dev Flow endpoints under `/api/v1/*`:
 * - Cycles CRUD + Complete
 * - Triage queue + Decide
 * - Similar Issues (task & draft)
 * - GitHub Webhook config + Deliveries + Task GitHub links
 */
export function registerDevFlowRoutes(
  app: Hono<AppEnv>,
  deps: DevFlowRouteDeps,
): void {
  const { workUseCases, requireSessionWithCore, resolveActorOrRespond } = deps;

  app.get(
    "/api/v1/projects/:projectId/cycles",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.listProjectCycles(
        actorResult.actor,
        projectId,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/cycles",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<Record<string, unknown>>(c, ["name", "description", "startsOn", "endsOn", "status"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.createProjectCycle(
        actorResult.actor,
        projectId,
        body as never,
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.patch(
    "/api/v1/projects/:projectId/cycles/:cycleId",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      const cycleId = c.req.param("cycleId");
      if (
        !isValidEntityId("prj", projectId) ||
        !isValidEntityId("cyc", cycleId)
      ) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<Record<string, unknown>>(c, ["name", "description", "startsOn", "endsOn", "status", "expectedVersion"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.updateProjectCycle(
        actorResult.actor,
        projectId,
        cycleId,
        body as never,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/cycles/:cycleId/complete",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      const cycleId = c.req.param("cycleId");
      if (
        !isValidEntityId("prj", projectId) ||
        !isValidEntityId("cyc", cycleId)
      ) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<Record<string, unknown>>(c, ["carryOverCycleId", "expectedVersion"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.completeProjectCycle(
        actorResult.actor,
        projectId,
        cycleId,
        body as never,
      );
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/projects/:projectId/cycles/:cycleId",
    requireSessionWithCore,
    requireNoInputFields,
    async (c) => {
      const projectId = c.req.param("projectId");
      const cycleId = c.req.param("cycleId");
      if (
        !isValidEntityId("prj", projectId) ||
        !isValidEntityId("cyc", cycleId)
      ) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const expected = parsePositiveIntQuery(c.req.query("expectedVersion"));
      if (!expected.ok || expected.value === undefined) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.deleteProjectCycle(
        actorResult.actor,
        projectId,
        cycleId,
        expected.value,
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/projects/:projectId/triage",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const limitParsed = parsePositiveIntQuery(c.req.query("limit"));
      if (!limitParsed.ok) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const state = c.req.query("state");
      c.header("Cache-Control", "private, no-store");
      const result = await workUseCases!.listProjectTriageTasks(
        actorResult.actor,
        projectId,
        {
          includeSourceLinks: true,
          ...(state !== undefined ? { state } : {}),
          ...(c.req.query("cursor") !== undefined ? { cursor: c.req.query("cursor")! } : {}),
          ...(limitParsed.value !== undefined
            ? { limit: limitParsed.value }
            : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/triage/:taskId/decide",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      const taskId = c.req.param("taskId");
      if (
        !isValidEntityId("prj", projectId) ||
        !isValidEntityId("tsk", taskId)
      ) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<Record<string, unknown>>(c, ["assigneeId", "cycleId", "decision", "dueOn", "duplicateOfTaskId", "expectedVersion", "sectionId", "snoozedUntil", "statusId", "markCompleted"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.decideTriageTask(
        actorResult.actor,
        projectId,
        taskId,
        body as never,
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/tasks/:taskId/similar",
    requireSessionWithCore,
    async (c) => {
      const taskRef = c.req.param("taskId") ?? "";
      const limitParsed = parsePositiveIntQuery(c.req.query("limit"));
      if (!limitParsed.ok) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const scope = c.req.query("scope");
      if (scope !== undefined && scope !== "project" && scope !== "workspace") {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.findSimilarTasksForTask(
        actorResult.actor,
        taskRef,
        {
          ...(limitParsed.value !== undefined
            ? { limit: limitParsed.value }
            : {}),
          ...(scope !== undefined ? { scope } : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/similar-tasks",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<Record<string, unknown>>(c, ["description", "excludeTaskId", "limit", "scope", "title"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.findSimilarTasksForDraft(
        actorResult.actor,
        projectId,
        body as never,
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/projects/:projectId/github-webhook",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.getProjectGithubWebhook(
        actorResult.actor,
        projectId,
      );
      return sendWorkResult(c, result);
    },
  );

  app.put(
    "/api/v1/projects/:projectId/github-webhook",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<Record<string, unknown>>(c, ["enabled", "expectedVersion", "issueClosedStatusId", "prMergedStatusId", "prOpenedStatusId", "repositoryFullName", "rotateSecret", "secret", "triageNewIssues"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.upsertProjectGithubWebhook(
        actorResult.actor,
        projectId,
        body as never,
      );
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/projects/:projectId/github-webhook",
    requireSessionWithCore,
    requireNoInputFields,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const expected = parsePositiveIntQuery(c.req.query("expectedVersion"));
      if (!expected.ok || expected.value === undefined) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.deleteProjectGithubWebhook(
        actorResult.actor,
        projectId,
        expected.value,
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/projects/:projectId/github-webhook/deliveries",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const limitParsed = parsePositiveIntQuery(c.req.query("limit"));
      if (!limitParsed.ok) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.listProjectGithubWebhookDeliveries(
        actorResult.actor,
        projectId,
        limitParsed.value,
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/tasks/:taskId/github-links",
    requireSessionWithCore,
    async (c) => {
      const taskRef = c.req.param("taskId") ?? "";
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.listTaskGithubLinks(
        actorResult.actor,
        taskRef,
      );
      return sendWorkResult(c, result);
    },
  );
}

/**
 * Registers the HMAC-SHA256 authenticated GitHub webhook ingestion endpoint outside
 * `/api/v1/*` browser session/Origin middleware so GitHub servers can deliver
 * signed events directly.
 */
export function registerGithubWebhookReceiverRoute(
  app: Hono,
  deps: GithubWebhookReceiverDeps,
): void {
  const { workUseCases, rateLimit } = deps;
  const rateOpts = typeof rateLimit === "object" && rateLimit !== null ? rateLimit : undefined;
  const maxRequests =
    rateLimit === false
      ? 0
      : rateOpts?.maxRequests !== undefined
        ? rateOpts.maxRequests
        : 240;
  const windowMs =
    rateOpts?.windowMs !== undefined && rateOpts.windowMs > 0
      ? Math.trunc(rateOpts.windowMs)
      : 60_000;
  const maxEntries =
    rateOpts?.maxEntries !== undefined &&
    Number.isFinite(rateOpts.maxEntries) &&
    rateOpts.maxEntries > 0
      ? Math.trunc(rateOpts.maxEntries)
      : 10_000;
  const getNow = rateOpts?.now ?? (() => Date.now());
  const buckets = new Map<string, { count: number; resetAtMs: number }>();

  app.post("/api/webhooks/github/:webhookId", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!workUseCases) {
      return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
    }

    const webhookId = c.req.param("webhookId") ?? "";
    if (!isValidEntityId("ghw", webhookId)) {
      return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
    }

    if (maxRequests > 0) {
      const nowMs = getNow();
      const existing = buckets.get(webhookId);
      if (!existing || nowMs >= existing.resetAtMs) {
        if (existing) {
          buckets.delete(webhookId);
        }
        if (buckets.size >= maxEntries) {
          for (const [k, v] of buckets) {
            if (nowMs >= v.resetAtMs) {
              buckets.delete(k);
            } else {
              break;
            }
          }
          if (buckets.size >= maxEntries) {
            const oldestKey = buckets.keys().next().value;
            if (oldestKey !== undefined) {
              buckets.delete(oldestKey);
            }
          }
        }
        buckets.set(webhookId, { count: 1, resetAtMs: nowMs + windowMs });
      } else if (existing.count >= maxRequests) {
        c.header(
          "Retry-After",
          String(Math.max(1, Math.ceil((existing.resetAtMs - nowMs) / 1000))),
        );
        return c.json(errorBody("RATE_LIMITED", "error.rateLimited"), 429);
      } else {
        existing.count += 1;
      }
    }

    if (!hasJsonContentType(c)) {
      return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    }

    const rawResult = await readBoundedRawBytes(
      c,
      MAX_GITHUB_WEBHOOK_BODY_BYTES,
    );
    if (!rawResult.ok) {
      return rawResult.response;
    }

    const deliveryId = c.req.header("x-github-delivery")?.trim();
    const eventName = c.req.header("x-github-event")?.trim();
    const signature256 = c.req.header("x-hub-signature-256")?.trim();

    const result = await workUseCases.receiveGithubWebhook({
      webhookId,
      deliveryId,
      eventName,
      signature256,
      rawBodyBytes: rawResult.bytes,
    });
    return sendWorkResult(c, result);
  });
}
