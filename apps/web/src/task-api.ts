import { refreshReplayPolicy, newOperationKey } from "./submission-key.js";
import type {
  AnswerApprovalRequestBody,
  AnswerApprovalRequestResponse,
  ApiErrorResponse,
  BulkTaskEditRequest,
  BulkTaskEditResponse,
  ChangeTaskPlacementRequest,
  CompleteProjectCycleRequest,
  CompleteProjectCycleResponse,
  CopyTaskRequest,
  CreateCustomFieldRequest,
  CreateWorkspaceCustomFieldRequest,
  CreateDueChangeRequestBody,
  CreatePortfolioRequest,
  CreateProjectCycleRequest,
  CreateProjectSectionRequest,
  CustomFieldDefinitionListResponse,
  CustomFieldDefinitionResponse,
  CreateTaskCommentRequest,
  CreateTaskDependencyRequest,
  TaskFollowerListResponse,
  TaskFollowerMutationResponse,
  TaskReactionMutationResponse,
  TaskReactionsResponse,
  DecideTaskApprovalRequest,
  DecideTriageRequest,
  DecideTriageResponse,
  DeleteAttachmentResponse,
  DeletePortfolioResponse,
  DeleteProjectCycleResponse,
  DeleteProjectGithubWebhookResponse,
  DeleteProjectSectionRequest,
  DeleteProjectSectionResponse,
  DeleteTaskDependencyResponse,
  DeleteTaskRecurrenceResponse,
  DeleteTaskResponse,
  DueChangeRequestResponse,
  FindSimilarTasksRequest,
  GenerateCsvExportResponse,
  GithubWebhookDeliveryListResponse,
  ImportTasksCsvResponse,
  ListAttachmentsResponse,
  ListDueChangeRequestsResponse,
  ListProjectFilesResponse,
  MoveTaskRequest,
  PersonalTaskPriorityResponse,
  SetPersonalTaskPriorityRequest,
  PortfolioListResponse,
  ProjectFileStatusFilter,
  ProjectFileTypeFilter,
  RestoreAttachmentResponse,
  PortfolioResponse,
  PortfolioRollupResponse,
  ProjectCycleListResponse,
  ProjectCycleResponse,
  ProjectGithubWebhookResponse,
  SetPortfolioProjectsRequest,
  SimilarTasksResponse,
  UpdatePortfolioRequest,
  UpdateProjectCycleRequest,
  UpsertProjectGithubWebhookRequest,
  UpsertUserCapacityRequest,
  UserCapacityListResponse,
  UserCapacityResponse,
  WorkspaceWorkloadResponse,
  WorkloadPeriod,
  ProjectMemberDto,
  ProjectMemberListResponse,
  ProjectSectionListResponse,
  ProjectSectionResponse,
  ReorderProjectSectionRequest,
  ReorderCustomFieldsRequest,
  ReorderTaskRequest,
  RequestTaskApprovalRequest,
  SetTaskCustomFieldValuesRequest,
  StartCsvExportResponse,
  TaskActivityResponse,
  TaskApprovalListResponse,
  TaskApprovalResponse,
  TaskCommentListResponse,
  TaskCommentResponse,
  TaskCustomFieldValuesResponse,
  TaskDependenciesResponse,
  TaskDependencyResponse,
  TaskGithubLinkListResponse,
  TaskRecurrenceResponse,
  TaskDetailResponse,
  TaskResponse,
  TriageHttpResponse,
  UpdateCustomFieldRequest,
  UpdateWorkspaceCustomFieldRequest,
  UpdateProjectSectionRequest,
  UpdateTaskCommentRequest,
  UpdateTaskRequest,
  UploadAttachmentResponse,
  UpsertTaskRecurrenceRequest,
  WithdrawDueChangeRequestBody,
  WorkspaceCustomFieldImpactResponse,
  WorkspaceCustomFieldListResponse,
  WorkspaceCustomFieldResponse,
} from "@prood/contracts";
import type {
  AttachmentId,
  AttachmentOwnerType,
  CustomFieldId,
  CycleId,
  ProjectId,
  ReactionEmoji,
  SectionId,
  PortfolioId,
  TaskApprovalId,
  TaskCommentId,
  TaskDependencyId,
  TaskPublicId,
  UserId,
  WorkspaceCustomFieldId,
  WorkspaceId,
} from "@prood/domain";
import { apiRequest, type ApiCallResult } from "./api.js";

/**
 * Lazily loaded task-detail API helpers. This module and its dependents are
 * kept out of the eager shell critical path via dynamic import().
 */

const taskPath = (taskId: TaskPublicId) =>
  `/api/v1/tasks/${encodeURIComponent(taskId)}`;

export const getWorkLogDetails = (taskId: TaskPublicId) =>
  apiRequest<TaskDetailResponse>(taskPath(taskId)+"?workLogs=true");

export const getTask = (taskId: TaskPublicId) =>
  apiRequest<TaskDetailResponse>(taskPath(taskId));

