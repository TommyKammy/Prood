import type { Hono, MiddlewareHandler } from "hono";
import type { createWorkUseCases } from "@prood/application";
import { isValidEntityId } from "@prood/domain";
import {
  errorBody,
  checkInputFields,
  parseJsonBody,
  sendWorkResult,
  type AppEnv,
  type createActorResolver,
  requireNoInputFields,
} from "../middleware.js";

export interface PortfolioRouteDeps {
  workUseCases: ReturnType<typeof createWorkUseCases> | null;
  requireSessionWithCore: MiddlewareHandler<AppEnv>;
  resolveActorOrRespond: ReturnType<typeof createActorResolver>;
}

/** Registers workspace portfolio rollup and team capacity/workload HTTP routes. */
export function registerPortfolioRoutes(
  app: Hono<AppEnv>,
  deps: PortfolioRouteDeps,
): void {
  const { workUseCases, requireSessionWithCore, resolveActorOrRespond } = deps;

  app.get("/api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter/summary",
    requireSessionWithCore, async c => {
      c.header("Cache-Control", "private, no-store");
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      return sendWorkResult(c, await workUseCases!.investmentSummary(actor.actor, c.req.param("workspaceId"),
        c.req.param("portfolioId"), c.req.param("quarter")));
    });
  app.get("/api/v1/workspaces/:workspaceId/portfolio-outlook",requireSessionWithCore,async c => {
    c.header("Cache-Control","private, no-store");
    const actor = await resolveActorOrRespond(c,c.get("session"));
    if (!actor.ok) return actor.response;
    return sendWorkResult(c,await workUseCases!.portfolioOutlook(actor.actor,c.req.param("workspaceId"),
      (c.req.query("ids") ?? "").split(","),c.req.query("from") ?? "",c.req.query("to") ?? "",c.req.query("mode") ?? "investment",
      c.req.queries("includeSubtasks")?.join(",")));
  });
  app.on(["GET","PUT"],"/api/v1/workspaces/:workspaceId/portfolios/:portfolioId/briefings",
    requireSessionWithCore,async c => {
      c.header("Cache-Control","private, no-store");
      const actor = await resolveActorOrRespond(c,c.get("session"));
      if (!actor.ok) return actor.response;
      const change = c.req.method === "PUT" ? {body:await parseJsonBody(c, ["action", "due", "mode", "notes", "owner", "pins", "projects", "readers", "revision", "week"])} : undefined;
      return sendWorkResult(c,await workUseCases!.portfolioBriefings(actor.actor,c.req.param("workspaceId"),
        c.req.param("portfolioId"),change));
    });
  app.on(["GET","PUT"],"/api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investment-recovery",
    requireSessionWithCore,async c => {
      c.header("Cache-Control","private, no-store");
      const actor = await resolveActorOrRespond(c,c.get("session"));
      if (!actor.ok) return actor.response;
      const change = c.req.method === "PUT" ? {body:await parseJsonBody(c, ["action", "quarter", "version"])} : undefined;
      return sendWorkResult(c,await workUseCases!.investmentRecovery(actor.actor,c.req.param("workspaceId"),
        c.req.param("portfolioId"),change));
    });
  app.put("/api/v1/workspaces/:workspaceId/portfolio-memberships",requireSessionWithCore,async c => {
    const actor = await resolveActorOrRespond(c,c.get("session"));
    if (!actor.ok) return actor.response;
    const body = await parseJsonBody<{ changes?: unknown }>(c, ["changes"], 1024 * 1024);
    if (Array.isArray(body?.changes)) {
      for (const change of body.changes) {
        if (change && typeof change === "object") {
          checkInputFields(Object.keys(change), ["portfolioId", "projectIds", "expectedVersion"]);
        }
      }
    }
    return sendWorkResult(c, await workUseCases!.setPortfolioMemberships(actor.actor, c.req.param("workspaceId"), body));
  });
  app.get("/api/v1/workspaces/:workspaceId/investment-queue", requireSessionWithCore, async c => {
    c.header("Cache-Control", "private, no-store");
    const actor = await resolveActorOrRespond(c, c.get("session"));
    if (!actor.ok) return actor.response;
    return sendWorkResult(c, await workUseCases!.investmentWorkflow(actor.actor, c.req.param("workspaceId")));
  });
  app.on(["GET", "PUT"], "/api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter/workflow",
    requireSessionWithCore, async c => {
      c.header("Cache-Control", "private, no-store");
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const change = c.req.method === "PUT" ? { body: await parseJsonBody(c, ["action", "reason", "revision", "version", "reviewer", "approver", "scenario", "item", "schedule", "baseline", "direction", "owner", "date", "lateDays", "milestoneDays", "log", "id", "confirm"]) } : undefined;
      return sendWorkResult(c, await workUseCases!.investmentWorkflow(actor.actor, c.req.param("workspaceId"),
        { portfolio: c.req.param("portfolioId"), quarter: c.req.param("quarter") }, change));
    });
  app.on(["GET", "PUT"], "/api/v1/workspaces/:workspaceId/portfolios/:portfolioId/investments/:quarter",
    requireSessionWithCore, async c => {
      c.header("Cache-Control", "private, no-store");
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const change = c.req.method === "PUT" ? { body: await parseJsonBody(c, ["plan", "revision"], 1024 * 1024) } : undefined;
      return sendWorkResult(c, await workUseCases!.investmentComparison(actor.actor,
        c.req.param("workspaceId"), c.req.param("portfolioId"), c.req.param("quarter"), c.req.query("revision"), change));
    });
  app.on(["GET", "PUT"], "/api/v1/projects/:projectId/overview", requireSessionWithCore, async c => {
    c.header("Cache-Control", "private, no-store");
    const actor = await resolveActorOrRespond(c, c.get("session"));
    if (!actor.ok) return actor.response;
    if (c.req.method === "PUT") {
      const body = await parseJsonBody(c, ["dueDate", "expectedRevision", "goals", "resources", "startDate", "successCriteria"]);
      return sendWorkResult(c, await workUseCases!.updateProjectOverview(actor.actor, c.req.param("projectId"), body));
    }
    return sendWorkResult(c, await workUseCases!.getProjectOverview(actor.actor, c.req.param("projectId")));
  });
  app.on(["GET", "PUT"], "/api/v1/projects/:projectId/planning", requireSessionWithCore, async c => {
    c.header("Cache-Control", "private, no-store");
    const actor = await resolveActorOrRespond(c, c.get("session"));
    if (!actor.ok) return actor.response;
    const change = c.req.method === "PUT" ? { body: await parseJsonBody(c, ["action", "concerns", "descriptionRequired", "dueRequired", "enabled", "fieldId", "fieldVersion", "health", "highlights", "name", "next", "progress", "questions", "revision", "sectionId", "priority", "leadId"]) } : undefined;
    return sendWorkResult(c, await workUseCases!.projectPlanning(actor.actor, c.req.param("projectId"), change));
  });
  app.on(["GET", "POST"], "/api/v1/workspaces/:workspaceId/requests", requireSessionWithCore, async c => {
    const actor = await resolveActorOrRespond(c, c.get("session"));
    if (!actor.ok) return actor.response;
    c.header("Cache-Control", "private, no-store");
    const submit = c.req.method === "POST" ? { body: await parseJsonBody(c, ["answers", "description", "dueOn", "key", "requestType", "title", "token"]) } : undefined;
    return sendWorkResult(c, await workUseCases!.internalRequests(actor.actor, c.req.param("workspaceId"), submit));
  });

  app.get(
    "/api/v1/workspaces/:workspaceId/portfolios",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.listPortfolios({
        actor: actorResult.actor,
        workspaceId,
      });
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/workspaces/:workspaceId/portfolios",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<Record<string, unknown>>(c, ["color", "description", "name", "ownerUserId", "projectIds"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.createPortfolio({
        actor: actorResult.actor,
        workspaceId,
        input: body,
      });
      return sendWorkResult(c, result, 201);
    },
  );

  app.patch(
    "/api/v1/workspaces/:workspaceId/portfolios/:portfolioId",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const portfolioId = c.req.param("portfolioId");
      if (
        !isValidEntityId("wks", workspaceId) ||
        !isValidEntityId("ptf", portfolioId)
      ) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<Record<string, unknown>>(c, ["archived", "color", "description", "expectedVersion", "name", "ownerUserId"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.updatePortfolio({
        actor: actorResult.actor,
        workspaceId,
        portfolioId,
        input: body,
      });
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/workspaces/:workspaceId/portfolios/:portfolioId",
    requireSessionWithCore,
    requireNoInputFields,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const portfolioId = c.req.param("portfolioId");
      if (
        !isValidEntityId("wks", workspaceId) ||
        !isValidEntityId("ptf", portfolioId)
      ) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const rawExpected = c.req.query("expectedVersion");
      let expectedVersion: number | undefined;
      if (rawExpected !== undefined) {
        const parsed = Number(rawExpected);
        if (!Number.isInteger(parsed) || parsed < 1) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        expectedVersion = parsed;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.deletePortfolio({
        actor: actorResult.actor,
        workspaceId,
        portfolioId,
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
      return sendWorkResult(c, result);
    },
  );

  app.put(
    "/api/v1/workspaces/:workspaceId/portfolios/:portfolioId/projects",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const portfolioId = c.req.param("portfolioId");
      if (
        !isValidEntityId("wks", workspaceId) ||
        !isValidEntityId("ptf", portfolioId)
      ) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<Record<string, unknown>>(c, ["expectedVersion", "projectIds"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.setPortfolioProjects({
        actor: actorResult.actor,
        workspaceId,
        portfolioId,
        input: body,
      });
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/portfolios/:portfolioId/rollup",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const portfolioId = c.req.param("portfolioId");
      if (
        !isValidEntityId("wks", workspaceId) ||
        !isValidEntityId("ptf", portfolioId)
      ) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const asOfDate = c.req.queries("asOfDate");
      const includeSubtasks = c.req.queries("includeSubtasks");
      const result = await workUseCases!.getPortfolioRollup({
        review: c.req.query("review") === "true",
        digest: c.req.query("digest") === "true",
        metric: c.req.query("metric"),
        detailProject: c.req.query("detailProject"),
        actor: actorResult.actor,
        workspaceId,
        portfolioId,
        query: {
          ...(asOfDate !== undefined ? { asOfDate } : {}),
          ...(includeSubtasks !== undefined ? { includeSubtasks } : {}),
        },
      });
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/capacities",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.listUserCapacities({
        actor: actorResult.actor,
        workspaceId,
      });
      return sendWorkResult(c, result);
    },
  );

  app.put(
    "/api/v1/workspaces/:workspaceId/capacities/:userId",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const userId = c.req.param("userId");
      if (!isValidEntityId("wks", workspaceId) || !isValidEntityId("usr", userId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<Record<string, unknown>>(c, ["defaultTaskHours", "expectedVersion", "weeklyCapacityHours", "weeklyCapacityTasks"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.upsertUserCapacity({
        actor: actorResult.actor,
        workspaceId,
        targetUserId: userId,
        input: body,
      });
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/workload",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const portfolioId = c.req.query("portfolioId");
      const asOfDate = c.req.queries("asOfDate");
      const includeSubtasks = c.req.queries("includeSubtasks");
      const period = c.req.queries("period");
      const detailGroup = c.req.queries("detailGroup");
      const detailUserId = c.req.queries("detailUserId");
      const result = await workUseCases!.getWorkspaceWorkload({
        actor: actorResult.actor,
        workspaceId,
        query: {
          ...(portfolioId !== undefined ? { portfolioId } : {}),
          allocation: c.req.queries("allocation"),
          ...(period !== undefined ? { period } : {}),
          ...(detailGroup !== undefined ? { detailGroup } : {}),
          ...(detailUserId !== undefined ? { detailUserId } : {}),
          ...(asOfDate !== undefined ? { asOfDate } : {}),
          ...(includeSubtasks !== undefined ? { includeSubtasks } : {}),
        },
      });
      return sendWorkResult(c, result);
    },
  );
}
