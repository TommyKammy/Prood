import type { Hono, MiddlewareHandler } from "hono";
import type {
  AuditUseCaseResult,
  createAuditUseCases,
} from "@prood/application";
import type { ProjectId, WorkspaceId } from "@prood/domain";
import {
  errorBody,
  type AppContext,
  type AppEnv,
  type createActorResolver,
} from "../middleware.js";

export interface AuditRouteDeps {
  auditUseCases: ReturnType<typeof createAuditUseCases> | null;
  requireSessionWithCore: MiddlewareHandler<AppEnv>;
  resolveActorOrRespond: ReturnType<typeof createActorResolver>;
}

function queryText(c: AppContext, name: string): string | undefined {
  const raw = c.req.query(name);
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

function queryLimit(c: AppContext): number | undefined {
  const raw = c.req.query("limit");
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  return Number(raw);
}

function projectIdText(c: AppContext): ProjectId | undefined {
  const raw = queryText(c, "projectId");
  return raw === undefined ? undefined : (raw as ProjectId);
}

function sendAuditResult<T>(
  c: AppContext,
  result: AuditUseCaseResult<T>,
): Response {
  if (!result.ok) {
    return c.json(errorBody(result.code, result.messageKey), result.status);
  }
  return c.json(result.data, 200);
}

export function registerAuditRoutes(
  app: Hono<AppEnv>,
  deps: AuditRouteDeps,
): void {
  const { auditUseCases, requireSessionWithCore, resolveActorOrRespond } = deps;

  function noStore(c: AppContext): void {
    c.header("Cache-Control", "no-store");
  }

  function unavailable(c: AppContext): Response {
    noStore(c);
    return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
  }

  app.get(
    "/api/v1/workspaces/:workspaceId/audit/scope",
    requireSessionWithCore,
    async (c) => {
      noStore(c);
      if (!auditUseCases) {
        return unavailable(c);
      }
      const workspaceId = c.req.param("workspaceId") as WorkspaceId;
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await auditUseCases.getAuditScope(
        actorResult.actor,
        workspaceId,
      );
      return sendAuditResult(c, result);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/audit/events",
    requireSessionWithCore,
    async (c) => {
      noStore(c);
      if (!auditUseCases) {
        return unavailable(c);
      }
      const workspaceId = c.req.param("workspaceId") as WorkspaceId;
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await auditUseCases.searchAuditEvents(
        actorResult.actor,
        workspaceId,
        {
          ...(projectIdText(c) !== undefined
            ? { projectId: projectIdText(c)! }
            : {}),
          ...(queryText(c, "q") !== undefined ? { q: queryText(c, "q")! } : {}),
          ...(queryText(c, "action") !== undefined
            ? { action: queryText(c, "action")! }
            : {}),
          ...(queryText(c, "channel") !== undefined
            ? { channel: queryText(c, "channel")! }
            : {}),
          ...(queryText(c, "outcome") !== undefined
            ? { outcome: queryText(c, "outcome")! }
            : {}),
          ...(queryText(c, "actorId") !== undefined
            ? { actorId: queryText(c, "actorId")! }
            : {}),
          ...(queryLimit(c) !== undefined ? { limit: queryLimit(c)! } : {}),
          ...(queryText(c, "cursor") !== undefined
            ? { cursor: queryText(c, "cursor")! }
            : {}),
        },
      );
      return sendAuditResult(c, result);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/audit/export",
    requireSessionWithCore,
    async (c) => {
      noStore(c);
      if (!auditUseCases) {
        return unavailable(c);
      }
      const workspaceId = c.req.param("workspaceId") as WorkspaceId;
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await auditUseCases.exportAuditEvents(
        actorResult.actor,
        workspaceId,
        {
          format: c.req.query("format")?.trim() ?? "",
          ...(projectIdText(c) !== undefined
            ? { projectId: projectIdText(c)! }
            : {}),
          ...(queryText(c, "q") !== undefined ? { q: queryText(c, "q")! } : {}),
          ...(queryText(c, "action") !== undefined
            ? { action: queryText(c, "action")! }
            : {}),
          ...(queryText(c, "channel") !== undefined
            ? { channel: queryText(c, "channel")! }
            : {}),
          ...(queryText(c, "outcome") !== undefined
            ? { outcome: queryText(c, "outcome")! }
            : {}),
          ...(queryText(c, "actorId") !== undefined
            ? { actorId: queryText(c, "actorId")! }
            : {}),
          ...(queryLimit(c) !== undefined ? { limit: queryLimit(c)! } : {}),
        },
      );
      if (!result.ok) {
        return c.json(errorBody(result.code, result.messageKey), result.status);
      }
      return c.body(result.data.content, 200, {
        "Content-Type": result.data.contentType,
        "Content-Disposition": `attachment; filename="${result.data.filename.replace(/"/g, "")}"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      });
    },
  );
}
