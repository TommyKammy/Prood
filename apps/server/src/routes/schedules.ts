import type { Hono, MiddlewareHandler } from "hono";
import type { createWorkUseCases } from "@prood/application";
import type {
  CreateScheduledJobRequest,
  UpdateScheduledJobRequest,
} from "@prood/contracts";
import { isValidEntityId } from "@prood/domain";
import {
  errorBody,
  parseJsonBody,
  sendWorkResult,
  type AppEnv,
  type createActorResolver,
  requireNoInputFields,
} from "../middleware.js";

export interface ScheduleRouteDeps {
  workUseCases: ReturnType<typeof createWorkUseCases> | null;
  requireSessionWithCore: MiddlewareHandler<AppEnv>;
  resolveActorOrRespond: ReturnType<typeof createActorResolver>;
  rateLimit?: MiddlewareHandler<AppEnv>;
}

export function registerScheduleRoutes(
  app: Hono<AppEnv>,
  deps: ScheduleRouteDeps,
): void {
  const { workUseCases, requireSessionWithCore, resolveActorOrRespond } = deps;
  const applyRateLimit: MiddlewareHandler<AppEnv> =
    deps.rateLimit ?? (async (_c, next) => next());

  app.get(
    "/api/v1/projects/:projectId/schedules",
    requireSessionWithCore,
    async (c) => {
      if (!workUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const result = await workUseCases.listScheduledJobs(actor.actor, projectId);
      return sendWorkResult(c, result, 200);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/schedules",
    requireSessionWithCore,
    applyRateLimit,
    async (c) => {
      if (!workUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody(c, ["config", "cronExpr", "enabled", "kind", "misfirePolicy", "name"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const result = await workUseCases.createScheduledJob(
        actor.actor,
        projectId,
        body as unknown as CreateScheduledJobRequest,
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.patch(
    "/api/v1/projects/:projectId/schedules/:jobId",
    requireSessionWithCore,
    applyRateLimit,
    async (c) => {
      if (!workUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const projectId = c.req.param("projectId");
      const jobId = c.req.param("jobId");
      if (!isValidEntityId("prj", projectId) || !isValidEntityId("sch", jobId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody(c, ["config", "cronExpr", "enabled", "expectedVersion", "misfirePolicy", "name"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const result = await workUseCases.updateScheduledJob(
        actor.actor,
        projectId,
        jobId,
        body as unknown as UpdateScheduledJobRequest,
      );
      return sendWorkResult(c, result, 200);
    },
  );

  app.delete(
    "/api/v1/projects/:projectId/schedules/:jobId",
    requireSessionWithCore,
    requireNoInputFields,
    applyRateLimit,
    async (c) => {
      if (!workUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const projectId = c.req.param("projectId");
      const jobId = c.req.param("jobId");
      if (!isValidEntityId("prj", projectId) || !isValidEntityId("sch", jobId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const result = await workUseCases.deleteScheduledJob(
        actor.actor,
        projectId,
        jobId,
        Number(c.req.query("expectedVersion")),
      );
      return sendWorkResult(c, result, 200);
    },
  );

  app.get(
    "/api/v1/projects/:projectId/schedules/:jobId/runs",
    requireSessionWithCore,
    async (c) => {
      if (!workUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const projectId = c.req.param("projectId");
      const jobId = c.req.param("jobId");
      if (!isValidEntityId("prj", projectId) || !isValidEntityId("sch", jobId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const rawLimit = c.req.query("limit");
      let limit = 50;
      if (rawLimit !== undefined) {
        const parsed = Number(rawLimit);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        limit = parsed;
      }
      const result = await workUseCases.listScheduledJobRuns(
        actor.actor,
        projectId,
        jobId,
        limit,
      );
      return sendWorkResult(c, result, 200);
    },
  );
}
