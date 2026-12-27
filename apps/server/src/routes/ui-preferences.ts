import type { Hono, MiddlewareHandler } from "hono";
import type { createWorkUseCases } from "@prood/application";
import type {
  CreateProjectViewTabRequest,
  ReorderProjectViewTabsRequest,
  SaveProjectTabsRequest,
  UpdateProjectViewTabRequest,
  UpdateUserUiPreferencesRequest,
} from "@prood/contracts";
import { isValidEntityId, type ProjectId } from "@prood/domain";
import {
  errorBody,
  parseJsonBody,
  parseOptionalJsonBody,
  sendWorkResult,
  type AppEnv,
  type createActorResolver,
} from "../middleware.js";

export interface UiPreferencesRouteDeps {
  workUseCases: ReturnType<typeof createWorkUseCases> | null;
  requireSessionWithCore: MiddlewareHandler<AppEnv>;
  resolveActorOrRespond: ReturnType<typeof createActorResolver>;
}

export function registerUiPreferencesRoutes(
  app: Hono<AppEnv>,
  deps: UiPreferencesRouteDeps,
): void {
  const { workUseCases, requireSessionWithCore, resolveActorOrRespond } = deps;

  // Per-user workbench preferences -----------------------------------------

  app.get(
    "/api/v1/me/preferences",
    requireSessionWithCore,
    async (c) => {
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.getUserUiPreferences(
        actorResult.actor,
      );
      return sendWorkResult(c, result);
    },
  );

  app.patch(
    "/api/v1/me/preferences",
    requireSessionWithCore,
    async (c) => {
      const body = await parseJsonBody<
        UpdateUserUiPreferencesRequest & Record<string, unknown>
      >(c, ["theme", "sidebarWidth", "sidebarCollapsed", "locale"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.updateUserUiPreferences(
        actorResult.actor,
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.on(["GET", "PUT"], "/api/v1/workspaces/:workspaceId/me/personal-lists", requireSessionWithCore, async c => {
    const result = await resolveActorOrRespond(c, c.get("session"));
    if (!result.ok) return result.response;
    const change = c.req.method === "PUT" ? { body: await parseJsonBody(c, ["items", "kind", "revision", "userId"]) } : undefined;
    return sendWorkResult(c, await workUseCases!.personalLists(result.actor, c.req.param("workspaceId"), change));
  });

  // Project view tabs -------------------------------------------------------

  function parseProjectId(c: { req: { param: (name: string) => string } }):
    | { ok: true; projectId: ProjectId }
    | { ok: false } {
    const projectId = c.req.param("projectId");
    if (!isValidEntityId("prj", projectId)) {
      return { ok: false };
    }
    return { ok: true, projectId };
  }

  app.get(
    "/api/v1/projects/:projectId/views",
    requireSessionWithCore,
    async (c) => {
      const parsed = parseProjectId(c);
      if (!parsed.ok) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.listProjectViewTabs(
        actorResult.actor,
        parsed.projectId,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/views",
    requireSessionWithCore,
    async (c) => {
      const parsed = parseProjectId(c);
      if (!parsed.ok) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        CreateProjectViewTabRequest & Record<string, unknown>
      >(c, ["name", "viewKind", "filters", "icon", "layout", "isDefault", "idempotencyKey"]);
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
      const result = await workUseCases!.createProjectViewTab(
        actorResult.actor,
        parsed.projectId,
        body,
      );
      const status = result.ok && result.data.idempotentReplay ? 200 : 201;
      return sendWorkResult(c, result, status);
    },
  );

  app.put("/api/v1/projects/:projectId/views/settings", requireSessionWithCore, async c => {
    const parsed = parseProjectId(c);
    if (!parsed.ok) return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
    const body = await parseJsonBody<SaveProjectTabsRequest & Record<string, unknown>>(c, ["expectedRevision", "scope", "layout"]);
    if (!body) return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    const auth = await resolveActorOrRespond(c, c.get("session"));
    if (!auth.ok) return auth.response;
    return sendWorkResult(c, await workUseCases!.saveProjectTabs(auth.actor, parsed.projectId, body));
  });

  app.post(
    "/api/v1/projects/:projectId/views/reorder",
    requireSessionWithCore,
    async (c) => {
      const parsed = parseProjectId(c);
      if (!parsed.ok) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        ReorderProjectViewTabsRequest & Record<string, unknown>
      >(c, ["tabIds"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.reorderProjectViewTabs(
        actorResult.actor,
        parsed.projectId,
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.patch(
    "/api/v1/projects/:projectId/views/:tabId",
    requireSessionWithCore,
    async (c) => {
      const parsed = parseProjectId(c);
      if (!parsed.ok) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        UpdateProjectViewTabRequest & Record<string, unknown>
      >(c, ["name", "viewKind", "filters", "icon", "layout", "isDefault", "expectedVersion"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.updateProjectViewTab(
        actorResult.actor,
        parsed.projectId,
        c.req.param("tabId"),
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/projects/:projectId/views/:tabId",
    requireSessionWithCore,
    async (c) => {
      const parsed = parseProjectId(c);
      if (!parsed.ok) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseOptionalJsonBody<{ expectedVersion?: number }>(c, ["expectedVersion"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const queryVersion = c.req.query("expectedVersion");
      let expectedVersion: number | undefined;
      if (queryVersion !== undefined && queryVersion !== "") {
        const parsedVersion = Number(queryVersion);
        if (!Number.isSafeInteger(parsedVersion) || parsedVersion < 1) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        expectedVersion = parsedVersion;
      } else if (body.expectedVersion !== undefined) {
        if (
          typeof body.expectedVersion !== "number" ||
          !Number.isSafeInteger(body.expectedVersion) ||
          body.expectedVersion < 1
        ) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        expectedVersion = body.expectedVersion;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.deleteProjectViewTab(
        actorResult.actor,
        parsed.projectId,
        c.req.param("tabId"),
        expectedVersion,
      );
      return sendWorkResult(c, result);
    },
  );
}