export const setPersonalPriority = (
  workspace: WorkspaceId, task: TaskPublicId, request: SetPersonalTaskPriorityRequest,
) => apiRequest<PersonalTaskPriorityResponse>(
  `/api/v1/workspaces/${encodeURIComponent(workspace)}/my-tasks/${encodeURIComponent(task)}/priority`,
  "PUT", request,
);

export const updateTask = (taskId: TaskPublicId, patch: UpdateTaskRequest) =>
  apiRequest<TaskResponse>(taskPath(taskId), "PATCH", patch);

export const reorderTask = (taskId: TaskPublicId, body: ReorderTaskRequest) =>
  apiRequest<TaskResponse>(`${taskPath(taskId)}/reorder`, "POST", body);

export const changeTaskPlacement = (taskId: TaskPublicId, body: ChangeTaskPlacementRequest) =>
  apiRequest<{ changed: boolean }>(`${taskPath(taskId)}/placements`, "POST", body);

export const moveTask = (taskId: TaskPublicId, body: MoveTaskRequest) =>
  apiRequest<TaskResponse>(`${taskPath(taskId)}/move`, "POST", body);

export const copyTask = (taskId: TaskPublicId, body: CopyTaskRequest = {}) =>
  apiRequest<TaskResponse>(`${taskPath(taskId)}/copy`, "POST", body);

export const deleteTask = (taskId: TaskPublicId, expectedVersion: number) =>
  apiRequest<DeleteTaskResponse>(taskPath(taskId) + "?expectedVersion=" + expectedVersion, "DELETE");

export const listProjectSections = (projectId: ProjectId) =>
  apiRequest<ProjectSectionListResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/sections`,
  );

export const listCustomFields = (
  projectId: ProjectId,
  includeDeleted = false,
) =>
  apiRequest<CustomFieldDefinitionListResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/custom-fields${
      includeDeleted ? "?includeDeleted=1" : ""
    }`,
  );

export const previewFieldDeletion = (projectId: ProjectId, fieldId: CustomFieldId) =>
  apiRequest<CustomFieldDefinitionListResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/custom-fields?usageFor=${encodeURIComponent(fieldId)}`,
  );

export const createCustomField = (
  projectId: ProjectId,
  body: CreateCustomFieldRequest,
) =>
  apiRequest<CustomFieldDefinitionResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/custom-fields`,
    "POST",
    body,
  );

export const updateCustomField = (
  projectId: ProjectId,
  fieldId: CustomFieldId,
  body: UpdateCustomFieldRequest,
) =>
  apiRequest<CustomFieldDefinitionResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/custom-fields/${encodeURIComponent(fieldId)}`,
    "PATCH",
    body,
  );

export const deleteCustomField = (
  projectId: ProjectId,
  fieldId: CustomFieldId,
  expectedVersion: number,
  removalGuard: string,
  flags: { clearViewFilters: boolean; undoCreation: boolean },
) =>
  apiRequest<CustomFieldDefinitionResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/custom-fields/${encodeURIComponent(fieldId)}?expectedVersion=${expectedVersion}&removalGuard=${encodeURIComponent(removalGuard)}` +
      (flags.clearViewFilters ? "&clearViewFilters=1" : "") + (flags.undoCreation ? "&undoCreation=1" : ""),
    "DELETE",
  );

export const restoreCustomField = (
  projectId: ProjectId,
  fieldId: CustomFieldId,
  expectedVersion: number,
) =>
  apiRequest<CustomFieldDefinitionResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/custom-fields/${encodeURIComponent(fieldId)}/restore`,
    "POST",
    { expectedVersion },
  );

export const reorderCustomFields = (
  projectId: ProjectId,
  body: ReorderCustomFieldsRequest,
) =>
  apiRequest<CustomFieldDefinitionListResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/custom-fields/reorder`,
    "PUT",
    body,
  );

export const setTaskCustomFieldValues = (
  taskId: TaskPublicId,
  body: SetTaskCustomFieldValuesRequest,
) =>
  apiRequest<TaskCustomFieldValuesResponse>(
    `${taskPath(taskId)}/custom-fields`,
    "PUT",
    body,
  );

export const listWorkspaceCustomFields = (
  workspaceId: WorkspaceId,
  includeDeleted = false,
) =>
  apiRequest<WorkspaceCustomFieldListResponse>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/custom-fields${
      includeDeleted ? "?includeDeleted=true" : ""
    }`,
  );

export const createWorkspaceCustomField = (
  workspaceId: WorkspaceId,
  body: CreateWorkspaceCustomFieldRequest,
) =>
  apiRequest<WorkspaceCustomFieldResponse>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/custom-fields`,
    "POST",
    body,
  );

export const updateWorkspaceCustomField = (
  workspaceId: WorkspaceId,
  libraryFieldId: WorkspaceCustomFieldId,
  body: UpdateWorkspaceCustomFieldRequest,
) =>
  apiRequest<WorkspaceCustomFieldResponse>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/custom-fields/${encodeURIComponent(libraryFieldId)}`,
    "PATCH",
    body,
  );

export const deleteWorkspaceCustomField = (
  workspaceId: WorkspaceId,
  libraryFieldId: WorkspaceCustomFieldId,
  opts: { expectedVersion: number; unlinkProjects?: boolean },
) => {
  const params = new URLSearchParams({ expectedVersion: String(opts.expectedVersion) });
  if (opts.unlinkProjects) {
    params.set("unlinkProjects", "true");
  }
  const qs = params.toString();
  return apiRequest<WorkspaceCustomFieldResponse>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/custom-fields/${encodeURIComponent(libraryFieldId)}${qs ? `?${qs}` : ""}`,
    "DELETE",
  );
};

