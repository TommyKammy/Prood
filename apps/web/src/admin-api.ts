/**
 * Typed admin/bootstrap API client.
 *
 * This module is intentionally only imported from lazy view chunks. Never
 * import it from `shell.ts` or `api.ts`: keeping it out of the eager shell
 * critical path preserves the initial transfer budget.
 */
import type {
  AcceptInvitationRequest,
  AcceptInvitationResponse,
  AddWorkspaceMemberRequest,
  ApiErrorResponse,
  BootstrapAdminRequest,
  BootstrapAdminResponse,
  BootstrapStatusResponse,
  CompletePasswordResetRequest,
  CompletePasswordResetResponse,
  CreateProjectStatusRequest,
  CreateProjectStatusResponse,
  DeleteProjectStatusRequest,
  DeleteProjectStatusResponse,
  ProjectStatusResponse,
  UpdateProjectStatusRequest,
  CreateWorkspaceInvitationRequest,
  CreateWorkspaceInvitationResponse,
  CreateWorkspaceRequest,
  CreateWorkspaceResponse,
  InstanceSignupPolicyResponse,
  IssuePasswordResetTokenRequest,
  IssuePasswordResetTokenResponse,
  ProjectMemberListResponse,
  ProjectMemberResponse,
  RemoveProjectMemberResponse,
  RemoveWorkspaceMemberResponse,
  RevokeWorkspaceInvitationResponse,
  UpdateInstanceSignupPolicyRequest,
  UpdateProjectLeadRequest,
  UpdateProjectLeadResponse,
  UpdateProjectMemberRoleRequest,
  UpdateUserDisabledResponse,
  UpdateWorkspaceMemberRoleRequest,
  UpsertProjectMemberRequest,
  WorkspaceInvitationListResponse,
  WorkspaceMemberListResponse,
  WorkspaceMemberResponse,
} from "@prood/contracts";
import type { ProjectId, StatusId, UserId, WorkspaceId } from "@prood/domain";

export type AdminApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; code: string; messageKey: string };

async function request<T>(
  url: string,
  method = "GET",
  body?: unknown,
): Promise<AdminApiResult<T>> {
  if (typeof fetch === "undefined") {
    return {
      ok: false,
      status: 0,
      code: "NETWORK_ERROR",
      messageKey: "auth.networkError",
    };
  }
  try {
    const res = await fetch(url, {
      method,
      credentials: "same-origin",
      ...(body !== undefined
        ? {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }
        : {}),
    });
    const parsed = (await res.json().catch(() => null)) as
      | (T & ApiErrorResponse)
      | null;
    if (res.ok && parsed) return { ok: true, data: parsed as T };
    const err = parsed?.error;
    return {
      ok: false,
      status: res.status,
      code: typeof err?.code === "string" ? err.code : "INTERNAL_ERROR",
      messageKey:
        typeof err?.messageKey === "string"
          ? err.messageKey
          : res.status >= 500
            ? "auth.serverError"
            : "error.generic",
    };
  } catch {
    return {
      ok: false,
      status: 0,
      code: "NETWORK_ERROR",
      messageKey: "auth.networkError",
    };
  }
}

const wsPath = (workspaceId: WorkspaceId) =>
  `/api/v1/workspaces/${encodeURIComponent(workspaceId)}`;
export type ManagedApp = import("@prood/domain").BusinessApp & {
  version: number;
  lastUsedAt: string | null;
  failures24h: number;
  failedDeliveries?: number;
};

type AppGrants = Pick<ManagedApp, "projectIds" | "operations">;

export const registerBusinessApp = (workspaceId: WorkspaceId,
  body: AppGrants & Pick<ManagedApp, "displayName" | "origin" | "ownerId">) =>
  request<unknown>(`${wsPath(workspaceId)}/business-apps`, "POST", body);

export const updateBusinessAppGrants = (workspaceId: WorkspaceId, app: ManagedApp, grants: AppGrants) =>
  request<unknown>(`${wsPath(workspaceId)}/business-apps/${encodeURIComponent(app.id)}`, "PATCH",
    { ...grants, expectedVersion: app.version });

export const listBusinessApps = (workspaceId: WorkspaceId) =>
  request<{ apps: ManagedApp[]; allowHttpLocalhost?: boolean }>(`${wsPath(workspaceId)}/business-apps`);

export const changeBusinessAppOrigin = (workspaceId: WorkspaceId, app: ManagedApp, origin: string) =>
  request<unknown>(`${wsPath(workspaceId)}/business-apps/${encodeURIComponent(app.id)}`, "PATCH",
    { origin, expectedVersion: app.version });

export const retryDeliveries = (workspaceId: WorkspaceId, app: ManagedApp) =>
  request<unknown>(`${wsPath(workspaceId)}/business-apps/${encodeURIComponent(app.id)}`, "PATCH",
    { expectedVersion: app.version, retryDeliveries: true });

export const changeBusinessAppStatus = (workspaceId: WorkspaceId, app: ManagedApp, status: ManagedApp["status"]) =>
  request<unknown>(`${wsPath(workspaceId)}/business-apps/${encodeURIComponent(app.id)}`, "PATCH", {
    expectedVersion: app.version, status,
  });

const wsMemberPath = (workspaceId: WorkspaceId, userId: UserId) =>
  `${wsPath(workspaceId)}/members/${encodeURIComponent(userId)}`;
const projectPath = (projectId: ProjectId) =>
  `/api/v1/projects/${encodeURIComponent(projectId)}`;

export const getBootstrapStatus = () =>
  request<BootstrapStatusResponse>("/api/v1/bootstrap/status");

export const bootstrapAdmin = (body: BootstrapAdminRequest) =>
  request<BootstrapAdminResponse>("/api/v1/bootstrap/admin", "POST", body);

