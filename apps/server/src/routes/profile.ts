import type { Hono, MiddlewareHandler } from "hono";
import type { createWorkUseCases } from "@prood/application";
import type {
  UpdateUserOutOfOfficeRequest,
  UpdateUserProfileRequest,
} from "@prood/contracts";
import type { WorkspaceId } from "@prood/domain";
import {
  errorBody,
  parseJsonBody,
  sendWorkResult,
  type AppEnv,
  type createActorResolver,
} from "../middleware.js";

export interface ProfileRouteDeps {
  workUseCases: ReturnType<typeof createWorkUseCases> | null;
  requireSessionWithCore: MiddlewareHandler<AppEnv>;
  resolveActorOrRespond: ReturnType<typeof createActorResolver>;
}

export function registerProfileRoutes(
  app: Hono<AppEnv>,
  deps: ProfileRouteDeps,
): void {
  const { workUseCases, requireSessionWithCore, resolveActorOrRespond } = deps;

  app.get("/api/v1/me/profile", requireSessionWithCore, async (c) => {
    const actorResult = await resolveActorOrRespond(c, c.get("session"));
    if (!actorResult.ok) {
      return actorResult.response;
    }
    const rawWorkspaceId = c.req.query("workspaceId")?.trim();
    const result = await workUseCases!.getMyProfile(
      actorResult.actor,
      rawWorkspaceId ? (rawWorkspaceId as WorkspaceId) : undefined,
    );
    return sendWorkResult(c, result);
  });

  app.patch("/api/v1/me/profile", requireSessionWithCore, async (c) => {
    const body = await parseJsonBody<
      UpdateUserProfileRequest & Record<string, unknown>
    >(c, ["expectedUpdatedAt", "displayName", "title", "department", "bio", "timezone", "avatarColor"]);
    if (!body) {
      return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    }
    const actorResult = await resolveActorOrRespond(c, c.get("session"));
    if (!actorResult.ok) {
      return actorResult.response;
    }
    const rawWorkspaceId = c.req.query("workspaceId")?.trim();
    const result = await workUseCases!.updateMyProfile(
      actorResult.actor,
      body,
      rawWorkspaceId ? (rawWorkspaceId as WorkspaceId) : undefined,
    );
    return sendWorkResult(c, result);
  });

  app.put("/api/v1/me/out-of-office", requireSessionWithCore, async (c) => {
    const body = await parseJsonBody<
      UpdateUserOutOfOfficeRequest & Record<string, unknown>
    >(c, [
        "expectedUpdatedAt", "enabled", "startsAt", "endsAt", "message", "workspaceId",
        "delegateApprovalsToUserId", "revokeExistingOooDelegation",
      ]);
    if (!body) {
      return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    }
    const actorResult = await resolveActorOrRespond(c, c.get("session"));
    if (!actorResult.ok) {
      return actorResult.response;
    }
    const result = await workUseCases!.updateMyOutOfOffice(
      actorResult.actor,
      body,
    );
    return sendWorkResult(c, result);
  });
}
