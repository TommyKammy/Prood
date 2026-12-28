import type { Hono, MiddlewareHandler } from "hono";
import type { DashboardUseCases } from "@prood/feature-dashboard/server";
import type { UpdateDashboardLayoutRequest } from "@prood/contracts";
import { isValidEntityId, type ProjectId } from "@prood/domain";
import {
  errorBody,
  parseJsonBody,
  parseOptionalJsonBody,
  sendWorkResult,
  type AppEnv,
  type createActorResolver,
} from "../middleware.js";

export interface DashboardRouteDeps {
  dashboardUseCases: DashboardUseCases | null;
  requireSessionWithCore: MiddlewareHandler<AppEnv>;
  resolveActorOrRespond: ReturnType<typeof createActorResolver>;
}

export function registerDashboardRoutes(
  app: Hono<AppEnv>,
  deps: DashboardRouteDeps,
): void {
  const { dashboardUseCases, requireSessionWithCore, resolveActorOrRespond } =
    deps;

  app.get(
    "/api/v1/projects/:projectId/dashboard",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const asOfDate = c.req.queries("asOfDate");
      const includeSubtasks = c.req.queries("includeSubtasks");
      const result = await dashboardUseCases!.getSummary(
        actorResult.actor,
        projectId as ProjectId,
        {
          ...(asOfDate !== undefined ? { asOfDate } : {}),
          ...(includeSubtasks !== undefined ? { includeSubtasks } : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/projects/:projectId/dashboard/layout",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await dashboardUseCases!.getLayout(
        actorResult.actor,
        projectId as ProjectId,
      );
      return sendWorkResult(c, result);
    },
  );

  app.put(
    "/api/v1/projects/:projectId/dashboard/layout",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        UpdateDashboardLayoutRequest & Record<string, unknown>
      >(c, ["expectedUpdatedAt", "widgets"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await dashboardUseCases!.updateLayout(
        actorResult.actor,
        projectId as ProjectId,
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/projects/:projectId/dashboard/layout",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const body = await parseOptionalJsonBody<{expectedUpdatedAt?: unknown}>(c, ["expectedUpdatedAt"]);
      if (body === null) return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      const result = await dashboardUseCases!.resetLayout(
        actorResult.actor,
        projectId as ProjectId,
        body?.expectedUpdatedAt,
      );
      return sendWorkResult(c, result);
    },
  );
}