export const acceptInvitation = (body: AcceptInvitationRequest) =>
  request<AcceptInvitationResponse>(
    "/api/v1/invitations/accept",
    "POST",
    body,
  );

export const completePasswordReset = (body: CompletePasswordResetRequest) =>
  request<CompletePasswordResetResponse>(
    "/api/v1/auth/password-reset/complete",
    "POST",
    body,
  );

export const getSignupPolicy = () =>
  request<InstanceSignupPolicyResponse>(
    "/api/v1/admin/settings/signup-policy",
  );

export const updateSignupPolicy = (
  body: UpdateInstanceSignupPolicyRequest,
) =>
  request<InstanceSignupPolicyResponse>(
    "/api/v1/admin/settings/signup-policy",
    "PATCH",
    body,
  );

export const createWorkspace = (body: CreateWorkspaceRequest) =>
  request<CreateWorkspaceResponse>("/api/v1/workspaces", "POST", body);

export const listWorkspaceMembers = (workspaceId: WorkspaceId) =>
  request<WorkspaceMemberListResponse>(`${wsPath(workspaceId)}/members`);

export const addWorkspaceMember = (
  workspaceId: WorkspaceId,
  body: AddWorkspaceMemberRequest,
) =>
  request<WorkspaceMemberResponse>(
    `${wsPath(workspaceId)}/members`,
    "POST",
    body,
  );

export const updateWorkspaceMemberRole = (
  workspaceId: WorkspaceId,
  userId: UserId,
  body: UpdateWorkspaceMemberRoleRequest,
) => request<WorkspaceMemberResponse>(wsMemberPath(workspaceId, userId), "PATCH", body);

export const removeWorkspaceMember = (
  workspaceId: WorkspaceId,
  userId: UserId,
  expectedMembershipVersion: string | undefined,
) => request<RemoveWorkspaceMemberResponse>(wsMemberPath(workspaceId, userId) + "?expectedMembershipVersion=" + encodeURIComponent(expectedMembershipVersion ?? ""), "DELETE");

export const disableWorkspaceMember = (
  workspaceId: WorkspaceId,
  userId: UserId,
) =>
  request<UpdateUserDisabledResponse>(
    `${wsMemberPath(workspaceId, userId)}/disable`,
    "POST",
  );

export const enableWorkspaceMember = (
  workspaceId: WorkspaceId,
  userId: UserId,
) =>
  request<UpdateUserDisabledResponse>(
    `${wsMemberPath(workspaceId, userId)}/enable`,
    "POST",
  );

export const issuePasswordResetToken = (
  workspaceId: WorkspaceId,
  userId: UserId,
  body: IssuePasswordResetTokenRequest = {},
) =>
  request<IssuePasswordResetTokenResponse>(
    `${wsMemberPath(workspaceId, userId)}/password-reset-token`,
    "POST",
    body,
  );

export const listWorkspaceInvitations = (workspaceId: WorkspaceId) =>
  request<WorkspaceInvitationListResponse>(
    `${wsPath(workspaceId)}/invitations`,
  );

export const createWorkspaceInvitation = (
  workspaceId: WorkspaceId,
  body: CreateWorkspaceInvitationRequest,
) =>
  request<CreateWorkspaceInvitationResponse>(
    `${wsPath(workspaceId)}/invitations`,
    "POST",
    body,
  );

export const revokeWorkspaceInvitation = (
  workspaceId: WorkspaceId,
  invitationId: string,
) =>
  request<RevokeWorkspaceInvitationResponse>(
    `${wsPath(workspaceId)}/invitations/${encodeURIComponent(invitationId)}`,
    "DELETE",
  );

export const listProjectMembers = (projectId: ProjectId) =>
  request<ProjectMemberListResponse>(`${projectPath(projectId)}/members`);

export const addProjectMember = (
  projectId: ProjectId,
  body: UpsertProjectMemberRequest,
) =>
  request<ProjectMemberResponse>(
    `${projectPath(projectId)}/members`,
    "POST",
    body,
  );

export const updateProjectMemberRole = (
  projectId: ProjectId,
  userId: UserId,
  body: UpdateProjectMemberRoleRequest,
) =>
  request<ProjectMemberResponse>(
    `${projectPath(projectId)}/members/${encodeURIComponent(userId)}`,
    "PATCH",
    body,
  );

export const removeProjectMember = (
  projectId: ProjectId,
  userId: UserId,
  expectedMembershipVersion: string | undefined,
) =>
  request<RemoveProjectMemberResponse>(
    `${projectPath(projectId)}/members/${encodeURIComponent(userId)}?expectedMembershipVersion=${encodeURIComponent(expectedMembershipVersion ?? "")}`,
    "DELETE",
  );

export const updateProjectLead = (
  projectId: ProjectId,
  body: UpdateProjectLeadRequest,
) =>
  request<UpdateProjectLeadResponse>(
    `${projectPath(projectId)}/lead`,
    "PATCH",
    body,
  );

export const createProjectStatus = (
  projectId: ProjectId,
  body: CreateProjectStatusRequest,
) =>
  request<CreateProjectStatusResponse>(
    `${projectPath(projectId)}/statuses`,
    "POST",
    body,
  );

export const updateProjectStatus = (project: ProjectId, id: StatusId, body: UpdateProjectStatusRequest) =>
  request<ProjectStatusResponse>(`${projectPath(project)}/statuses/${id}`, "PATCH", body);

export const deleteProjectStatus = (project: ProjectId, id: StatusId, body: DeleteProjectStatusRequest) =>
  request<DeleteProjectStatusResponse>(`${projectPath(project)}/statuses/${id}`, "DELETE", body);