export const getWorkspaceCustomFieldImpact = (
  workspaceId: WorkspaceId,
  libraryFieldId: WorkspaceCustomFieldId,
) =>
  apiRequest<WorkspaceCustomFieldImpactResponse>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/custom-fields/${encodeURIComponent(libraryFieldId)}/impact`,
  );

export const createProjectSection = (
  projectId: ProjectId,
  body: CreateProjectSectionRequest,
) =>
  apiRequest<ProjectSectionResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/sections`,
    "POST",
    body,
  );

export const updateProjectSection = (
  projectId: ProjectId,
  sectionId: SectionId,
  body: UpdateProjectSectionRequest,
) =>
  apiRequest<ProjectSectionResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/sections/${encodeURIComponent(sectionId)}`,
    "PATCH",
    body,
  );

export const reorderProjectSection = (
  projectId: ProjectId,
  sectionId: SectionId,
  body: ReorderProjectSectionRequest,
) =>
  apiRequest<ProjectSectionResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/sections/${encodeURIComponent(sectionId)}/reorder`,
    "POST",
    body,
  );

export const deleteProjectSection = (
  projectId: ProjectId,
  sectionId: SectionId,
  body?: DeleteProjectSectionRequest,
) =>
  apiRequest<DeleteProjectSectionResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/sections/${encodeURIComponent(sectionId)}`,
    "DELETE",
    body,
  );

export const bulkEditProjectTasks = (
  projectId: ProjectId,
  body: BulkTaskEditRequest,
) =>
  apiRequest<BulkTaskEditResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/bulk`,
    "POST",
    body,
  );

export const listTaskComments = (taskId: TaskPublicId) =>
  apiRequest<TaskCommentListResponse>(`${taskPath(taskId)}/comments`);

export const createTaskComment = (
  taskId: TaskPublicId,
  body: CreateTaskCommentRequest,
) => apiRequest<TaskCommentResponse>(`${taskPath(taskId)}/comments`, "POST", body);

export const updateTaskComment = (
  taskId: TaskPublicId,
  commentId: TaskCommentId,
  body: UpdateTaskCommentRequest,
) =>
  apiRequest<TaskCommentResponse>(
    `${taskPath(taskId)}/comments/${encodeURIComponent(commentId)}`,
    "PATCH",
    body,
  );

export const deleteTaskComment = (
  taskId: TaskPublicId,
  commentId: TaskCommentId,
  expectedVersion: number,
) =>
  apiRequest<TaskCommentResponse>(
    `${taskPath(taskId)}/comments/${encodeURIComponent(commentId)}`,
    "DELETE",
    { expectedVersion },
  );

export const listTaskApprovals = (taskId: TaskPublicId) =>
  apiRequest<TaskApprovalListResponse>(`${taskPath(taskId)}/approvals`);

export const requestTaskApproval = (
  taskId: TaskPublicId,
  body: RequestTaskApprovalRequest,
) => apiRequest<TaskApprovalResponse>(`${taskPath(taskId)}/approvals`, "POST", body);

export const decideTaskApproval = (
  taskId: TaskPublicId,
  approvalId: TaskApprovalId,
  body: DecideTaskApprovalRequest,
) =>
  apiRequest<TaskApprovalResponse>(
    `${taskPath(taskId)}/approvals/${encodeURIComponent(approvalId)}/decide`,
    "POST",
    body,
  );

export const cancelTaskApproval = (
  taskId: TaskPublicId,
  approvalId: TaskApprovalId,
  expectedVersion: number,
) =>
  apiRequest<TaskApprovalResponse>(
    `${taskPath(taskId)}/approvals/${encodeURIComponent(approvalId)}/cancel`,
    "POST",
    { expectedVersion },
  );

export const listDueChangeRequests = (
  taskId: TaskPublicId,
  workspaceId: WorkspaceId,
) =>
  apiRequest<ListDueChangeRequestsResponse>(
    `${taskPath(taskId)}/due-change-requests?workspaceId=${encodeURIComponent(workspaceId)}`,
  );

export const createDueChangeRequest = (
  taskId: TaskPublicId,
  workspaceId: WorkspaceId,
  body: CreateDueChangeRequestBody,
) =>
  apiRequest<DueChangeRequestResponse>(
    `${taskPath(taskId)}/due-change-requests?workspaceId=${encodeURIComponent(workspaceId)}`,
    "POST",
    body,
  );

export const withdrawDueChangeRequest = (
  operationId: string,
  workspaceId: WorkspaceId,
  body: WithdrawDueChangeRequestBody = {},
) =>
  apiRequest<DueChangeRequestResponse>(
    `/api/v1/due-change-requests/${encodeURIComponent(operationId)}/withdraw?workspaceId=${encodeURIComponent(workspaceId)}`,
    "POST",
    body,
  );

