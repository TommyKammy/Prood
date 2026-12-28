import type { Hono, MiddlewareHandler } from "hono";
import type { createWorkUseCases } from "@prood/application";
import type {
  RecordEmailBounceRequest,
  UpdateNotificationPreferencesRequest,
} from "@prood/contracts";
import { isValidEntityId, type WorkspaceId } from "@prood/domain";
import {
  errorBody,
  parseJsonBody,
  sendWorkResult,
  type AppEnv,
  type createActorResolver,
} from "../middleware.js";

export interface NotificationRouteDeps {
  workUseCases: ReturnType<typeof createWorkUseCases> | null;
  requireSessionWithCore: MiddlewareHandler<AppEnv>;
  resolveActorOrRespond: ReturnType<typeof createActorResolver>;
  rateLimit?: MiddlewareHandler<AppEnv>;
}

export function registerNotificationRoutes(
  app: Hono<AppEnv>,
  deps: NotificationRouteDeps,
): void {
  const { workUseCases, requireSessionWithCore, resolveActorOrRespond } = deps;
  const applyRateLimit: MiddlewareHandler<AppEnv> =
    deps.rateLimit ?? (async (_c, next) => next());

  function parseWorkspaceId(c: { req: { param: (name: string) => string } }):
    | { ok: true; workspaceId: WorkspaceId }
    | { ok: false } {
    const workspaceId = c.req.param("workspaceId");
    if (!isValidEntityId("wks", workspaceId)) {
      return { ok: false };
    }
    return { ok: true, workspaceId };
  }

  app.get(
    "/api/v1/workspaces/:workspaceId/notifications/preferences",
    requireSessionWithCore,
    async (c) => {
      if (!workUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsed = parseWorkspaceId(c);
      if (!parsed.ok) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const result = await workUseCases.getNotificationPreferences(
        actor.actor,
        parsed.workspaceId,
      );
      return sendWorkResult(c, result);
    },
  );

  app.patch(
    "/api/v1/workspaces/:workspaceId/notifications/preferences",
    requireSessionWithCore,
    applyRateLimit,
    async (c) => {
      if (!workUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsed = parseWorkspaceId(c);
      if (!parsed.ok) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        UpdateNotificationPreferencesRequest & Record<string, unknown>
      >(c, ["expectedUpdatedAt", "deliveryMode", "digestHour", "contentPolicy", "enabledKinds", "inAppKinds", "deliveryStopped"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const result = await workUseCases.updateNotificationPreferences(
        actor.actor,
        parsed.workspaceId,
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/notifications/deliveries",
    requireSessionWithCore,
    async (c) => {
      if (!workUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsed = parseWorkspaceId(c);
      if (!parsed.ok) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const rawLimit = c.req.query("limit");
      let limit = 50;
      if (rawLimit !== undefined) {
        const parsedLimit = Number(rawLimit);
        if (
          !Number.isInteger(parsedLimit) ||
          parsedLimit < 1 ||
          parsedLimit > 200
        ) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        limit = parsedLimit;
      }
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const result = await workUseCases.listMyEmailDeliveries(
        actor.actor,
        parsed.workspaceId,
        limit,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/workspaces/:workspaceId/notifications/bounces",
    requireSessionWithCore,
    applyRateLimit,
    async (c) => {
      if (!workUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const parsed = parseWorkspaceId(c);
      if (!parsed.ok) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        RecordEmailBounceRequest & Record<string, unknown>
      >(c, ["userId", "reason", "permanent", "reset"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const result = await workUseCases.recordEmailBounce(
        actor.actor,
        parsed.workspaceId,
        body,
      );
      return sendWorkResult(c, result);
    },
  );
}
