import type {
  ApiErrorResponse,
  CreateProjectRequest,
  CreateTaskRequest,
  EnableDevProjectRequest,
  EnableDevProjectResponse,
  ProjectDevSettingsResponse,
  ProjectListResponse,
  ProjectResponse,
  TaskListResponse,
  TaskResponse,
  TaskSearchResponse,
  UpdateDevProjectSettingsRequest,
  UpdateWorkspaceSettingsRequest,
  WorkspaceSearchEntityType,
  WorkspaceSearchResponse,
  WorkspaceSettingsResponse,
} from "@prood/contracts";
import type { ProjectId, WorkspaceId } from "@prood/domain";

export type ApiCallResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      status: number;
      code: string;
      messageKey: string;
      currentVersion?: number;
    };

/**
 * Raw List filter state shared by the URL route, the filter bar, and the
 * server-side `15a` contract. Empty strings mean "no restriction".
 */
export interface TaskFilterState {
  status: string;
  section?: string;
  assignee: string;
  createdBy?: string;
  dueBucket: string;
  taskKind?: string;
  completion: "all" | "incomplete" | "completed";
  includeSubtasks: boolean;
  asOfDate: string;
}

async function req<T>(
  url: string,
  method = "GET",
  body?: unknown,
): Promise<ApiCallResult<T>> {
  if (typeof fetch === "undefined") {
    return { ok: false, status: 0, code: "NETWORK_ERROR", messageKey: "auth.networkError" };
  }
  try {
    const res = await fetch(url, {
      method,
      credentials: "same-origin",
      ...(body !== undefined
        ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
        : {}),
    });
    const parsed = (await res.json().catch(() => null)) as (T & ApiErrorResponse) | null;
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
      ...(typeof err?.currentVersion === "number"
        ? { currentVersion: err.currentVersion }
        : {}),
    };
  } catch {
    return { ok: false, status: 0, code: "NETWORK_ERROR", messageKey: "auth.networkError" };
  }
}

export const listProjects = (wsId: WorkspaceId) =>
  req<ProjectListResponse>(`/api/v1/workspaces/${wsId}/projects`);

export const createProject = (wsId: WorkspaceId, body: CreateProjectRequest) =>
  req<ProjectResponse>(`/api/v1/workspaces/${wsId}/projects`, "POST", body);

export const listProjectTasks = (
  prjId: ProjectId,
  filter?: TaskFilterState,
) => {
  const q = new URLSearchParams();
  if (filter) {
    if (filter.status !== "") q.set("status", filter.status);
    if (filter.section) q.set("section", filter.section);
    if (filter.assignee !== "") q.set("assignee", filter.assignee);
    if (filter.createdBy) q.set("createdBy", filter.createdBy);
    if (filter.dueBucket !== "") q.set("dueBucket", filter.dueBucket);
    if (filter.taskKind) q.set("taskKind", filter.taskKind);
    if (filter.completion !== "all") q.set("completion", filter.completion);
    if (!filter.includeSubtasks) q.set("includeSubtasks", "false");
    if (filter.asOfDate !== "") q.set("asOfDate", filter.asOfDate);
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
  input: {
    query: string;
    types?: WorkspaceSearchEntityType[];
    projectId?: ProjectId;
    limit?: number;
  },
): Promise<ApiCallResult<WorkspaceSearchResponse>> {
  const q = new URLSearchParams({ q: input.query });
  if (input.types && input.types.length > 0) q.set("types", input.types.join(","));
  if (input.projectId) q.set("projectId", input.projectId);
  if (input.limit !== undefined) q.set("limit", String(input.limit));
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

/** Low-level JSON request helper reused by lazily loaded task chunks. */
export { req as apiRequest };
