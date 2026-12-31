import { checkDeployment } from "./deployment-notice.js";
import { syncBusinessClock } from "./business-clock.js";
import { refreshReplayPolicy, needsSubmissionKey, httpSubmissionKey } from "./submission-key.js";
import type {
  ApiErrorResponse,
  ApplyProjectTemplateRequest,
  ApplyProjectTemplateResponse,
  ApplyTaskTemplateRequest,
  ApplyTaskTemplateResponse,
  CloneProjectRequest,
  CloneProjectResponse,
  CreateProjectRequest,
  CreateProjectTemplateRequest,
  CreateTaskRequest,
  CreateTaskTemplateRequest,
  DeleteProjectResponse,
  DeleteProjectTemplateResponse,
  DeleteTaskTemplateResponse,
  DeleteUserFavoriteResponse,
  EnableDevProjectRequest,
  EnableDevProjectResponse,
  ProjectDevSettingsResponse,
  ProjectLifecycleRequest,
  ProjectListResponse,
  MoveSidebarProjectRequest,
  SidebarProjectOrderResponse,
  ProjectResponse,
  ProjectReusePreviewResponse,
  ProjectTemplateListResponse,
  ProjectTemplateResponse,
  ProjectTemplateVersionListResponse,
  RecordUserRecentRequest,
  TaskListResponse,
  TaskResponse,
  TaskSearchResponse,
  TaskTemplateListResponse,
  TaskTemplateResponse,
  UpdateDevProjectSettingsRequest,
  UpdateProjectRequest,
  UpdateProjectTemplateRequest,
  UpdateTaskTemplateRequest,
  UpdateWorkspaceSettingsRequest,
  UpsertUserFavoriteRequest,
  UserFavoriteListResponse,
  UserFavoriteResponse,
  UserFavoriteTargetType,
  UserRecentListResponse,
  UserRecentResponse,
  WorkspaceSearchQuery,
  WorkspaceSearchResponse,
  WorkspaceSettingsResponse,
} from "@prood/contracts";
import type {
  ProjectId,
  ProjectTemplateId,
  TaskPublicId,
  TaskTemplateId,
  WorkspaceId,
} from "@prood/domain";

export type ApiCallResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      status: number;
      code: string;
      messageKey: string;
      currentVersion?: number;
      details?: Record<string, unknown>;
    };

/**
 * Raw List filter state shared by the URL route, the filter bar, and the
 * server-side `15a` contract. Empty strings mean "no restriction".
 */
export interface TaskFilterState {
  status: string;
  section?: string;
  cycle?: string;
  triage?: string;
  assignee: string;
  source?: string;
  createdBy?: string;
  dueBucket: string;
  taskKind?: string;
  completion: "all" | "incomplete" | "completed";
  includeSubtasks: boolean;
  asOfDate: string;
  cf?: string[];
}

async function req<T>(
  url: string,
  method = "GET",
  body?: unknown,
  idempotencyKey?: string,
): Promise<ApiCallResult<T>> {
  if (method !== "POST" || !needsSubmissionKey(url) || idempotencyKey !== undefined ||
      (body && typeof body === "object" && "idempotencyKey" in body && body.idempotencyKey !== undefined)) {
    return send<T>(url, method, body, idempotencyKey);
  }
  const submission = httpSubmissionKey(url, body);
  const result = await send<T>(url, method, body, submission.key);
  submission.settle(result);
  return result;
}

async function send<T>(url: string, method: string, body?: unknown, idempotencyKey?: string): Promise<ApiCallResult<T>> {
  if (typeof fetch === "undefined") {
    return { ok: false, status: 0, code: "NETWORK_ERROR", messageKey: "auth.networkError" };
  }
  try {
    const res = await fetch(url, {
      method,
      credentials: "same-origin",
      ...(body !== undefined || idempotencyKey !== undefined
        ? {
            headers: {
              "Content-Type": "application/json",
              ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
            },
            body: JSON.stringify(body),
          }
        : {}),
    });
    syncBusinessClock(res);
    checkDeployment(res);
    const parsed = (await res.json().catch(() => null)) as (T & ApiErrorResponse) | null;
    if (res.ok && parsed) return { ok: true, data: parsed as T };
    const err = parsed?.error;
    await refreshReplayPolicy(err?.code);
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
      ...(err?.details ? { details: err.details } : {}),
      ...(typeof err?.currentVersion === "number"
        ? { currentVersion: err.currentVersion }
        : {}),
    };
  } catch {
    return { ok: false, status: 0, code: "NETWORK_ERROR", messageKey: "auth.networkError" };
  }
}