export const answerWorkflowApprovalRequest = (
  requestId: TaskApprovalId,
  workspaceId: WorkspaceId,
  body: AnswerApprovalRequestBody,
) =>
  apiRequest<AnswerApprovalRequestResponse>(
    `/api/v1/approval-requests/${encodeURIComponent(requestId)}/answer?workspaceId=${encodeURIComponent(workspaceId)}`,
    "POST",
    body,
  );

export const listTaskActivity = (taskId: TaskPublicId) =>
  apiRequest<TaskActivityResponse>(`${taskPath(taskId)}/activity`);

export const listTaskAttachments = (taskId: TaskPublicId) =>
  apiRequest<ListAttachmentsResponse>(`${taskPath(taskId)}/attachments`);

export function listProjectFiles(
  projectId: ProjectId,
  query?: {
    type?: ProjectFileTypeFilter;
    status?: ProjectFileStatusFilter;
    q?: string;
    limit?: number;
    cursor?: string | null;
  },
): Promise<ApiCallResult<ListProjectFilesResponse>> {
  const params = new URLSearchParams();
  if (query?.type && query.type !== "all") params.set("type", query.type);
  if (query?.status && query.status !== "active") params.set("status", query.status);
  if (query?.q && query.q.trim() !== "") params.set("q", query.q.trim());
  if (query?.limit !== undefined) params.set("limit", String(query.limit));
  if (query?.cursor) params.set("cursor", query.cursor);
  const qs = params.toString();
  return apiRequest<ListProjectFilesResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/files${qs ? `?${qs}` : ""}`,
  );
}

export async function restoreAttachment(
  attachmentId: AttachmentId,
  expectedVersion?: number,
  idempotencyKey?: string,
): Promise<ApiCallResult<RestoreAttachmentResponse>> {
  if (typeof fetch === "undefined") {
    return {
      ok: false,
      status: 0,
      code: "NETWORK_ERROR",
      messageKey: "auth.networkError",
    };
  }
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (idempotencyKey) {
    headers["Idempotency-Key"] = idempotencyKey;
  }
  try {
    const res = await fetch(
      `/api/v1/attachments/${encodeURIComponent(attachmentId)}/restore`,
      {
        method: "POST",
        credentials: "same-origin",
        headers,
        body: JSON.stringify(expectedVersion !== undefined ? { expectedVersion } : {}),
      },
    );
    const parsed = (await res.json().catch(() => null)) as
      | (RestoreAttachmentResponse & ApiErrorResponse)
      | null;
    if (res.ok && parsed) {
      return { ok: true, data: parsed as RestoreAttachmentResponse };
    }
    if (parsed?.error) {
      await refreshReplayPolicy(parsed.error.code);
      return {
        ok: false,
        status: res.status,
        code: parsed.error.code,
        messageKey: parsed.error.messageKey,
      };
    }
    return {
      ok: false,
      status: res.status,
      code: "INTERNAL_ERROR",
      messageKey: "auth.serverError",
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

export const listTaskDependencies = (taskId: TaskPublicId) =>
  apiRequest<TaskDependenciesResponse>(`${taskPath(taskId)}/dependencies`);

export const createTaskDependency = (
  taskId: TaskPublicId,
  body: CreateTaskDependencyRequest,
) =>
  apiRequest<TaskDependencyResponse>(
    `${taskPath(taskId)}/dependencies`,
    "POST",
    body,
  );

export const deleteTaskDependency = (
  taskId: TaskPublicId,
  dependencyId: TaskDependencyId,
  expectedVersion: number,
) =>
  apiRequest<DeleteTaskDependencyResponse>(
    `${taskPath(taskId)}/dependencies/${encodeURIComponent(dependencyId)}`,
    "DELETE",
    { expectedVersion },
  );

export async function deleteAttachment(
  attachmentId: AttachmentId,
  expectedVersion: number,
  idempotencyKey?: string,
): Promise<ApiCallResult<DeleteAttachmentResponse>> {
  if (typeof fetch === "undefined") {
    return {
      ok: false,
      status: 0,
      code: "NETWORK_ERROR",
      messageKey: "auth.networkError",
    };
  }
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (idempotencyKey) {
    headers["Idempotency-Key"] = idempotencyKey;
  }
  try {
    const res = await fetch(
      `/api/v1/attachments/${encodeURIComponent(attachmentId)}`,
      {
        method: "DELETE",
        credentials: "same-origin",
        headers,
        body: JSON.stringify({ expectedVersion }),
      },
    );
    const parsed = (await res.json().catch(() => null)) as
      | (DeleteAttachmentResponse & ApiErrorResponse)
      | null;
    if (res.ok && parsed) {
      return { ok: true, data: parsed as DeleteAttachmentResponse };
    }
    const err = parsed?.error;
    await refreshReplayPolicy(err?.code);
    return {
      ok: false,
      status: res.status,
      code: typeof err?.code === "string" ? err.code : "INTERNAL_ERROR",
      messageKey:
        typeof err?.messageKey === "string" ? err.messageKey : "error.generic",
      ...(typeof err?.currentVersion === "number"
        ? { currentVersion: err.currentVersion }
        : {}),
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

export async function uploadAttachment(input: {
  workspaceId: WorkspaceId;
  ownerType: AttachmentOwnerType;
  ownerId: string;
  file: File;
  idempotencyKey?: string;
}): Promise<ApiCallResult<UploadAttachmentResponse>> {
  if (typeof fetch === "undefined") {
    return {
      ok: false,
      status: 0,
      code: "NETWORK_ERROR",
      messageKey: "auth.networkError",
    };
  }
  const formData = new FormData();
  formData.set("workspaceId", input.workspaceId);
  formData.set("ownerType", input.ownerType);
  formData.set("ownerId", input.ownerId);
  formData.set("filename", input.file.name);
  formData.set("file", input.file, input.file.name);

  const headers: Record<string, string> = {
    Accept: "application/json",
    "X-Prood-Upload": "1",
  };
  headers["Idempotency-Key"] = input.idempotencyKey ?? newOperationKey();
  try {
    const res = await fetch("/api/v1/attachments", {
      method: "POST",
      credentials: "same-origin",
      headers,
      body: formData,
    });
    const parsed = (await res.json().catch(() => null)) as
      | (UploadAttachmentResponse & ApiErrorResponse)
      | null;
    if (res.ok && parsed) {
      return { ok: true, data: parsed as UploadAttachmentResponse };
    }
    const err = parsed?.error;
    await refreshReplayPolicy(err?.code);
    return {
      ok: false,
      status: res.status,
      code: typeof err?.code === "string" ? err.code : "INTERNAL_ERROR",
      messageKey:
        typeof err?.messageKey === "string" ? err.messageKey : "error.generic",
      ...(typeof err?.currentVersion === "number"
        ? { currentVersion: err.currentVersion }
        : {}),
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

export const listProjectMembers = (projectId: ProjectId) =>
  apiRequest<ProjectMemberListResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/members`,
  );

