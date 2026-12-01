import type {
  CopyTaskRequest,
  DeleteTaskResponse,
  MoveTaskRequest,
  ProjectMemberDto,
  ProjectMemberListResponse,
  ReorderTaskRequest,
  TaskResponse,
  UpdateTaskRequest,
} from "@prood/contracts";
import type { ProjectId, TaskPublicId } from "@prood/domain";
import { apiRequest } from "./api.js";

/**
 * Lazily loaded task-detail API helpers. This module and its dependents are
 * kept out of the eager shell critical path via dynamic import().
 */

const taskPath = (taskId: TaskPublicId) =>
  `/api/v1/tasks/${encodeURIComponent(taskId)}`;

export const getTask = (taskId: TaskPublicId) =>
  apiRequest<TaskResponse>(taskPath(taskId));

export const updateTask = (taskId: TaskPublicId, patch: UpdateTaskRequest) =>
  apiRequest<TaskResponse>(taskPath(taskId), "PATCH", patch);

export const reorderTask = (taskId: TaskPublicId, body: ReorderTaskRequest) =>
  apiRequest<TaskResponse>(`${taskPath(taskId)}/reorder`, "POST", body);

export const moveTask = (taskId: TaskPublicId, body: MoveTaskRequest) =>
  apiRequest<TaskResponse>(`${taskPath(taskId)}/move`, "POST", body);

export const copyTask = (taskId: TaskPublicId, body: CopyTaskRequest = {}) =>
  apiRequest<TaskResponse>(`${taskPath(taskId)}/copy`, "POST", body);

export const deleteTask = (taskId: TaskPublicId) =>
  apiRequest<DeleteTaskResponse>(taskPath(taskId), "DELETE");

export const listProjectMembers = (projectId: ProjectId) =>
  apiRequest<ProjectMemberListResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/members`,
  );

const MEMBER_CACHE_TTL_MS = 5_000;
const memberCache = new Map<
  ProjectId,
  {
    expiresAt: number;
    promise: Promise<ProjectMemberDto[]>;
    value?: ProjectMemberDto[];
  }
>();
const boundRefreshDocs = new WeakSet<Document>();

function bindAdminRefreshInvalidation(): void {
  if (typeof document === "undefined" || boundRefreshDocs.has(document)) return;
  boundRefreshDocs.add(document);
  document.addEventListener("prood:admin-refresh", () => {
    memberCache.clear();
  });
}

/** Returns cached project members and whether the TTL entry is still fresh. */
export function peekProjectMembersCached(
  projectId: ProjectId,
): { members: ProjectMemberDto[]; fresh: boolean } | null {
  const existing = memberCache.get(projectId);
  if (!existing?.value) return null;
  return {
    members: existing.value,
    fresh: existing.expiresAt > Date.now(),
  };
}

/** Clears cached member candidates (all projects or a single project). */
export function invalidateProjectMembersCache(projectId?: ProjectId): void {
  if (projectId) memberCache.delete(projectId);
  else memberCache.clear();
}

/** Shares one short-lived member-candidate request between the filter bar and TaskPane. */
export function loadProjectMembersCached(
  projectId: ProjectId,
): Promise<ProjectMemberDto[]> {
  bindAdminRefreshInvalidation();
  const now = Date.now();
  const existing = memberCache.get(projectId);
  if (existing && existing.expiresAt > now) return existing.promise;
  const entry: {
    expiresAt: number;
    promise: Promise<ProjectMemberDto[]>;
    value?: ProjectMemberDto[];
  } = {
    expiresAt: now + MEMBER_CACHE_TTL_MS,
    promise: Promise.resolve([]),
  };
  const loading = listProjectMembers(projectId)
    .then((res) => (res.ok ? res.data.members : []))
    .catch(() => [])
    .then((members) => {
      if (members.length === 0) {
        if (memberCache.get(projectId) === entry) {
          memberCache.delete(projectId);
        }
      } else {
        entry.value = members;
      }
      return members;
    });
  entry.promise = loading;
  memberCache.set(projectId, entry);
  return loading;
}