export const listProjects = (
  wsId: WorkspaceId,
  options?: { includeArchived?: boolean; includeDeleted?: boolean },
) => {
  const q = new URLSearchParams();
  if (options?.includeArchived) q.set("includeArchived", "true");
  if (options?.includeDeleted) q.set("includeDeleted", "true");
  const query = q.toString();
  return req<ProjectListResponse>(
    `/api/v1/workspaces/${wsId}/projects${query ? `?${query}` : ""}`,
  );
};

export const moveSidebarProject = (
  wsId: WorkspaceId,
  body: MoveSidebarProjectRequest,
) => req<SidebarProjectOrderResponse>(
  `/api/v1/workspaces/${wsId}/me/sidebar-project-order`,
  "POST",
  body,
);

export const createProject = (wsId: WorkspaceId, body: CreateProjectRequest) =>
  req<ProjectResponse>(`/api/v1/workspaces/${wsId}/projects`, "POST", body);

export const updateProject = (prjId: ProjectId, body: UpdateProjectRequest) =>
  req<ProjectResponse>(`/api/v1/projects/${prjId}`, "PATCH", body);

export const archiveProject = (
  prjId: ProjectId,
  body?: ProjectLifecycleRequest,
) => req<ProjectResponse>(`/api/v1/projects/${prjId}/archive`, "POST", body);

export const restoreProject = (
  prjId: ProjectId,
  body?: ProjectLifecycleRequest,
) => req<ProjectResponse>(`/api/v1/projects/${prjId}/restore`, "POST", body);

export const deleteProject = (
  prjId: ProjectId,
  body?: ProjectLifecycleRequest,
) =>
  req<DeleteProjectResponse>(
    `/api/v1/projects/${prjId}`,
    "DELETE",
    body,
  );

export const previewCloneProject = (prjId: ProjectId) =>
  req<ProjectReusePreviewResponse>(`/api/v1/projects/${prjId}/clone-preview`);

export const previewProjectTemplate = (prjId: ProjectId) =>
  req<ProjectReusePreviewResponse>(`/api/v1/projects/${prjId}/template-preview`);

export const cloneProject = (prjId: ProjectId, body?: CloneProjectRequest) =>
  req<CloneProjectResponse>(`/api/v1/projects/${prjId}/clone`, "POST", body ?? {});

export const listUserFavorites = (wsId: WorkspaceId) =>
  req<UserFavoriteListResponse>(`/api/v1/workspaces/${wsId}/me/favorites`);

export const addUserFavorite = (
  wsId: WorkspaceId,
  body: UpsertUserFavoriteRequest,
) =>
  req<UserFavoriteResponse>(
    `/api/v1/workspaces/${wsId}/me/favorites`,
    "PUT",
    body,
  );

export const removeUserFavorite = (
  wsId: WorkspaceId,
  targetType: UserFavoriteTargetType,
  targetId: ProjectId | TaskPublicId,
) =>
  req<DeleteUserFavoriteResponse>(
    `/api/v1/workspaces/${wsId}/me/favorites/${targetType}/${targetId}`,
    "DELETE",
  );

export const listUserRecents = (wsId: WorkspaceId, limit = 15) =>
  req<UserRecentListResponse>(
    `/api/v1/workspaces/${wsId}/me/recents?limit=${encodeURIComponent(String(limit))}`,
  );

export const recordUserRecent = (
  wsId: WorkspaceId,
  body: RecordUserRecentRequest,
) =>
  req<UserRecentResponse>(
    `/api/v1/workspaces/${wsId}/me/recents`,
    "POST",
    body,
  );