const MEMBER_CACHE_TTL_MS = 5_000;
const memberCache = new Map<
  ProjectId,
  {
    expiresAt: number;
    promise: Promise<ProjectMemberListResponse | null>;
    value?: ProjectMemberListResponse;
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

/** Returns cached project members snapshot and whether the TTL entry is still fresh. */
export function peekProjectMembersSnapshotCached(
  projectId: ProjectId,
): { snapshot: ProjectMemberListResponse; fresh: boolean } | null {
  const existing = memberCache.get(projectId);
  if (!existing?.value) return null;
  return {
    snapshot: existing.value,
    fresh: existing.expiresAt > Date.now(),
  };
}

/** Returns cached project members and whether the TTL entry is still fresh. */
export function peekProjectMembersCached(
  projectId: ProjectId,
): { members: ProjectMemberDto[]; fresh: boolean } | null {
  const existing = peekProjectMembersSnapshotCached(projectId);
  if (!existing) return null;
  return {
    members: existing.snapshot.members,
    fresh: existing.fresh,
  };
}

/** Clears cached member candidates (all projects or a single project). */
export function invalidateProjectMembersCache(projectId?: ProjectId): void {
  if (projectId) memberCache.delete(projectId);
  else memberCache.clear();
}

/** Shares one short-lived project members snapshot request (members, visibility, leadId). */
export function loadProjectMembersSnapshotCached(
  projectId: ProjectId,
): Promise<ProjectMemberListResponse | null> {
  bindAdminRefreshInvalidation();
  const now = Date.now();
  const existing = memberCache.get(projectId);
  if (existing && existing.expiresAt > now) return existing.promise;
  const entry: {
    expiresAt: number;
    promise: Promise<ProjectMemberListResponse | null>;
    value?: ProjectMemberListResponse;
  } = {
    expiresAt: now + MEMBER_CACHE_TTL_MS,
    promise: Promise.resolve(null),
  };
  const loading = listProjectMembers(projectId)
    .then((res) => (res.ok ? res.data : null))
    .catch(() => null)
    .then((snapshot) => {
      if (!snapshot) {
        if (memberCache.get(projectId) === entry) {
          memberCache.delete(projectId);
        }
      } else {
        entry.value = snapshot;
      }
      return snapshot;
    });
  entry.promise = loading;
  memberCache.set(projectId, entry);
  return loading;
}

/** Shares one short-lived member-candidate request between the filter bar and TaskPane. */
export function loadProjectMembersCached(
  projectId: ProjectId,
): Promise<ProjectMemberDto[]> {
  return loadProjectMembersSnapshotCached(projectId).then(
    (snapshot) => snapshot?.members ?? [],
  );
}

export const getTaskRecurrence = (taskId: TaskPublicId) =>
  apiRequest<TaskRecurrenceResponse>(`${taskPath(taskId)}/recurrence`);

export const upsertTaskRecurrence = (
  taskId: TaskPublicId,
  body: UpsertTaskRecurrenceRequest,
) =>
  apiRequest<TaskRecurrenceResponse>(
    `${taskPath(taskId)}/recurrence`,
    "PUT",
    body,
  );

export const deleteTaskRecurrence = (
  taskId: TaskPublicId,
  expectedRecurrenceId: string,
  expectedVersion: number,
) =>
  apiRequest<DeleteTaskRecurrenceResponse>(
    `${taskPath(taskId)}/recurrence`,
    "DELETE",
    { expectedRecurrenceId, expectedVersion },
  );

export const startCsvExport = (projectId: ProjectId) =>
  apiRequest<StartCsvExportResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/csv-exports`,
    "POST",
    { format: "csv" },
  );

export const generateCsvExport = (
  projectId: ProjectId,
  exportId: string,
  downloadToken: string,
  sourceColumns: string[] = [],
) =>
  apiRequest<GenerateCsvExportResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/csv-exports/${encodeURIComponent(exportId)}/generate`,
    "POST",
    { downloadToken, ...(sourceColumns.length && {sourceColumns}) },
  );

