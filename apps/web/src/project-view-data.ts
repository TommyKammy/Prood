import type {
  CreateProjectViewTabRequest,
  SaveProjectTabsRequest,
  ProjectViewTabFilterDto,
  ProjectViewTabListResponse,
  ProjectViewTabResponse,
  ReorderProjectViewTabsRequest,
  DeleteProjectViewTabResponse,
  UpdateProjectViewTabRequest,
} from "@prood/contracts";
import {
  isTaskDueFilter,
  type ProjectId,
  type ProjectViewKind,
  type ProjectViewTabId,
  type TaskKind,
} from "@prood/domain";
import type { TaskFilterState } from "./api.js";
import { apiRequest } from "./api.js";

export const listProjectViewTabs = (projectId: ProjectId) =>
  apiRequest<ProjectViewTabListResponse>(
    `/api/v1/projects/${projectId}/views`,
  );

export const saveProjectTabs = (projectId: ProjectId, body: SaveProjectTabsRequest) =>
  apiRequest<ProjectViewTabListResponse>(`/api/v1/projects/${projectId}/views/settings`, "PUT", body);

export const createProjectViewTab = (
  projectId: ProjectId,
  body: CreateProjectViewTabRequest,
) =>
  apiRequest<ProjectViewTabResponse>(
    `/api/v1/projects/${projectId}/views`,
    "POST",
    body,
  );

export const updateProjectViewTab = (
  projectId: ProjectId,
  tabId: ProjectViewTabId,
  body: UpdateProjectViewTabRequest,
) =>
  apiRequest<ProjectViewTabResponse>(
    `/api/v1/projects/${projectId}/views/${tabId}`,
    "PATCH",
    body,
  );

export const deleteProjectViewTab = (
  projectId: ProjectId,
  tabId: ProjectViewTabId,
  expectedVersion: number,
) =>
  apiRequest<DeleteProjectViewTabResponse>(
    `/api/v1/projects/${projectId}/views/${tabId}?expectedVersion=${expectedVersion}`,
    "DELETE",
  );

export const reorderProjectViewTabs = (
  projectId: ProjectId,
  body: ReorderProjectViewTabsRequest,
) =>
  apiRequest<ProjectViewTabListResponse>(
    `/api/v1/projects/${projectId}/views/reorder`,
    "POST",
    body,
  );

function joinFilterTokens(values: readonly string[] | undefined): string {
  if (!values || values.length === 0) return "";
  const unique: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed !== "" && !unique.includes(trimmed)) {
      unique.push(trimmed);
    }
  }
  return unique.join(",");
}

function splitFilterTokens(value: string): string[] {
  if (value === "") return [];
  const unique: string[] = [];
  for (const piece of value.split(",")) {
    const trimmed = piece.trim();
    if (trimmed !== "" && !unique.includes(trimmed)) {
      unique.push(trimmed);
    }
  }
  return unique;
}

/** Returns true when a project view kind honors saved task filters. */
export function viewKindSupportsFilters(kind: ProjectViewKind): boolean {
  return (
    kind === "list" ||
    kind === "board" ||
    kind === "timeline" ||
    kind === "calendar"
  );
}

/** Converts a persisted tab filter into the list/board/timeline `TaskFilterState`. */
export function viewTabFiltersToTaskFilters(
  filters: ProjectViewTabFilterDto | undefined,
): TaskFilterState {
  const completion = filters?.completion;
  const section = joinFilterTokens(filters?.section);
  const createdBy = joinFilterTokens(filters?.createdBy);
  const taskKind = joinFilterTokens(filters?.taskKind);
  const cf = filters?.cf?.filter((entry) => entry.trim() !== "");
  return {
    status: joinFilterTokens(filters?.status),
    ...(section ? { section } : {}),
    assignee: joinFilterTokens(filters?.assignee),
    ...(filters?.source && { source: filters.source }),
    ...(createdBy ? { createdBy } : {}),
    dueBucket: joinFilterTokens(filters?.dueBucket),
    ...(taskKind ? { taskKind } : {}),
    completion:
      completion === "incomplete" || completion === "completed"
        ? completion
        : "all",
    includeSubtasks: filters?.includeSubtasks !== false,
    asOfDate: "",
    ...(cf && cf.length > 0 ? { cf } : {}),
  };
}

/** Converts the active list filters into a persisted tab filter payload. */
export function taskFiltersToViewTabFilters(
  filters: TaskFilterState,
): ProjectViewTabFilterDto {
  const statuses = splitFilterTokens(filters.status);
  const sections = splitFilterTokens(filters.section ?? "");
  const assignees = splitFilterTokens(filters.assignee);
  const createdBy = splitFilterTokens(filters.createdBy ?? "");
  const dueBuckets = splitFilterTokens(filters.dueBucket).filter(isTaskDueFilter);
  const taskKinds = splitFilterTokens(filters.taskKind ?? "") as TaskKind[];
  const cf = filters.cf?.filter((entry) => entry.trim() !== "");
  return {
    ...(statuses.length > 0 ? { status: statuses } : {}),
    ...(sections.length > 0 ? { section: sections } : {}),
    ...(assignees.length > 0 ? { assignee: assignees } : {}),
    ...(filters.source && { source: filters.source }),
    ...(createdBy.length > 0 ? { createdBy } : {}),
    ...(dueBuckets.length > 0 ? { dueBucket: dueBuckets } : {}),
    ...(taskKinds.length > 0 ? { taskKind: taskKinds } : {}),
    ...(cf && cf.length > 0 ? { cf } : {}),
    completion: filters.completion,
    includeSubtasks: filters.includeSubtasks,
  };
}

export type BuiltinProjectTabView = ProjectViewKind | "overview" | "messages" | "files" | "automation" | "dev-flow";