export const listProjectTasks = (
  prjId: ProjectId,
  filter?: TaskFilterState,
) => {
  const q = new URLSearchParams();
  if (filter) {
    if (filter.status !== "") q.set("status", filter.status);
    if (filter.section) q.set("section", filter.section);
    if (filter.cycle) q.set("cycle", filter.cycle);
    if (filter.triage) q.set("triage", filter.triage);
    if (filter.assignee !== "") q.set("assignee", filter.assignee);
    if (filter.source) q.set("source", filter.source);
    if (filter.createdBy) q.set("createdBy", filter.createdBy);
    if (filter.dueBucket !== "") q.set("dueBucket", filter.dueBucket);
    if (filter.taskKind) q.set("taskKind", filter.taskKind);
    if (filter.completion !== "all") q.set("completion", filter.completion);
    if (!filter.includeSubtasks) q.set("includeSubtasks", "false");
    if (filter.asOfDate !== "") q.set("asOfDate", filter.asOfDate);
    if (filter.cf && filter.cf.length > 0) {
      for (const token of filter.cf) {
        if (token) q.append("cf", token);
      }
    }
  }
  const query = q.toString();
  return req<TaskListResponse>(
    `/api/v1/projects/${prjId}/tasks${query ? `?${query}` : ""}`,
  );
};

export const createTask = (prjId: ProjectId, body: CreateTaskRequest) =>
  req<TaskResponse>(`/api/v1/projects/${prjId}/tasks`, "POST", body);

export function searchTasks(
  wsId: WorkspaceId,
  input: { query: string; projectId?: ProjectId; limit?: number },
): Promise<ApiCallResult<TaskSearchResponse>> {
  const q = new URLSearchParams({ q: input.query });
  if (input.projectId) q.set("projectId", input.projectId);
  if (input.limit !== undefined) q.set("limit", String(input.limit));
  return req<TaskSearchResponse>(`/api/v1/workspaces/${wsId}/tasks/search?${q.toString()}`);
}

export function searchWorkspace(
  wsId: WorkspaceId,
  input: WorkspaceSearchQuery,
): Promise<ApiCallResult<WorkspaceSearchResponse>> {
  const q = new URLSearchParams({ q: input.query });
  for (const key of ["source", "assignee", "completion", "due", "offset"] as const) {
    if (input[key]) q.set(key, String(input[key]));
  }
  if (input.types && input.types.length > 0) q.set("types", input.types.join(","));
  if (input.projectId !== undefined) q.set("projectId", input.projectId ?? "workspace");
  if (input.limit !== undefined) q.set("limit", String(input.limit));
  if (input.cfFilters && input.cfFilters.length > 0) {
    q.set("cfFilters", JSON.stringify(input.cfFilters));
  }
  return req<WorkspaceSearchResponse>(
    `/api/v1/workspaces/${wsId}/search?${q.toString()}`,
  );
}

export const getWorkspaceSettings = (wsId: WorkspaceId) =>
  req<WorkspaceSettingsResponse>(`/api/v1/workspaces/${wsId}/settings`);

export const updateWorkspaceSettings = (
  wsId: WorkspaceId,
  body: UpdateWorkspaceSettingsRequest,
) => req<WorkspaceSettingsResponse>(`/api/v1/workspaces/${wsId}/settings`, "PATCH", body);

export const getProjectDevSettings = (prjId: ProjectId) =>
  req<ProjectDevSettingsResponse>(`/api/v1/projects/${prjId}/dev-settings`);

export const enableDevProject = (prjId: ProjectId, body: EnableDevProjectRequest) =>
  req<EnableDevProjectResponse>(`/api/v1/projects/${prjId}/dev-settings/enable`, "POST", body);

export const updateDevProjectSettings = (
  prjId: ProjectId,
  body: UpdateDevProjectSettingsRequest,
) => req<ProjectDevSettingsResponse>(`/api/v1/projects/${prjId}/dev-settings`, "PATCH", body);

export const listTaskTemplates = (wsId: WorkspaceId, projectId?: ProjectId) => {
  const qs = projectId ? `?projectId=${encodeURIComponent(projectId)}` : "";
  return req<TaskTemplateListResponse>(
    `/api/v1/workspaces/${wsId}/task-templates${qs}`,
  );
};

export const createTaskTemplate = (
  wsId: WorkspaceId,
  body: CreateTaskTemplateRequest,
) =>
  req<TaskTemplateResponse>(
    `/api/v1/workspaces/${wsId}/task-templates`,
    "POST",
    body,
  );