export async function downloadCsvExport(
  projectId: ProjectId,
  exportId: string,
  downloadToken: string,
): Promise<ApiCallResult<{ blob: Blob; filename: string }>> {
  if (typeof fetch === "undefined") {
    return {
      ok: false,
      status: 0,
      code: "NETWORK_ERROR",
      messageKey: "auth.networkError",
    };
  }
  try {
    const res = await fetch(
      `/api/v1/projects/${encodeURIComponent(projectId)}/csv-exports/${encodeURIComponent(exportId)}/download`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ downloadToken }),
      },
    );
    if (!res.ok) {
      const parsed = (await res.json().catch(() => null)) as
        | ApiErrorResponse
        | null;
      const err = parsed?.error;
      return {
        ok: false,
        status: res.status,
        code: err?.code ?? "HTTP_ERROR",
        messageKey: err?.messageKey ?? "error.generic",
      };
    }
    const blob = await res.blob();
    const disposition = res.headers.get("content-disposition") ?? "";
    const match = disposition.match(/filename="([^"]+)"/i);
    return {
      ok: true,
      data: {
        blob,
        filename: match?.[1] ?? "project-tasks.csv",
      },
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

export type CsvImportCallResult =
  | { ok: true; data: ImportTasksCsvResponse }
  | {
      ok: false;
      status: number;
      code: string;
      messageKey: string;
      details?: Record<string, unknown>;
    };

export async function importTasksCsv(
  projectId: ProjectId,
  file: Blob,
): Promise<CsvImportCallResult> {
  if (typeof fetch === "undefined") {
    return {
      ok: false,
      status: 0,
      code: "NETWORK_ERROR",
      messageKey: "auth.networkError",
    };
  }
  try {
    const res = await fetch(
      `/api/v1/projects/${encodeURIComponent(projectId)}/tasks/import-csv`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "text/csv",
          "X-Prood-Upload": "1",
          Accept: "application/json",
        },
        body: file,
      },
    );
    const parsed = (await res.json().catch(() => null)) as
      | (ImportTasksCsvResponse & ApiErrorResponse)
      | null;
    if (res.ok && parsed && "importedCount" in parsed) {
      return { ok: true, data: parsed as ImportTasksCsvResponse };
    }
    const err = parsed?.error;
    return {
      ok: false,
      status: res.status,
      code: err?.code ?? "HTTP_ERROR",
      messageKey: err?.messageKey ?? "error.generic",
      ...(err?.details ? { details: err.details } : {}),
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

export const listPortfolios = (workspaceId: WorkspaceId) =>
  apiRequest<PortfolioListResponse>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/portfolios`,
  );

export const createPortfolio = (
  workspaceId: WorkspaceId,
  body: CreatePortfolioRequest,
) =>
  apiRequest<PortfolioResponse>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/portfolios`,
    "POST",
    body,
  );

export const updatePortfolio = (
  workspaceId: WorkspaceId,
  portfolioId: PortfolioId,
  body: UpdatePortfolioRequest,
) =>
  apiRequest<PortfolioResponse>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/portfolios/${encodeURIComponent(portfolioId)}`,
    "PATCH",
    body,
  );

export const deletePortfolio = (
  workspaceId: WorkspaceId,
  portfolioId: PortfolioId,
  expectedVersion: number,
) =>
  apiRequest<DeletePortfolioResponse>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/portfolios/${encodeURIComponent(portfolioId)}?expectedVersion=${expectedVersion}`,
    "DELETE",
  );

export const setPortfolioProjects = (
  workspaceId: WorkspaceId,
  portfolioId: PortfolioId,
  body: SetPortfolioProjectsRequest,
) =>
  apiRequest<PortfolioResponse>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/portfolios/${encodeURIComponent(portfolioId)}/projects`,
    "PUT",
    body,
  );

export const getPortfolioRollup = (
  workspaceId: WorkspaceId,
  portfolioId: PortfolioId,
  params?: { asOfDate?: string; includeSubtasks?: boolean; metric?: string; summaryOnly?: boolean; digest?: boolean; detailProject?: string },
) => {
  const qs = new URLSearchParams();
  if (!params?.summaryOnly) qs.set("review", "true");
  if (params?.digest) qs.set("digest", "true");
  if (params?.metric) qs.set("metric", params.metric);
  if (params?.detailProject) qs.set("detailProject", params.detailProject);
  if (params?.asOfDate) qs.set("asOfDate", params.asOfDate);
  if (params?.includeSubtasks !== undefined) {
    qs.set("includeSubtasks", params.includeSubtasks ? "true" : "false");
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return apiRequest<PortfolioRollupResponse>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/portfolios/${encodeURIComponent(portfolioId)}/rollup${suffix}`,
  );
};

