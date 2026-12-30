import type { Hono, MiddlewareHandler } from "hono";
import {
  createDisabledAuditBackpressureStatus,
  type AuditBackpressureGuard,
  type AuthPort,
  type AuthProfile,
  type Clock,
  type createWorkUseCases,
} from "@prood/application";
import type {
  AcceptInvitationRequest,
  AddWorkspaceMemberRequest,
  BootstrapAdminRequest,
  CompletePasswordResetRequest,
  CreateProjectStatusRequest,
  CreateWorkspaceInvitationRequest,
  CreateWorkspaceRequest,
  IssuePasswordResetTokenRequest,
  UpdateInstanceSignupPolicyRequest,
  UpdateProjectLeadRequest,
  UpdateProjectMemberRoleRequest,
  UpdateWorkspaceMemberRoleRequest,
  UpsertProjectMemberRequest,
} from "@prood/contracts";
import {
  isValidEntityId,
  type InvitationId,
  type UserId,
} from "@prood/domain";
import {
  errorBody,
  parseJsonBody,
  parseOptionalJsonBody,
  sendWorkResult,
  type AppContext,
  type AppEnv,
  type AuthFailureRecorder,
  type IdentityUseCases,
  type createActorResolver,
  checkInputFields,
  requireNoInputFields,
} from "../middleware.js";

export interface AdminRouteDeps {
  workUseCases: ReturnType<typeof createWorkUseCases> | null;
  identityUseCases: IdentityUseCases | null;
  auth: AuthPort;
  clock?: Clock;
  auditBackpressure?: AuditBackpressureGuard;
  authProfile?: AuthProfile;
  recordAuthFailure?: AuthFailureRecorder;
  requireSessionWithCore: MiddlewareHandler<AppEnv>;
  resolveActorOrRespond: ReturnType<typeof createActorResolver>;
}