export const updateTaskTemplate = (
  tplId: TaskTemplateId,
  body: UpdateTaskTemplateRequest,
) => req<TaskTemplateResponse>(`/api/v1/task-templates/${tplId}`, "PATCH", body);

export const deleteTaskTemplate = (
  tplId: TaskTemplateId,
  expectedVersion?: number,
) =>
  req<DeleteTaskTemplateResponse>(
    `/api/v1/task-templates/${tplId}`,
    "DELETE",
    expectedVersion !== undefined ? { expectedVersion } : undefined,
  );

export const applyTaskTemplate = (
  prjId: ProjectId,
  tplId: TaskTemplateId,
  body: ApplyTaskTemplateRequest,
) =>
  req<ApplyTaskTemplateResponse>(
    `/api/v1/projects/${prjId}/task-templates/${tplId}/apply`,
    "POST",
    body,
  );

export const listProjectTemplates = (wsId: WorkspaceId) =>
  req<ProjectTemplateListResponse>(
    `/api/v1/workspaces/${wsId}/project-templates`,
  );

export const createProjectTemplate = (
  wsId: WorkspaceId,
  body: CreateProjectTemplateRequest,
) =>
  req<ProjectTemplateResponse>(
    `/api/v1/workspaces/${wsId}/project-templates`,
    "POST",
    body,
  );

export const listProjectTemplateVersions = (tplId: ProjectTemplateId) =>
  req<ProjectTemplateVersionListResponse>(
    `/api/v1/project-templates/${tplId}/versions`,
  );

export const updateProjectTemplate = (
  tplId: ProjectTemplateId,
  body: UpdateProjectTemplateRequest,
) =>
  req<ProjectTemplateResponse>(
    `/api/v1/project-templates/${tplId}`,
    "PATCH",
    body,
  );

export const deleteProjectTemplate = (
  tplId: ProjectTemplateId,
  expectedVersion?: number,
) =>
  req<DeleteProjectTemplateResponse>(
    `/api/v1/project-templates/${tplId}`,
    "DELETE",
    expectedVersion !== undefined ? { expectedVersion } : undefined,
  );

export const applyProjectTemplate = (
  wsId: WorkspaceId,
  tplId: ProjectTemplateId,
  body: ApplyProjectTemplateRequest,
) =>
  req<ApplyProjectTemplateResponse>(
    `/api/v1/workspaces/${wsId}/project-templates/${tplId}/apply`,
    "POST",
    body,
  );

/** Low-level JSON request helper reused by lazily loaded task chunks. */
export { req as apiRequest };

export interface WorkerInboxItem {
  taskId: string;
  review: boolean;
  attention: string | null;
}
export interface WorkerDetail {
  canEdit: boolean;
  needsPerson: boolean;
  taskVersion: number;
  duties: { id: string; name: string; worker: string }[];
  current: null | {
    assignmentId: string;
    claimId: string | null;
    state: "pending" | "working" | "waiting" | "review" | "returned";
    worker: string;
    duty: string;
    reason: string | null;
    attention: string | null;
    expiresAt: string | null;
    reviewAt: string | null;
    answer: string | null;
    revisionReason: string | null;
    releaseNote: string | null;
  };
  items: {
    assignmentId: string;
    summary: string;
    changed: boolean;
    baseVersion: number;
    submittedAt: string;
    returnReason: string | null;
    links: string[];
    artifacts: {
      url: string;
      version: string;
      sha256: string;
      acceptance: null | { version: string; versionMatches: boolean; acceptedAt: string };
    }[];
  }[];
}
export const workerInbox = (ws: string, project: string) =>
  req<{ items: WorkerInboxItem[] }>("/api/v1/workspaces/" + ws + "/projects/" + project + "/worker-inbox");
const workerPath = (ws: string, id: string) => "/api/v1/workspaces/" + ws + "/tasks/" + id + "/worker";
export const taskWorker = (ws: string, id: string) => req<WorkerDetail>(workerPath(ws, id));
export const changeTaskWorker = (ws: string, id: string, body: object) =>
  req<{ assignmentId: string; state: string }>(workerPath(ws, id), "POST", body);