export const listUserCapacities = (workspaceId: WorkspaceId) =>
  apiRequest<UserCapacityListResponse>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/capacities`,
  );

export const upsertUserCapacity = (
  workspaceId: WorkspaceId,
  userId: UserId,
  body: UpsertUserCapacityRequest,
) =>
  apiRequest<UserCapacityResponse>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/capacities/${encodeURIComponent(userId)}`,
    "PUT",
    body,
  );

export const listProjectCycles = (projectId: ProjectId) =>
  apiRequest<ProjectCycleListResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/cycles`,
  );

export const createProjectCycle = (
  projectId: ProjectId,
  body: CreateProjectCycleRequest,
) =>
  apiRequest<ProjectCycleResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/cycles`,
    "POST",
    body,
  );

export const updateProjectCycle = (
  projectId: ProjectId,
  cycleId: CycleId,
  body: UpdateProjectCycleRequest,
) =>
  apiRequest<ProjectCycleResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/cycles/${encodeURIComponent(cycleId)}`,
    "PATCH",
    body,
  );

export const completeProjectCycle = (
  projectId: ProjectId,
  cycleId: CycleId,
  body: CompleteProjectCycleRequest,
) =>
  apiRequest<CompleteProjectCycleResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/cycles/${encodeURIComponent(cycleId)}/complete`,
    "POST",
    body,
  );

export const deleteProjectCycle = (
  projectId: ProjectId,
  cycleId: CycleId,
  expectedVersion: number,
) =>
  apiRequest<DeleteProjectCycleResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/cycles/${encodeURIComponent(cycleId)}?expectedVersion=${expectedVersion}`,
    "DELETE",
  );

export const listProjectTriageTasks = (
  projectId: ProjectId,
  state:
    | "pending"
    | "snoozed"
    | "accepted"
    | "declined"
    | "merged"
    | "all" = "pending",
  limit = 50,
  cursor?: string,
) =>
  apiRequest<TriageHttpResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/triage?state=${encodeURIComponent(state)}&limit=${limit}${cursor ? "&cursor=" + encodeURIComponent(cursor) : ""}`,
  );

export const decideTriageTask = (
  projectId: ProjectId,
  taskId: TaskPublicId,
  body: DecideTriageRequest,
) =>
  apiRequest<DecideTriageResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/triage/${encodeURIComponent(taskId)}/decide`,
    "POST",
    body,
  );

export const findSimilarTasks = (
  taskId: TaskPublicId,
  opts?: { scope?: "project" | "workspace"; limit?: number },
) => {
  const qs = new URLSearchParams();
  if (opts?.scope) qs.set("scope", opts.scope);
  if (opts?.limit !== undefined) qs.set("limit", String(opts.limit));
  const suffix = qs.toString();
  return apiRequest<SimilarTasksResponse>(
    `/api/v1/tasks/${encodeURIComponent(taskId)}/similar${suffix ? `?${suffix}` : ""}`,
  );
};

export const findSimilarDraftTasks = (
  projectId: ProjectId,
  body: FindSimilarTasksRequest,
) =>
  apiRequest<SimilarTasksResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/similar-tasks`,
    "POST",
    body,
  );

export const getProjectGithubWebhook = (projectId: ProjectId) =>
  apiRequest<ProjectGithubWebhookResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/github-webhook`,
  );

export const upsertProjectGithubWebhook = (
  projectId: ProjectId,
  body: UpsertProjectGithubWebhookRequest,
) =>
  apiRequest<ProjectGithubWebhookResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/github-webhook`,
    "PUT",
    body,
  );