export function registerAdminRoutes(
  app: Hono<AppEnv>,
  deps: AdminRouteDeps,
): void {
  const {
    workUseCases,
    identityUseCases,
    auth,
    requireSessionWithCore,
    resolveActorOrRespond,
  } = deps;
  const authProfile: AuthProfile = deps.authProfile ?? "standalone";

  function noStore(c: AppContext): void {
    c.header("Cache-Control", "no-store");
  }

  function unavailable(c: AppContext): Response {
    noStore(c);
    return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
  }

  app.get(
    "/api/v1/workspaces/:workspaceId/business-apps",
    requireSessionWithCore,
    async (c) => {
      noStore(c);
      if (!workUseCases) return unavailable(c);
      const id = c.req.param("workspaceId");
      if (!isValidEntityId("wks", id)) return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const result = await workUseCases.manageBusinessApps(actor.actor, id, {
        kind: "list",
      });
      return sendWorkResult(c, result, 200);
    },
  );

  app.post(
    "/api/v1/workspaces/:workspaceId/business-apps",
    requireSessionWithCore,
    async (c) => {
      noStore(c);
      if (!workUseCases) return unavailable(c);
      const id = c.req.param("workspaceId");
      if (!isValidEntityId("wks", id)) return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      const input = await parseJsonBody<Record<string, unknown>>(c, ["displayName", "origin", "ownerId", "projectIds", "operations"]);
      if (!input) return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const result = await workUseCases.manageBusinessApps(actor.actor, id, {
        kind: "create", input,
      });
      return sendWorkResult(c, result, 201);
    },
  );

  app.patch(
    "/api/v1/workspaces/:workspaceId/business-apps/:appId",
    requireSessionWithCore,
    async (c) => {
      noStore(c);
      if (!workUseCases) return unavailable(c);
      const id = c.req.param("workspaceId");
      if (!isValidEntityId("wks", id)) return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      const input = await parseJsonBody<Record<string, unknown>>(c, ["expectedVersion", "status", "projectIds", "operations", "origin", "retryDeliveries"]);
      if (!input) return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      const actor = await resolveActorOrRespond(c, c.get("session"));
      if (!actor.ok) return actor.response;
      const result = await workUseCases.manageBusinessApps(actor.actor, id, {
        kind: "update", input, id: c.req.param("appId"),
      });
      return sendWorkResult(c, result, 200);
    },
  );

  app.get("/api/v1/bootstrap/status", async (c) => {
    noStore(c);
    if (!workUseCases) {
      return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
    }
    const status = await workUseCases.getBootstrapStatus();
    return c.json(status, 200);
  });

  app.post("/api/v1/bootstrap/admin", async (c) => {
    noStore(c);
    if (authProfile === "enterprise") {
      await deps.recordAuthFailure?.(
        c.req.path,
        "LOCAL_SIGNUP_DISABLED_IN_ENTERPRISE",
      );
      return c.json(errorBody("FORBIDDEN", "error.enterpriseAuthOnly"), 403);
    }
    if (!workUseCases) {
      return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
    }
    checkInputFields(new URL(c.req.url).searchParams.keys(), []);
    const body = await parseJsonBody<
      BootstrapAdminRequest & Record<string, unknown>
    >(c, ["token", "email", "displayName", "password"]);
    if (!body) {
      return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    }
    const result = await workUseCases.bootstrapInitialAdmin(body, auth);
    return sendWorkResult(c, result, 201);
  });

  app.post("/api/v1/invitations/accept", async (c) => {
    noStore(c);
    if (!workUseCases) {
      return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
    }
    checkInputFields(new URL(c.req.url).searchParams.keys(), []);
    const body = await parseJsonBody<
      AcceptInvitationRequest & Record<string, unknown>
    >(c, ["token", "displayName", "password"]);
    if (!body) {
      return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    }
    const requestInput: AcceptInvitationRequest = {
      token: body.token,
      ...(body.displayName !== undefined
        ? { displayName: body.displayName }
        : {}),
      ...(body.password !== undefined ? { password: body.password } : {}),
    };
    const session = await auth.getSession(c.req.raw.headers);
    if (session) {
      if (!identityUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const actorResult = await resolveActorOrRespond(c, session);
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases.acceptInvitation(
        { ...requestInput, existingActor: actorResult.actor },
        auth,
      );
      return sendWorkResult(c, result, 201);
    }
    if (authProfile === "enterprise") {
      await deps.recordAuthFailure?.(
        c.req.path,
        "LOCAL_SIGNUP_DISABLED_IN_ENTERPRISE",
      );
      return c.json(errorBody("FORBIDDEN", "error.enterpriseAuthOnly"), 403);
    }
    const result = await workUseCases.acceptInvitation(requestInput, auth);
    return sendWorkResult(c, result, 201);
  });

  app.post("/api/v1/auth/password-reset/complete", async (c) => {
    noStore(c);
    if (authProfile === "enterprise") {
      await deps.recordAuthFailure?.(
        c.req.path,
        "LOCAL_SIGNIN_DISABLED_IN_ENTERPRISE",
      );
      return c.json(errorBody("FORBIDDEN", "error.enterpriseAuthOnly"), 403);
    }
    if (!workUseCases) {
      return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
    }
    const body = await parseJsonBody<
      CompletePasswordResetRequest & Record<string, unknown>
    >(c, ["token", "newPassword"]);
    if (!body) {
      return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    }
    const result = await workUseCases.completePasswordReset(body, auth);
    return sendWorkResult(c, result);
  });

  app.get(
    "/api/v1/admin/settings/signup-policy",
    requireSessionWithCore,
    async (c) => {
      noStore(c);
      if (!workUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases.getInstanceSignupPolicy(
        actorResult.actor,
      );
      return sendWorkResult(c, result);
    },
  );

  app.patch(
    "/api/v1/admin/settings/signup-policy",
    requireSessionWithCore,
    async (c) => {
      noStore(c);
      if (!workUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const body = await parseJsonBody<
        UpdateInstanceSignupPolicyRequest & Record<string, unknown>
      >(c, ["expectedUpdatedAt", "signupMode", "allowedDomains"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases.updateInstanceSignupPolicy(
        actorResult.actor,
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/admin/accesskit/status",
    requireSessionWithCore,
    async (c) => {
      noStore(c);
      if (!workUseCases) {
        return unavailable(c);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases.getAccessKitStatus(actorResult.actor);
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/workspaces",
    requireSessionWithCore,
    async (c) => {
      noStore(c);
      if (!workUseCases) {
        return c.json(errorBody("INTERNAL_ERROR", "error.generic"), 500);
      }
      const body = await parseJsonBody<
        CreateWorkspaceRequest & Record<string, unknown>
      >(c, ["name", "slug", "defaultLocale", "timezone"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases.createWorkspace(
        actorResult.actor,
        body,
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/members",
    requireSessionWithCore,
    async (c) => {
      noStore(c);
      if (!workUseCases) {
        return unavailable(c);
      }
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases.listWorkspaceMembers(
        actorResult.actor,
        workspaceId,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/workspaces/:workspaceId/members",
    requireSessionWithCore,
    async (c) => {
      noStore(c);
      if (!workUseCases) {
        return unavailable(c);
      }
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        AddWorkspaceMemberRequest & Record<string, unknown>
      >(c, ["userId", "email", "role"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases.addWorkspaceMember(
        actorResult.actor,
        workspaceId,
        body,
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.patch(
    "/api/v1/workspaces/:workspaceId/members/:userId",
    requireSessionWithCore,
    async (c) => {
      noStore(c);
      if (!workUseCases) {
        return unavailable(c);
      }
      const workspaceId = c.req.param("workspaceId");
      const userId = c.req.param("userId");
      if (
        !isValidEntityId("wks", workspaceId) ||
        !isValidEntityId("usr", userId)
      ) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        UpdateWorkspaceMemberRoleRequest & Record<string, unknown>
      >(c, ["role", "expectedMembershipVersion"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases.updateWorkspaceMemberRole(
        actorResult.actor,
        workspaceId,
        userId as UserId,
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/workspaces/:workspaceId/members/:userId",
    requireSessionWithCore,
    requireNoInputFields,
    async (c) => {
      noStore(c);
      if (!workUseCases) {
        return unavailable(c);
      }
      const workspaceId = c.req.param("workspaceId");
      const userId = c.req.param("userId");
      if (
        !isValidEntityId("wks", workspaceId) ||
        !isValidEntityId("usr", userId)
      ) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases.removeWorkspaceMember(
        actorResult.actor,
        workspaceId,
        userId as UserId,
        c.req.query("expectedMembershipVersion"),
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/workspaces/:workspaceId/members/:userId/disable",
    requireSessionWithCore,
    requireNoInputFields,
    async (c) => {
      noStore(c);
      if (!workUseCases) {
        return unavailable(c);
      }
      const workspaceId = c.req.param("workspaceId");
      const userId = c.req.param("userId");
      if (
        !isValidEntityId("wks", workspaceId) ||
        !isValidEntityId("usr", userId)
      ) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases.setUserDisabled(
        actorResult.actor,
        workspaceId,
        userId as UserId,
        true,
        auth,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/workspaces/:workspaceId/members/:userId/enable",
    requireSessionWithCore,
    requireNoInputFields,
    async (c) => {
      noStore(c);
      if (!workUseCases) {
        return unavailable(c);
      }
      const workspaceId = c.req.param("workspaceId");
      const userId = c.req.param("userId");
      if (
        !isValidEntityId("wks", workspaceId) ||
        !isValidEntityId("usr", userId)
      ) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases.setUserDisabled(
        actorResult.actor,
        workspaceId,
        userId as UserId,
        false,
        auth,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/workspaces/:workspaceId/members/:userId/password-reset-token",
    requireSessionWithCore,
    async (c) => {
      noStore(c);
      if (authProfile === "enterprise") {
        await deps.recordAuthFailure?.(
          c.req.path,
          "PASSWORD_RESET_DISABLED_IN_ENTERPRISE",
        );
        return c.json(errorBody("FORBIDDEN", "error.enterpriseAuthOnly"), 403);
      }
      if (!workUseCases) {
        return unavailable(c);
      }
      const workspaceId = c.req.param("workspaceId");
      const userId = c.req.param("userId");
      if (
        !isValidEntityId("wks", workspaceId) ||
        !isValidEntityId("usr", userId)
      ) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseOptionalJsonBody<
        IssuePasswordResetTokenRequest & Record<string, unknown>
      >(c, ["ttlMinutes"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases.issuePasswordResetToken(
        actorResult.actor,
        workspaceId,
        userId as UserId,
        body,
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/invitations",
    requireSessionWithCore,
    async (c) => {
      noStore(c);
      if (!workUseCases) {
        return unavailable(c);
      }
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases.listWorkspaceInvitations(
        actorResult.actor,
        workspaceId,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/workspaces/:workspaceId/invitations",
    requireSessionWithCore,
    async (c) => {
      noStore(c);
      if (!workUseCases) {
        return unavailable(c);
      }
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        CreateWorkspaceInvitationRequest & Record<string, unknown>
      >(c, ["email", "role", "ttlHours"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases.createWorkspaceInvitation(
        actorResult.actor,
        workspaceId,
        body,
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.delete(
    "/api/v1/workspaces/:workspaceId/invitations/:invitationId",
    requireSessionWithCore,
    requireNoInputFields,
    async (c) => {
      noStore(c);
      if (!workUseCases) {
        return unavailable(c);
      }
      const workspaceId = c.req.param("workspaceId");
      const invitationId = c.req.param("invitationId");
      if (
        !isValidEntityId("wks", workspaceId) ||
        !isValidEntityId("inv", invitationId)
      ) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases.revokeWorkspaceInvitation(
        actorResult.actor,
        workspaceId,
        invitationId as InvitationId,
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/projects/:projectId/members",
    requireSessionWithCore,
    async (c) => {
      noStore(c);
      if (!workUseCases) {
        return unavailable(c);
      }
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases.listProjectMembers(
        actorResult.actor,
        projectId,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/members",
    requireSessionWithCore,
    async (c) => {
      noStore(c);
      if (!workUseCases) {
        return unavailable(c);
      }
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        UpsertProjectMemberRequest & Record<string, unknown>
      >(c, ["userId", "role"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases.upsertProjectMember(
        actorResult.actor,
        projectId,
        body,
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.patch(
    "/api/v1/projects/:projectId/members/:userId",
    requireSessionWithCore,
    async (c) => {
      noStore(c);
      if (!workUseCases) {
        return unavailable(c);
      }
      const projectId = c.req.param("projectId");
      const userId = c.req.param("userId");
      if (
        !isValidEntityId("prj", projectId) ||
        !isValidEntityId("usr", userId)
      ) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        UpdateProjectMemberRoleRequest & Record<string, unknown>
      >(c, ["role", "expectedMembershipVersion"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases.updateProjectMemberRole(
        actorResult.actor,
        projectId,
        userId as UserId,
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/projects/:projectId/members/:userId",
    requireSessionWithCore,
    requireNoInputFields,
    async (c) => {
      noStore(c);
      if (!workUseCases) {
        return unavailable(c);
      }
      const projectId = c.req.param("projectId");
      const userId = c.req.param("userId");
      if (
        !isValidEntityId("prj", projectId) ||
        !isValidEntityId("usr", userId)
      ) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases.removeProjectMember(
        actorResult.actor,
        projectId,
        userId as UserId,
        c.req.query("expectedMembershipVersion"),
      );
      return sendWorkResult(c, result);
    },
  );

  app.patch(
    "/api/v1/projects/:projectId/lead",
    requireSessionWithCore,
    async (c) => {
      noStore(c);
      if (!workUseCases) {
        return unavailable(c);
      }
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        UpdateProjectLeadRequest & Record<string, unknown>
      >(c, ["leadId", "expectedRevision"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases.updateProjectLead(
        actorResult.actor,
        projectId,
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/statuses",
    requireSessionWithCore,
    async (c) => {
      noStore(c);
      if (!workUseCases) {
        return unavailable(c);
      }
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        CreateProjectStatusRequest & Record<string, unknown>
      >(c, ["expectedFieldId", "color", "name", "category", "position"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases.createProjectStatus(
        actorResult.actor,
        projectId,
        body,
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.get(
    "/api/v1/admin/audit-backpressure",
    requireSessionWithCore,
    async (c) => {
      noStore(c);
      if (!identityUseCases) {
        return unavailable(c);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const profile = await identityUseCases.getCurrentUserProfile(
        c.get("session"),
      );
      if (!profile.user.isInstanceAdmin) {
        return c.json(errorBody("FORBIDDEN", "error.forbidden"), 403);
      }
      if (!deps.auditBackpressure) {
        const nowIso = (deps.clock?.now() ?? new Date()).toISOString();
        return c.json(createDisabledAuditBackpressureStatus(nowIso), 200);
      }
      const status = await deps.auditBackpressure.getStatus({
        bypassCache: true,
      });
      return c.json(status, 200);
    },
  );
}