export const deleteProjectGithubWebhook = (
  projectId: ProjectId,
  expectedVersion: number,
) =>
  apiRequest<DeleteProjectGithubWebhookResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/github-webhook?expectedVersion=${expectedVersion}`,
    "DELETE",
  );

export const listProjectGithubWebhookDeliveries = (
  projectId: ProjectId,
  limit = 25,
) =>
  apiRequest<GithubWebhookDeliveryListResponse>(
    `/api/v1/projects/${encodeURIComponent(projectId)}/github-webhook/deliveries?limit=${limit}`,
  );

export const listTaskGithubLinks = (taskId: TaskPublicId) =>
  apiRequest<TaskGithubLinkListResponse>(
    `/api/v1/tasks/${encodeURIComponent(taskId)}/github-links`,
  );

export const getWorkspaceWorkload = (
  workspaceId: WorkspaceId,
  params?: {
    portfolioId?: PortfolioId;
    allocation?: "deadline" | "workdays";
    period?: WorkloadPeriod;
    detailUserId?: UserId;
    detailGroup?: "unassigned" | "previous";
    asOfDate?: string;
    includeSubtasks?: boolean;
  },
) => {
  const qs = new URLSearchParams();
  if (params?.allocation) qs.set("allocation", params.allocation);
  if (params?.period) qs.set("period", params.period);
  if (params?.detailGroup) qs.set("detailGroup", params.detailGroup);
  if (params?.detailUserId) qs.set("detailUserId", params.detailUserId);
  if (params?.portfolioId) qs.set("portfolioId", params.portfolioId);
  if (params?.asOfDate) qs.set("asOfDate", params.asOfDate);
  if (params?.includeSubtasks !== undefined) {
    qs.set("includeSubtasks", params.includeSubtasks ? "true" : "false");
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  return apiRequest<WorkspaceWorkloadResponse>(
    `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/workload${suffix}`,
  );
};

export function listTaskFollowers(
  taskId: TaskPublicId,
  workspaceId?: WorkspaceId,
) {
  const qs = workspaceId
    ? `?workspaceId=${encodeURIComponent(workspaceId)}`
    : "";
  return apiRequest<TaskFollowerListResponse>(
    `/api/v1/tasks/${encodeURIComponent(taskId)}/followers${qs}`,
  );
}

export function setMyTaskFollow(
  taskId: TaskPublicId,
  following: boolean,
  workspaceId?: WorkspaceId,
) {
  const qs = workspaceId
    ? `?workspaceId=${encodeURIComponent(workspaceId)}`
    : "";
  return apiRequest<TaskFollowerMutationResponse>(
    `/api/v1/tasks/${encodeURIComponent(taskId)}/followers/me${qs}`,
    "PUT",
    { following },
  );
}

export function addTaskFollower(
  taskId: TaskPublicId,
  userId: UserId,
  workspaceId?: WorkspaceId,
) {
  const qs = workspaceId
    ? `?workspaceId=${encodeURIComponent(workspaceId)}`
    : "";
  return apiRequest<TaskFollowerMutationResponse>(
    `/api/v1/tasks/${encodeURIComponent(taskId)}/followers${qs}`,
    "POST",
    { userId },
  );
}

export function removeTaskFollower(
  taskId: TaskPublicId,
  userId: UserId,
  workspaceId?: WorkspaceId,
) {
  const qs = workspaceId
    ? `?workspaceId=${encodeURIComponent(workspaceId)}`
    : "";
  return apiRequest<TaskFollowerMutationResponse>(
    `/api/v1/tasks/${encodeURIComponent(taskId)}/followers/${encodeURIComponent(userId)}${qs}`,
    "DELETE",
  );
}

export function fetchTaskReactions(
  taskId: TaskPublicId,
  workspaceId?: WorkspaceId,
) {
  const qs = workspaceId
    ? `?workspaceId=${encodeURIComponent(workspaceId)}`
    : "";
  return apiRequest<TaskReactionsResponse>(
    `/api/v1/tasks/${encodeURIComponent(taskId)}/reactions${qs}`,
  );
}

export function addTaskReaction(
  taskId: TaskPublicId,
  emoji: ReactionEmoji,
  workspaceId?: WorkspaceId,
) {
  const qs = workspaceId
    ? `?workspaceId=${encodeURIComponent(workspaceId)}`
    : "";
  return apiRequest<TaskReactionMutationResponse>(
    `/api/v1/tasks/${encodeURIComponent(taskId)}/reactions${qs}`,
    "POST",
    { emoji },
  );
}

export function removeTaskReaction(
  taskId: TaskPublicId,
  emoji: ReactionEmoji,
  workspaceId?: WorkspaceId,
) {
  const qs = workspaceId
    ? `?workspaceId=${encodeURIComponent(workspaceId)}`
    : "";
  return apiRequest<TaskReactionMutationResponse>(
    `/api/v1/tasks/${encodeURIComponent(taskId)}/reactions/${encodeURIComponent(emoji)}${qs}`,
    "DELETE",
  );
}

export function addCommentReaction(
  taskId: TaskPublicId,
  commentId: TaskCommentId,
  emoji: ReactionEmoji,
  workspaceId?: WorkspaceId,
) {
  const qs = workspaceId
    ? `?workspaceId=${encodeURIComponent(workspaceId)}`
    : "";
  return apiRequest<TaskReactionMutationResponse>(
    `/api/v1/tasks/${encodeURIComponent(taskId)}/comments/${encodeURIComponent(commentId)}/reactions${qs}`,
    "POST",
    { emoji },
  );
}

export function removeCommentReaction(
  taskId: TaskPublicId,
  commentId: TaskCommentId,
  emoji: ReactionEmoji,
  workspaceId?: WorkspaceId,
) {
  const qs = workspaceId
    ? `?workspaceId=${encodeURIComponent(workspaceId)}`
    : "";
  return apiRequest<TaskReactionMutationResponse>(
    `/api/v1/tasks/${encodeURIComponent(taskId)}/comments/${encodeURIComponent(commentId)}/reactions/${encodeURIComponent(emoji)}${qs}`,
    "DELETE",
  );
}
