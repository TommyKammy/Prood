import { extractAndValidateMarkdownImageRefsInTx } from "../attachments.js";
import { taskPlacementOperations } from "./task-placements.js";
import {
  CONTRACT_VERSION,
  type CopyTaskRequest,
  type CreateTaskRequest,
  type DeleteTaskResponse,
  type MoveTaskRequest,
  type ReorderTaskRequest,
  type TaskListResponse,
  type TaskDetailResponse,
  type TaskResponse,
  type TaskSearchItemDto,
  type TaskSearchMatchKind,
  type TaskSearchResponse,
  type UpdateTaskRequest,
} from "@prood/contracts";
import {
  canManageProject,
  canReadProject,
  canWriteProjectTasks,
  canonicalizeIdempotencyPayload,
  compareSortOrder,
  DEFAULT_WORKSPACE_TIMEZONE,
  formatIssueKey,
  generateInitialSortOrders,
  generateSortOrderBetween,
  isValidEntityId,
  formatDateInTimezone,
  isValidIsoDate,
  workLogInputFields,
  isValidIsoTimestamp,
  isValidTaskDateRange,
  isTaskKind,
  isValidTaskProgress,
  needsRebalance,
  normalizeIdempotencyKey,
  parseIssueKey,
  resolveTaskFilter,
  type AuditActorContext,
  type CycleId,
  type ProjectId,
  type ProjectRole,
  type RawTaskFilterInput,
  type SectionId,
  type StatusId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type {
  ProjectRecord,
  ProjectStatusRecord,
  TaskIssueKeyView,
  TaskRecord,
  TransactionRepositories,
} from "../persistence.js";
import {
  hydrateTasksCustomFieldsInTx,
  MAX_PARENT_HOPS,
  resolveActorProjectRole,
  resolveAssigneeDisplayNames,
  resolveTaskEffectiveProject,
  toAppliedTaskFilterDto,
  toTaskDto,
} from "../work-helpers.js";
import {
  areCustomFieldValuesEqual,
  type CustomFieldValue,
} from "@prood/domain";
import {
  resolveWorkspaceReferenceDate,
  type Delivery,
} from "../automation.js";
import {
  applyTaskCustomFieldsInTx,
  resolveStatusInput,
  collectCarryOverCustomFieldsInTx,
  resolveCustomFieldFiltersInTx,
} from "./custom-fields-use-cases.js";
import type { IssueKeyHelpers } from "./issue-keys-use-cases.js";
import {
  autoFollowInTx,
  notifyTaskFollowersInTx,
  notifyTaskRecipientsInTx,
  resolveReadableMentionedUsersInTx,
} from "./task-followers-use-cases.js";
import { stripMarkdownForSnippet } from "@prood/domain";
import type { TriggerTaskRecurrenceOnCompleteFn } from "./recurrence-use-cases.js";
import {
  fail,
  IdempotencyRaceRollbackError,
  isPlainObject,
  MAX_IDEMPOTENCY_RACE_RETRIES,
  MAX_START_LOCK_RETRIES,
  RebalanceRequiredRetryError,
  RollbackWorkResultError,
  runWorkTx,
  StartLockOrderRetryError,
  TASK_CREATE_OPERATION,
  type ResolvedTaskContext,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";

const MAX_TASK_DESCRIPTION_LENGTH = 100_000;

interface ValidatedCreateTaskInput {
  readonly completed: boolean;
  readonly insertBeforeTaskId?: TaskPublicId;
  readonly title: string;
  readonly description: string;
  readonly inheritParentProject: boolean | undefined;
  readonly explicitParentTaskId: TaskPublicId | null;
  readonly explicitParentTaskRef: string | null;
  readonly statusId: StatusId | null | undefined;
  readonly sectionId: SectionId | null | undefined;
  readonly cycleId: CycleId | null | undefined;
  readonly triageState: "none" | "pending" | undefined;
  readonly assigneeId: UserId | null | undefined;
  readonly estimateHours?: number | null;
  readonly startOn: string | null | undefined;
  readonly dueOn: string | null | undefined;
  readonly taskKind: CreateTaskRequest["taskKind"];
  readonly progress: number | undefined;
  readonly customFields: CreateTaskRequest["customFields"];
  readonly idempotencyKey: string | null;
}

export type CreateTaskTarget =
  | { kind: "projectId"; projectId: ProjectId }
  | { kind: "projectRef"; projectRef: string; workspaceId?: WorkspaceId };

export type CreateTaskInTxFn = (
  repos: TransactionRepositories,
  actor: AuditActorContext,
  target: CreateTaskTarget,
  input: CreateTaskRequest,
  options?: {
    didRebalance?: boolean;
    automationCause?: Delivery;
    skipRequiredCustomFields?: boolean;
    submittedBy?: UserId;
    skipMediaValidation?: boolean;
    skipMentionNotifications?: boolean;
  },
) => Promise<WorkUseCaseResult<TaskResponse>>;

async function workLogDetails(repos: TransactionRepositories, task: TaskRecord, user: UserId, admin: boolean) {
  const entries = (task.workLogs ?? []).filter(entry => admin || entry.person === user);
  const ids = new Set(entries.flatMap(entry => [entry.person,...(entry.history ?? []).map(h => h.by)]));
  const people = await repos.users.findByIds([...ids]);
  return { entries, names: Object.fromEntries([...people].map(([id,person]) => [id,person.displayName])) };
}

function validEstimate(value: unknown) {
  return value == null || (typeof value === "number" && Number.isFinite(value) &&
    value >= 0 && value <= 100000 && Number(value.toFixed(2)) === value);
}

export function createTaskUseCases(
  runtime: WorkRuntime,
  issueKeyHelpers: IssueKeyHelpers,
  hooks?: {
    onTaskCompletedInTx?: TriggerTaskRecurrenceOnCompleteFn;
  },
) {
  const {
    deps,
    trackedUow,
    appendOutbox,
    rebalanceSiblingsInOwnTx,
    collectAllDescendantsInTx,
    collectSameProjectDescendantsInTx,
    propagateSectionToLockedSameProjectDescendantsInTx,
    lockTaskChainInTx,
    resolveProjectRefInTx,
    resolveReadableProjectRefInTx,
    evaluateProjectAuthz,
    buildProjectTaskListInTx,
    loadTaskContextInTx,
    resolveTaskRefInTx,
    verifyCrossProjectParentReadableInTx,
    checkAuditBackpressure,
  } = runtime;
  // A denied descendant check occurs after the tentative move. Persist only the
  // refusal, in a fresh transaction after the parent and its values roll back.
  class MoveDenied extends RollbackWorkResultError<TaskResponse> {
    constructor(readonly audit: Parameters<typeof appendOutbox>[1]) {
      super(fail(403, "FORBIDDEN", "error.forbidden"));
    }
  }

  const {
    partitionMovingSubtreeInTx,
    remapMovingSubtreeStatusesInTx,
    assignMissingKeysForSubtreeInTx,
    insertTaskAndIssueKeyInTx,
  } = issueKeyHelpers;

  async function appendPropagatedSectionOutboxInTx(
    repos: TransactionRepositories,
    params: {
      workspaceId: WorkspaceId;
      projectId: ProjectId;
      actor: AuditActorContext;
      propagated: ReadonlyArray<{ taskId: TaskPublicId; taskVersion: number }>;
      sectionId: SectionId | null;
    },
  ): Promise<void> {
    for (const item of params.propagated) {
      await appendOutbox(repos, {
        workspaceId: params.workspaceId,
        projectId: params.projectId,
        eventType: "task.updated",
        action: "task.update",
        outcome: "succeeded",
        actor: params.actor,
        targetType: "task",
        targetId: item.taskId,
        reasonCode: null,
        payload: {
          taskId: item.taskId,
          taskVersion: item.taskVersion,
          projectId: params.projectId,
          changes: { sectionId: params.sectionId },
        },
      });
    }
  }

  async function searchWorkspaceInTx(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    workspaceId: WorkspaceId,
    input: {
      trimmedQuery: string;
      projectRef?: string;
      limit: number;
    },
  ): Promise<WorkUseCaseResult<TaskSearchItemDto[]>> {
    const allProjects = await repos.projects.listByWorkspace(workspaceId);
    const readableProjects: ProjectRecord[] = [];
    for (const project of allProjects) {
      const role = await resolveActorProjectRole(repos, actor.userId, project);
      const searchAuthz = await evaluateProjectAuthz(repos, actor, project, {
        resourceType: "task",
        resourceId: project.id,
        resourceVersion: project.version,
        action: "search",
        legacyAllowed: canReadProject(role),
        entryPoint: "search",
      });
      if (searchAuthz.allowed) {
        readableProjects.push(project);
      }
    }
    const readableIds = new Set(readableProjects.map((p) => p.id));

    let scope: Awaited<ReturnType<typeof placements.searchScope>> | undefined;
    let allowedProjects = readableProjects;
    if (input.projectRef !== undefined && input.projectRef.trim() !== "") {
      const scopedProject = await resolveProjectRefInTx(
        repos,
        workspaceId,
        input.projectRef,
      );
      if (!scopedProject || !readableIds.has(scopedProject.id)) {
        await appendOutbox(repos, {
          workspaceId,
          projectId: scopedProject?.id ?? null,
          eventType: "task.search.denied",
          action: "task.search",
          outcome: "denied",
          actor,
          targetType: "project",
          targetId: scopedProject?.id ?? input.projectRef.trim(),
          reasonCode: "FORBIDDEN",
          payload: { workspaceId, projectRef: input.projectRef.trim() },
        });
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      scope = await placements.searchScope(repos, actor, scopedProject);
      const ids = scope.projects;
      allowedProjects = readableProjects.filter(p => ids.has(p.id));
    }

    const allowedProjectMap = new Map<ProjectId, ProjectRecord>(
      allowedProjects.map((p) => [p.id, p]),
    );
    const allowedProjectIds = Array.from(allowedProjectMap.keys());
    const activeNamespaces = await repos.issueKeys.findNamespacesByProjectIds(
      allowedProjectIds,
    );
    const devProjectIds = new Set<ProjectId>(
      activeNamespaces
        .map((ns) => ns.projectId)
        .filter((id): id is ProjectId => id !== null),
    );

    let exactEntry: {
      task: TaskRecord;
      effectiveProjectId: ProjectId;
      matchKind: TaskSearchMatchKind;
    } | null = null;

    if (isValidEntityId("tsk", input.trimmedQuery)) {
      const candidate = await repos.tasks.findById(input.trimmedQuery);
      if (candidate && candidate.workspaceId === workspaceId) {
        const resolved = await resolveTaskEffectiveProject(repos, candidate);
        if (resolved && allowedProjectMap.has(resolved.project.id) && (!scope || scope.includes(candidate.id, resolved.project.id))) {
          exactEntry = {
            task: candidate,
            effectiveProjectId: resolved.project.id,
            matchKind: "exact_id",
          };
        }
      }
    } else {
      const parsedKey = parseIssueKey(input.trimmedQuery.normalize("NFKC"));
      if (parsedKey) {
        const candidateId = await repos.issueKeys.findTaskIdByWorkspaceKey(
          workspaceId,
          parsedKey.prefix,
          parsedKey.number,
        );
        if (candidateId) {
          const candidate = await repos.tasks.findById(candidateId);
          if (candidate && candidate.workspaceId === workspaceId) {
            const resolved = await resolveTaskEffectiveProject(repos, candidate);
            if (resolved && allowedProjectMap.has(resolved.project.id) && (!scope || scope.includes(candidate.id, resolved.project.id))) {
              exactEntry = {
                task: candidate,
                effectiveProjectId: resolved.project.id,
                matchKind: "exact_key",
              };
            }
          }
        }
      }
    }

    const selected: Array<{
      task: TaskRecord;
      effectiveProjectId: ProjectId;
      matchKind: TaskSearchMatchKind;
    }> = [];
    const seenTaskIds = new Set<TaskPublicId>();
    if (exactEntry) {
      selected.push(exactEntry);
      seenTaskIds.add(exactEntry.task.id);
    }

    const pageSize = Math.min(Math.max(input.limit * 4, 50), 200);
    let cursor: { updatedAt: string; id: TaskPublicId } | undefined;
    const resolvedProjectCache = new Map<TaskPublicId, ProjectRecord | null>();

    while (selected.length < input.limit) {
      const textCandidates = await repos.tasks.searchInWorkspace({
        workspaceId,
        allowedProjectIds,
        placementScope: scope?.placementScope,
        query: input.trimmedQuery,
        limit: pageSize,
        ...(cursor ? { before: cursor } : {}),
      });
      if (textCandidates.length === 0) {
        break;
      }

      for (const candidate of textCandidates) {
        if (selected.length >= input.limit) {
          break;
        }
        if (seenTaskIds.has(candidate.id)) {
          continue;
        }
        seenTaskIds.add(candidate.id);
        let effectiveProject: ProjectRecord | null = null;
        if (candidate.projectId) {
          effectiveProject = allowedProjectMap.get(candidate.projectId) ?? null;
        } else if (resolvedProjectCache.has(candidate.id)) {
          effectiveProject = resolvedProjectCache.get(candidate.id) ?? null;
        } else {
          const resolved = await resolveTaskEffectiveProject(repos, candidate);
          effectiveProject = resolved
            ? (allowedProjectMap.get(resolved.project.id) ?? null)
            : null;
          resolvedProjectCache.set(candidate.id, effectiveProject);
        }
        if (!effectiveProject || (scope && !scope.includes(candidate.id, effectiveProject.id))) {
          continue;
        }
        selected.push({
          task: candidate,
          effectiveProjectId: effectiveProject.id,
          matchKind: "text",
        });
      }

      if (textCandidates.length < pageSize) {
        break;
      }
      const last = textCandidates[textCandidates.length - 1]!;
      cursor = { updatedAt: last.updatedAt, id: last.id };
    }

    const [issueKeysByTaskId, assigneeNames, approvalStatuses, customFieldsByTaskId] =
      await Promise.all([
        repos.issueKeys.findByTaskIds(selected.map((s) => s.task.id)),
        resolveAssigneeDisplayNames(
          repos,
          selected.map((s) => s.task),
        ),
        repos.taskApprovals.latestStatusByTaskIds(
          workspaceId,
          selected.map((s) => s.task.id),
        ),
        hydrateTasksCustomFieldsInTx(
          repos,
          selected.map((s) => ({
            id: s.task.id,
            effectiveProjectId: s.effectiveProjectId,
          })),
        ),
      ]);

    return {
      ok: true,
      data: selected.map((entry) => ({
        matchKind: entry.matchKind,
        task: toTaskDto(
          entry.task,
          entry.effectiveProjectId,
          issueKeysByTaskId.get(entry.task.id) ?? null,
          devProjectIds.has(entry.effectiveProjectId),
          entry.task.assigneeId
            ? (assigneeNames.get(entry.task.assigneeId) ?? null)
            : undefined,
          approvalStatuses.get(entry.task.id),
          customFieldsByTaskId.get(entry.task.id),
        ),
      })),
    };
  }

  function validateCreateTaskInput(
    actor: AuditActorContext,
    input: CreateTaskRequest,
    allowAutomationChannel = false,
  ):
    | { ok: true; value: ValidatedCreateTaskInput }
    | { ok: false; failure: WorkUseCaseResult<TaskResponse> } {
    if (actor.channel === "automation" && !allowAutomationChannel) {
      return { ok: false, failure: fail(403, "FORBIDDEN", "error.forbidden") };
    }
    if (!isPlainObject(input)) {
      return { ok: false, failure: fail(400, "VALIDATION_ERROR", "error.validation") };
    }
    if (input.insertBeforeTaskId !== undefined &&
        (typeof input.insertBeforeTaskId !== "string" || !isValidEntityId("tsk", input.insertBeforeTaskId))) {
      return { ok: false, failure: fail(400, "VALIDATION_ERROR", "error.validation") };
    }
    const title = typeof input.title === "string" ? input.title.trim() : "";
    if (!title) {
      return { ok: false, failure: fail(400, "VALIDATION_ERROR", "error.validation") };
    }
    if (
      input.description !== undefined &&
      (typeof input.description !== "string" ||
        input.description.length > MAX_TASK_DESCRIPTION_LENGTH)
    ) {
      return { ok: false, failure: fail(400, "VALIDATION_ERROR", "error.validation") };
    }
    if (
      input.inheritParentProject !== undefined &&
      typeof input.inheritParentProject !== "boolean"
    ) {
      return { ok: false, failure: fail(400, "VALIDATION_ERROR", "error.validation") };
    }
    if (
      input.parentTaskId !== undefined &&
      input.parentTaskId !== null &&
      (typeof input.parentTaskId !== "string" ||
        !isValidEntityId("tsk", input.parentTaskId))
    ) {
      return { ok: false, failure: fail(400, "VALIDATION_ERROR", "error.validation") };
    }
    if (
      input.parentTaskRef !== undefined &&
      input.parentTaskRef !== null &&
      (typeof input.parentTaskRef !== "string" ||
        input.parentTaskRef.trim() === "")
    ) {
      return { ok: false, failure: fail(400, "VALIDATION_ERROR", "error.validation") };
    }
    if (
      input.statusId !== undefined &&
      input.statusId !== null &&
      (typeof input.statusId !== "string" ||
        !isValidEntityId("sts", input.statusId))
    ) {
      return { ok: false, failure: fail(400, "VALIDATION_ERROR", "error.validation") };
    }
    if (
      input.sectionId !== undefined &&
      input.sectionId !== null &&
      (typeof input.sectionId !== "string" ||
        !isValidEntityId("sec", input.sectionId))
    ) {
      return { ok: false, failure: fail(400, "VALIDATION_ERROR", "error.validation") };
    }
    if (
      input.cycleId !== undefined &&
      input.cycleId !== null &&
      (typeof input.cycleId !== "string" ||
        !isValidEntityId("cyc", input.cycleId))
    ) {
      return { ok: false, failure: fail(400, "VALIDATION_ERROR", "error.validation") };
    }
    if (
      input.triageState !== undefined &&
      input.triageState !== "none" &&
      input.triageState !== "pending"
    ) {
      return { ok: false, failure: fail(400, "VALIDATION_ERROR", "error.validation") };
    }
    if (
      input.assigneeId !== undefined &&
      input.assigneeId !== null &&
      (typeof input.assigneeId !== "string" ||
        !isValidEntityId("usr", input.assigneeId))
    ) {
      return { ok: false, failure: fail(400, "VALIDATION_ERROR", "error.validation") };
    }
    if (
      input.startOn !== undefined &&
      input.startOn !== null &&
      (typeof input.startOn !== "string" || !isValidIsoDate(input.startOn))
    ) {
      return { ok: false, failure: fail(400, "VALIDATION_ERROR", "error.validation") };
    }
    if (
      input.dueOn !== undefined &&
      input.dueOn !== null &&
      (typeof input.dueOn !== "string" || !isValidIsoDate(input.dueOn))
    ) {
      return { ok: false, failure: fail(400, "VALIDATION_ERROR", "error.validation") };
    }
    if (!isValidTaskDateRange(input.startOn ?? null, input.dueOn ?? null)) {
      return {
        ok: false,
        failure: fail(400, "VALIDATION_ERROR", "error.invalidDateRange"),
      };
    }
    if (!validEstimate(input.estimateHours)) {
      return { ok: false, failure: fail(400, "VALIDATION_ERROR", "error.validation") };
    }
    if (input.taskKind !== undefined && !isTaskKind(input.taskKind)) {
      return { ok: false, failure: fail(400, "VALIDATION_ERROR", "error.validation") };
    }
    if (input.progress !== undefined && !isValidTaskProgress(input.progress)) {
      return { ok: false, failure: fail(400, "VALIDATION_ERROR", "error.validation") };
    }

    let idempotencyKey: string | null = null;
    if (input.idempotencyKey !== undefined) {
      if (typeof input.idempotencyKey !== "string") {
        return { ok: false, failure: fail(400, "VALIDATION_ERROR", "error.validation") };
      }
      idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
      if (!idempotencyKey) {
        return { ok: false, failure: fail(400, "VALIDATION_ERROR", "error.validation") };
      }
    }
    if (input.completed !== undefined && typeof input.completed !== "boolean") {
      return { ok: false, failure: fail(400, "VALIDATION_ERROR", "error.validation") };
    }
    if (
      input.customFields !== undefined &&
      !isPlainObject(input.customFields)
    ) {
      return { ok: false, failure: fail(400, "VALIDATION_ERROR", "error.validation") };
    }

    return {
      ok: true,
      value: {
        title,
        description:
          typeof input.description === "string" ? input.description : "",
        inheritParentProject: input.inheritParentProject,
        insertBeforeTaskId: input.insertBeforeTaskId,
        explicitParentTaskId: input.parentTaskId ?? null,
        explicitParentTaskRef:
          input.parentTaskRef !== undefined && input.parentTaskRef !== null
            ? input.parentTaskRef.trim()
            : null,
        statusId: input.statusId,
        sectionId: input.sectionId,
        cycleId: input.cycleId,
        triageState: input.triageState,
        assigneeId: input.assigneeId,
        estimateHours: input.estimateHours,
        startOn: input.startOn,
        dueOn: input.dueOn,
        taskKind: input.taskKind,
        progress: input.progress,
        completed: input.completed === true,
        customFields: input.customFields,
        idempotencyKey,
      },
    };
  }

  async function executeCreateTaskInTx(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    target: CreateTaskTarget,
    validated: ValidatedCreateTaskInput,
    didRebalance: boolean,
    automationCause?: Delivery,
    skipRequiredCustomFields = false,
    submittedBy?: UserId,
    skipMediaValidation = false,
    skipMentionNotifications = false,
  ): Promise<WorkUseCaseResult<TaskResponse>> {
    const {
      title,
      description,
      inheritParentProject,
      explicitParentTaskId,
      explicitParentTaskRef,
      statusId,
      sectionId,
      cycleId,
      triageState,
      assigneeId: inputAssigneeId,
      estimateHours,
      startOn,
      dueOn,
      taskKind,
      progress,
      customFields,
      idempotencyKey,
    } = validated;
    const input = {
      title,
      description,
      inheritParentProject,
      statusId,
      sectionId,
      cycleId,
      triageState,
      assigneeId: inputAssigneeId,
      estimateHours,
      startOn,
      dueOn,
      taskKind,
      progress,
    };

    let effectiveProject: ProjectRecord;
    let initialRole: ProjectRole | null;
    let preAuthzDualDeny: {
      reasonCode: string | undefined;
      policyRevision: number | undefined;
    } | null = null;

    if (target.kind === "projectId") {
      const loadedProject = await repos.projects.findById(target.projectId);
      if (!loadedProject) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      effectiveProject = loadedProject;
      initialRole = await resolveActorProjectRole(
        repos,
        actor.userId,
        effectiveProject,
      );
      const preAuthz = await evaluateProjectAuthz(repos, actor, effectiveProject, {
        resourceType: "task",
        resourceId: effectiveProject.id,
        resourceVersion: effectiveProject.version,
        action: "read",
        legacyAllowed: canReadProject(initialRole),
      });
      if (!preAuthz.allowed) {
        if (preAuthz.deniedByDualEnforcement) {
          preAuthzDualDeny = {
            reasonCode: preAuthz.reasonCode,
            policyRevision: preAuthz.policyRevision,
          };
        }
        initialRole = null;
      }
    } else {
      const resolvedProject =
        await resolveReadableProjectRefInTx<TaskResponse>(
          repos,
          actor,
          target.projectRef,
          {
            ...(target.workspaceId !== undefined
              ? { workspaceId: target.workspaceId }
              : {}),
          },
        );
      if (!resolvedProject.found) {
        if (resolvedProject.deniedProject) {
          const existingReplay =
            idempotencyKey && actor.userId
              ? await repos.idempotency.findByKey(
                  actor.userId,
                  submittedBy ? "task.create.form" : TASK_CREATE_OPERATION,
                  idempotencyKey,
                )
              : null;
          if (
            existingReplay &&
            existingReplay.projectId === resolvedProject.deniedProject.id
          ) {
            await appendOutbox(repos, {
              workspaceId: resolvedProject.deniedProject.workspaceId,
              projectId: resolvedProject.deniedProject.id,
              eventType: "task.read.denied",
              action: "task.read",
              outcome: "denied",
              actor,
              targetType: "task",
              targetId: existingReplay.targetId,
              reasonCode: "FORBIDDEN",
              payload: {
                taskId: existingReplay.targetId,
                projectId: resolvedProject.deniedProject.id,
              },
            });
          } else {
            await appendOutbox(repos, {
              workspaceId: resolvedProject.deniedProject.workspaceId,
              projectId: resolvedProject.deniedProject.id,
              eventType: "task.create.denied",
              action: "task.create",
              outcome: "denied",
              actor,
              targetType: "project",
              targetId: resolvedProject.deniedProject.id,
              reasonCode: "FORBIDDEN",
              payload: { title, parentTaskId: explicitParentTaskId },
            });
          }
        }
        return resolvedProject.failure;
      }
      effectiveProject = resolvedProject.project;
      initialRole = resolvedProject.role;
    }

    // Positional inserts serialize with reorders before reading the sibling interval.
    const { insertBeforeTaskId } = validated;
    const lockedProject = insertBeforeTaskId
      ? await repos.projects.findByIdForUpdate(effectiveProject.id)
      : await repos.projects.lockForTaskWrite(effectiveProject.id);
    if (!lockedProject) {
      return fail(404, "NOT_FOUND", "error.notFound");
    }

    let resolvedParentTaskId: TaskPublicId | null = explicitParentTaskId;
    let parentLocked: {
      task: TaskRecord;
      project: ProjectRecord;
      depth: number;
    } | null = null;
    let parentDepth = 0;

    if (explicitParentTaskRef !== null) {
      const resolvedParent = await resolveTaskRefInTx<TaskResponse>(
        repos,
        actor,
        explicitParentTaskRef,
        {
          workspaceId: effectiveProject.workspaceId,
          lockForWrite: true,
        },
      );
      if (!resolvedParent.found) {
        if (resolvedParent.deniedTarget) {
          await appendOutbox(repos, {
            workspaceId:
              resolvedParent.deniedTarget.effectiveProject.workspaceId,
            projectId: resolvedParent.deniedTarget.effectiveProject.id,
            eventType: "task.read.denied",
            action: "task.read",
            outcome: "denied",
            actor,
            targetType: "task",
            targetId: resolvedParent.deniedTarget.task.id,
            reasonCode: "FORBIDDEN",
            payload: {
              taskId: resolvedParent.deniedTarget.task.id,
              projectId: resolvedParent.deniedTarget.effectiveProject.id,
            },
          });
        }
        return resolvedParent.failure;
      }
      const parentReadAuthz = await evaluateProjectAuthz(
        repos,
        actor,
        resolvedParent.ctx.effectiveProject,
        {
          resourceType: "task",
          resourceId: resolvedParent.ctx.task.id,
          resourceVersion: resolvedParent.ctx.task.version,
          action: "read",
          legacyAllowed: canReadProject(resolvedParent.ctx.role),
        },
      );
      if (!parentReadAuthz.allowed) {
        await appendOutbox(repos, {
          workspaceId: resolvedParent.ctx.effectiveProject.workspaceId,
          projectId: resolvedParent.ctx.effectiveProject.id,
          eventType: "task.read.denied",
          action: "task.read",
          outcome: "denied",
          actor,
          targetType: "task",
          targetId: resolvedParent.ctx.task.id,
          reasonCode: parentReadAuthz.deniedByDualEnforcement
            ? "ACCESSKIT_DUAL_DENY"
            : "FORBIDDEN",
          payload: {
            taskId: resolvedParent.ctx.task.id,
            projectId: resolvedParent.ctx.effectiveProject.id,
            ...(parentReadAuthz.deniedByDualEnforcement
              ? {
                  accessKitReasonCode: parentReadAuthz.reasonCode,
                  policyRevision: parentReadAuthz.policyRevision,
                }
              : {}),
          },
        });
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        explicitParentTaskId !== null &&
        resolvedParent.ctx.task.id !== explicitParentTaskId
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      resolvedParentTaskId = resolvedParent.ctx.task.id;
    }

    if (resolvedParentTaskId) {
      parentLocked = await lockTaskChainInTx(repos, resolvedParentTaskId);
      if (!parentLocked) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (parentLocked.project.id !== effectiveProject.id) {
        const parentAccessFailure =
          await verifyCrossProjectParentReadableInTx<TaskResponse>(
            repos,
            actor,
            resolvedParentTaskId,
            parentLocked.project,
          );
        if (parentAccessFailure) {
          return parentAccessFailure;
        }
      }
      parentDepth = parentLocked.depth;
    }

    const storedProjectId =
      resolvedParentTaskId && input.inheritParentProject !== false
        ? null
        : effectiveProject.id;

    const requestFingerprint =
      idempotencyKey !== null
        ? canonicalizeIdempotencyPayload({
            projectId: effectiveProject.id,
            ...(insertBeforeTaskId ? { insertBeforeTaskId } : {}),
            parentTaskId: resolvedParentTaskId,
            inheritParentProject: resolvedParentTaskId
              ? input.inheritParentProject !== false
              : false,
            title,
            description,
            statusId:
              input.statusId === undefined ? "__default__" : input.statusId,
            ...(input.sectionId !== undefined
              ? { sectionId: input.sectionId }
              : {}),
            ...(input.cycleId !== undefined
              ? { cycleId: input.cycleId }
              : {}),
            ...(input.triageState !== undefined
              ? { triageState: input.triageState }
              : {}),
            assigneeId: input.assigneeId ?? null,
            ...(input.startOn !== undefined && input.startOn !== null
              ? { startOn: input.startOn }
              : {}),
            ...(estimateHours != null ? { estimateHours } : {}),
            dueOn: input.dueOn ?? null,
            ...(input.taskKind !== undefined
              ? { taskKind: input.taskKind }
              : {}),
            ...(input.progress !== undefined
              ? { progress: input.progress }
              : {}),
            ...(validated.completed && { completed: true }),
            ...(customFields !== undefined ? { customFields } : {}),
          })
        : null;

    if (idempotencyKey !== null && actor.userId !== null) {
      const existing = await repos.idempotency.findByKey(
        actor.userId,
        submittedBy ? "task.create.form" : TASK_CREATE_OPERATION,
        idempotencyKey,
      );
      if (existing) {
        if (!canReadProject(initialRole)) {
          await appendOutbox(repos, {
            workspaceId: effectiveProject.workspaceId,
            projectId: effectiveProject.id,
            eventType: "task.read.denied",
            action: "task.read",
            outcome: "denied",
            actor,
            targetType: "task",
            targetId: existing.targetId,
            reasonCode: preAuthzDualDeny ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN",
            payload: {
              taskId: existing.targetId,
              projectId: effectiveProject.id,
              ...(preAuthzDualDeny
                ? {
                    accessKitReasonCode: preAuthzDualDeny.reasonCode,
                    policyRevision: preAuthzDualDeny.policyRevision,
                  }
                : {}),
            },
          });
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (existing.requestFingerprint !== requestFingerprint) {
          return fail(409, "CONFLICT", "error.idempotencyConflict");
        }

        const liveCtx = await loadTaskContextInTx(
          repos,
          actor,
          existing.targetId as TaskPublicId,
        );
        if (!liveCtx) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const liveReadAuthz = await evaluateProjectAuthz(
          repos,
          actor,
          liveCtx.effectiveProject,
          {
            resourceType: "task",
            resourceId: liveCtx.task.id,
            resourceVersion: liveCtx.task.version,
            action: "read",
            legacyAllowed: canReadProject(liveCtx.role),
          },
        );
        if (!liveReadAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: liveCtx.effectiveProject.workspaceId,
            projectId: liveCtx.effectiveProject.id,
            eventType: "task.read.denied",
            action: "task.read",
            outcome: "denied",
            actor,
            targetType: "task",
            targetId: liveCtx.task.id,
            reasonCode: liveReadAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: {
              taskId: liveCtx.task.id,
              projectId: liveCtx.effectiveProject.id,
              ...(liveReadAuthz.deniedByDualEnforcement
                ? {
                    accessKitReasonCode: liveReadAuthz.reasonCode,
                    policyRevision: liveReadAuthz.policyRevision,
                  }
                : {}),
            },
          });
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const [
          liveIssueKey,
          liveActiveNamespace,
          assigneeNames,
          approvalStatuses,
          customFieldsByTaskId,
        ] = await Promise.all([
          repos.issueKeys.findByTaskId(liveCtx.task.id),
          repos.issueKeys.findNamespaceByProjectId(liveCtx.effectiveProject.id),
          resolveAssigneeDisplayNames(repos, [liveCtx.task]),
          repos.taskApprovals.latestStatusByTaskIds(liveCtx.task.workspaceId, [
            liveCtx.task.id,
          ]),
          hydrateTasksCustomFieldsInTx(repos, [
            {
              id: liveCtx.task.id,
              effectiveProjectId: liveCtx.effectiveProject.id,
            },
          ]),
        ]);
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            task: toTaskDto(
              liveCtx.task,
              liveCtx.effectiveProject.id,
              liveIssueKey,
              liveActiveNamespace !== null,
              liveCtx.task.assigneeId
                ? (assigneeNames.get(liveCtx.task.assigneeId) ?? null)
                : undefined,
              approvalStatuses.get(liveCtx.task.id),
              customFieldsByTaskId.get(liveCtx.task.id),
            ),
            idempotentReplay: true,
          },
        };
      }
    }

    if (parentLocked && parentLocked.project.id !== effectiveProject.id) {
      return fail(400, "VALIDATION_ERROR", "error.validation");
    }

    if (storedProjectId === null && parentDepth + 1 >= MAX_PARENT_HOPS) {
      return fail(400, "VALIDATION_ERROR", "error.validation");
    }

    const writeAuthz = await evaluateProjectAuthz(
      repos,
      actor,
      effectiveProject,
      {
        resourceType: "task",
        resourceId: effectiveProject.id,
        resourceVersion: effectiveProject.version,
        action: "write",
        legacyAllowed: canWriteProjectTasks(initialRole),
      },
    );
    if (!writeAuthz.allowed) {
      await appendOutbox(repos, {
        workspaceId: effectiveProject.workspaceId,
        projectId: effectiveProject.id,
        eventType: "task.create.denied",
        action: "task.create",
        outcome: "denied",
        actor,
        targetType: "project",
        targetId: effectiveProject.id,
        reasonCode: writeAuthz.deniedByDualEnforcement
          ? "ACCESSKIT_DUAL_DENY"
          : "FORBIDDEN",
        payload: {
          title,
          parentTaskId: resolvedParentTaskId,
          ...(writeAuthz.deniedByDualEnforcement
            ? {
                accessKitReasonCode: writeAuthz.reasonCode,
                policyRevision: writeAuthz.policyRevision,
              }
            : {}),
        },
      });
      return fail(403, "FORBIDDEN", "error.forbidden");
    }

    if (description && !skipMediaValidation) {
      const mediaViolation = await extractAndValidateMarkdownImageRefsInTx(
        repos,
        actor,
        effectiveProject.workspaceId,
        "",
        description,
        deps.authzEvaluator,
      );
      if (mediaViolation) {
        return fail(422, "INVALID_MEDIA_REFERENCE", "error.invalidMediaReference", {
          details: { reason: mediaViolation },
        });
      }
    }

    const workflow = await resolveStatusInput(repos, effectiveProject.id, input.statusId, customFields);
    if (!workflow) return fail(400, "VALIDATION_ERROR", "error.validation");
    let resolvedStatusId: CreateTaskRequest["statusId"] = workflow.statusId ?? null;
    if (resolvedStatusId) {
      const status = await repos.statuses.findById(resolvedStatusId);
      if (!status || status.projectId !== effectiveProject.id) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
    } else if (workflow.statusId === undefined) {
      const projectStatuses = await repos.statuses.listByProject(
        effectiveProject.id,
      );
      resolvedStatusId = projectStatuses[0]?.id ?? null;
    }

    const resolvedSectionId: CreateTaskRequest["sectionId"] | undefined =
      input.sectionId !== undefined
        ? input.sectionId
        : resolvedParentTaskId !== null &&
            parentLocked !== null &&
            parentLocked.project.id === effectiveProject.id
          ? (parentLocked.task.sectionId ?? undefined)
          : undefined;
    if (resolvedSectionId) {
      const section = await repos.sections.findById(resolvedSectionId);
      if (!section || section.projectId !== effectiveProject.id) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
    }

    if (cycleId !== undefined && cycleId !== null) {
      const cycle = await repos.devFlow.findCycleById(cycleId, {
        forUpdate: true,
      });
      if (
        !cycle ||
        cycle.projectId !== effectiveProject.id ||
        cycle.status === "completed"
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
    }

    const assigneeId = input.assigneeId ?? null;
    if (assigneeId) {
      const assigneeMembership = await repos.memberships.findByWorkspaceAndUser(
        effectiveProject.workspaceId,
        assigneeId,
      );
      if (!assigneeMembership) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
    }

    let interval: { left: string | null; right: string } | undefined;
    if (insertBeforeTaskId) {
      const siblings = resolvedParentTaskId
        ? await repos.tasks.listSubtasks(resolvedParentTaskId)
        : await repos.tasks.listTopLevelByProject(effectiveProject.id);
      const index = siblings.findIndex(item => item.id === insertBeforeTaskId);
      const anchor = siblings[index];
      if (!anchor || (anchor.projectId && anchor.projectId !== effectiveProject.id) ||
          anchor.sectionId !== (resolvedSectionId ?? null)) {
        return fail(409, "VERSION_CONFLICT", "error.versionConflict");
      }
      const access = await evaluateProjectAuthz(repos, actor, effectiveProject, {
        resourceType: "task", resourceId: anchor.id, resourceVersion: anchor.version,
        action: "read", legacyAllowed: canReadProject(initialRole),
      });
      if (!access.allowed) {
        await appendOutbox(repos, {
          workspaceId: effectiveProject.workspaceId, projectId: effectiveProject.id,
          eventType: "task.create.denied", action: "task.create", outcome: "denied",
          actor, targetType: "project", targetId: effectiveProject.id,
          reasonCode: access.deniedByDualEnforcement ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN",
          payload: {
            projectId: effectiveProject.id, changedFields: ["insertBeforeTaskId"],
            ...(access.deniedByDualEnforcement
              ? { accessKitReasonCode: access.reasonCode, policyRevision: access.policyRevision }
              : {}),
          },
        });
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      interval = { left: siblings[index - 1]?.sortOrder ?? null, right: anchor.sortOrder };
    }

    const { task, issueKey } = await insertTaskAndIssueKeyInTx(repos, {
      actor,
      interval,
      effectiveProject,
      storedProjectId,
      parentTaskId: resolvedParentTaskId,
      statusId: resolvedStatusId,
      ...(resolvedSectionId !== undefined ? { sectionId: resolvedSectionId } : {}),
      ...(cycleId !== undefined ? { cycleId } : {}),
      ...(triageState !== undefined ? { triageState } : {}),
      title,
      description,
      assigneeId,
      submittedBy,
      estimateHours,
      startOn: input.startOn ?? null,
      dueOn: input.dueOn ?? null,
      ...(input.taskKind !== undefined ? { taskKind: input.taskKind } : {}),
      ...(input.progress !== undefined ? { progress: input.progress } : {}),
      ...(validated.completed && { completed: true }),
      creationKind: resolvedParentTaskId ? "subtask" : "create",
      rebalanced: didRebalance,
      ...(automationCause ? { automationCause } : {}),
      afterInsertBeforeOutbox: async (createdTask) => {
        const cfApplied = await applyTaskCustomFieldsInTx(repos, {
          workspaceId: effectiveProject.workspaceId,
          projectId: effectiveProject.id,
          taskId: createdTask.id,
          updatedBy:
            submittedBy ?? (automationCause || skipRequiredCustomFields ? null : actor.userId),
          values: workflow.values,
          enforceAllRequired:
            automationCause === undefined && !skipRequiredCustomFields,
          nowIso: createdTask.createdAt,
        });
        if (!cfApplied.ok) {
          throw new RollbackWorkResultError(cfApplied.failure);
        }
        const cfHydrated = await hydrateTasksCustomFieldsInTx(repos, [
          { id: createdTask.id, effectiveProjectId: effectiveProject.id },
        ]);
        const afterCustomFields = cfHydrated.get(createdTask.id) ?? {};
        const referenceDate =
          Object.keys(afterCustomFields).length > 0
            ? await resolveWorkspaceReferenceDate(
                repos,
                effectiveProject.workspaceId,
                createdTask.createdAt,
              )
            : undefined;
        return { afterCustomFields, ...(referenceDate ? { referenceDate } : {}) };
      },
    });

    const creatorFollowerUserId = task.createdBy ?? submittedBy ?? actor.userId;
    await autoFollowInTx(repos, {
      taskId: task.id,
      workspaceId: effectiveProject.workspaceId,
      userId: creatorFollowerUserId,
      source: "creator",
      addedByUserId: creatorFollowerUserId,
      nowIso: task.createdAt,
    });
    if (assigneeId) {
      await autoFollowInTx(repos, {
        taskId: task.id,
        workspaceId: effectiveProject.workspaceId,
        userId: assigneeId,
        source: "assignee",
        addedByUserId: actor.userId,
        nowIso: task.createdAt,
      });
    }

    if (assigneeId && assigneeId !== actor.userId) {
      await notifyTaskRecipientsInTx(repos, deps, {
        workspaceId: effectiveProject.workspaceId,
        project: effectiveProject,
        task: { id: task.id, version: task.version, title: task.title, dueOn: task.dueOn },
        actor,
        kind: "task_assigned",
        emailKind: "task_assigned",
        recipientUserIds: [assigneeId],
        title: `Assigned: ${task.title}`,
        bodyPreview: task.title,
        sourceEventId: `task.created:${task.id}`,
        appendOutbox,
      });
    }

    if (task.description) {
      const mentionedIds = await resolveReadableMentionedUsersInTx(
        repos,
        effectiveProject.workspaceId,
        effectiveProject,
        task.description,
        { task, authzEvaluator: deps.authzEvaluator },
      );
      for (const mentionedUserId of mentionedIds) {
        await autoFollowInTx(repos, {
          taskId: task.id,
          workspaceId: effectiveProject.workspaceId,
          userId: mentionedUserId,
          source: "mention",
          addedByUserId: actor.userId,
          nowIso: task.createdAt,
        });
      }
      if (mentionedIds.length > 0 && !skipMentionNotifications) {
        await notifyTaskRecipientsInTx(repos, deps, {
          workspaceId: effectiveProject.workspaceId,
          project: effectiveProject,
          task: { id: task.id, version: task.version, title: task.title, dueOn: task.dueOn },
          actor,
          kind: "mention",
          emailKind: "mention",
          recipientUserIds: mentionedIds,
          title: `Mentioned in ${task.title}`,
          bodyPreview: stripMarkdownForSnippet(task.description).slice(0, 200),
          sourceEventId: `task.created:${task.id}`,
          appendOutbox,
        });
      }
    }

    const [assigneeNames, customFieldsByTaskId] = await Promise.all([
      resolveAssigneeDisplayNames(repos, [task]),
      hydrateTasksCustomFieldsInTx(repos, [
        { id: task.id, effectiveProjectId: effectiveProject.id },
      ], !!workflow.fieldId),
    ]);
    const taskDto = toTaskDto(
      task,
      effectiveProject.id,
      issueKey,
      true,
      task.assigneeId ? (assigneeNames.get(task.assigneeId) ?? null) : undefined,
      undefined,
      customFieldsByTaskId.get(task.id),
    );
    const responsePayload: TaskResponse = {
      contractVersion: CONTRACT_VERSION,
      task: taskDto,
    };

    if (
      idempotencyKey !== null &&
      actor.userId !== null &&
      requestFingerprint !== null
    ) {
      const inserted = await repos.idempotency.createIfAbsent({
        actorUserId: actor.userId,
        operation: submittedBy ? "task.create.form" : TASK_CREATE_OPERATION,
        idempotencyKey,
        requestFingerprint,
        workspaceId: effectiveProject.workspaceId,
        projectId: effectiveProject.id,
        targetType: "task",
        targetId: task.id,
        responseJson: JSON.stringify(responsePayload),
        createdAt: task.createdAt,
      });
      if (!inserted) {
        throw new IdempotencyRaceRollbackError();
      }
    }

    return {
      ok: true,
      data: {
        ...responsePayload,
        ...(idempotencyKey !== null ? { idempotentReplay: false } : {}),
      },
    };
  }

  async function createTaskInTx(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    target: CreateTaskTarget,
    input: CreateTaskRequest,
    options?: {
      didRebalance?: boolean;
      automationCause?: Delivery;
      skipRequiredCustomFields?: boolean;
      submittedBy?: UserId;
      skipMediaValidation?: boolean;
      skipMentionNotifications?: boolean;
    },
  ): Promise<WorkUseCaseResult<TaskResponse>> {
    const validated = validateCreateTaskInput(
      actor,
      input,
      options?.automationCause !== undefined,
    );
    if (!validated.ok) {
      return validated.failure;
    }
    return executeCreateTaskInTx(
      repos,
      actor,
      target,
      validated.value,
      options?.didRebalance ?? false,
      options?.automationCause,
      options?.skipRequiredCustomFields ?? false,
      options?.submittedBy,
      options?.skipMediaValidation ?? false,
      options?.skipMentionNotifications ?? false,
    );
  }

  async function createTaskInternal(
    actor: AuditActorContext,
    target: CreateTaskTarget,
    input: CreateTaskRequest,
  ): Promise<WorkUseCaseResult<TaskResponse>> {
    const validated = validateCreateTaskInput(actor, input);
    if (!validated.ok) {
      return validated.failure;
    }

    let didRebalance = false;

    for (let attempt = 0; attempt < MAX_IDEMPOTENCY_RACE_RETRIES + 2; attempt += 1) {
      try {
        return await trackedUow.run((repos) =>
          executeCreateTaskInTx(repos, actor, target, validated.value, didRebalance),
        );
      } catch (error) {
        if (error instanceof RollbackWorkResultError) {
          return error.result as WorkUseCaseResult<TaskResponse>;
        }
        if (error instanceof IdempotencyRaceRollbackError) {
          continue;
        }
        if (error instanceof RebalanceRequiredRetryError) {
          didRebalance = true;
          await rebalanceSiblingsInOwnTx(error.projectId, error.parentTaskId);
          continue;
        }
        throw error;
      }
    }

    throw new Error("Idempotency race retry budget exceeded");
  }

  async function buildFilteredProjectTaskListInTx(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    project: ProjectRecord,
    rawFilter: RawTaskFilterInput,
    includePlacements = false,
    includeStatus = false,
  ): Promise<WorkUseCaseResult<TaskListResponse>> {
    const settings = await repos.workspaceSettings.findByWorkspaceId(
      project.workspaceId,
    );
    const resolvedFilter = resolveTaskFilter(rawFilter, {
      now: deps.clock.now(),
      timezone: settings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE,
      actorUserId: actor.userId,
    });
    if (!resolvedFilter.ok) {
      return fail(400, "VALIDATION_ERROR", "error.validation");
    }

    const cfFilterResult = await resolveCustomFieldFiltersInTx(repos, {
      workspaceId: project.workspaceId,
      scopedProjectId: project.id,
      rawCf: rawFilter.cf,
    });
    if (!cfFilterResult.ok) {
      return cfFilterResult.failure;
    }

    const filterWithCustomFields =
      cfFilterResult.resolved.length > 0
        ? { ...resolvedFilter.filter, customFields: cfFilterResult.resolved }
        : resolvedFilter.filter;

    const filteredTasks = await repos.tasks.listFilteredByProject(
      project.id,
      filterWithCustomFields,
    );
    const activeNamespace = await repos.issueKeys.findNamespaceByProjectId(
      project.id,
    );
    const showKeys = activeNamespace !== null;
    const [
      issueKeysByTaskId,
      assigneeNames,
      approvalStatuses,
      customFieldsByTaskId,
    ] = await Promise.all([
      showKeys
        ? repos.issueKeys.findByTaskIds(filteredTasks.map((t) => t.id))
        : Promise.resolve(new Map<TaskPublicId, TaskIssueKeyView>()),
      resolveAssigneeDisplayNames(repos, filteredTasks),
      repos.taskApprovals.latestStatusByTaskIds(
        project.workspaceId,
        filteredTasks.map((task) => task.id),
      ),
      hydrateTasksCustomFieldsInTx(
        repos,
        filteredTasks.map((task) => ({
          id: task.id,
          effectiveProjectId: project.id,
        })),
        includeStatus,
      ),
    ]);

    const tags = includePlacements
      ? await repos.businessApps.sourceTags(project.workspaceId, filteredTasks.map(t => t.id)) : undefined;
    const links = includePlacements
      ? await placements.listPlacements(repos, actor, project, filterWithCustomFields) : [];
    return {
      ok: true,
      data: {
        contractVersion: CONTRACT_VERSION,
        ...(links.length ? { placements: links } : {}),
        tasks: filteredTasks.map((t) => ({
          ...(tags?.has(t.id) && { sourceTags: tags.get(t.id) }),
          ...toTaskDto(
            t,
            project.id,
            issueKeysByTaskId.get(t.id) ?? null,
            showKeys,
            t.assigneeId
              ? (assigneeNames.get(t.assigneeId) ?? null)
              : undefined,
            approvalStatuses.get(t.id),
            customFieldsByTaskId.get(t.id),
          ),
        })),
        filter: toAppliedTaskFilterDto(filterWithCustomFields),
      },
    };
  }

  const placements = taskPlacementOperations(runtime);
  return {
    changeTaskPlacement: placements.changeTaskPlacement,
    createTaskInTx,
    async createTask(
      actor: AuditActorContext,
      projectId: ProjectId,
      input: CreateTaskRequest,
    ): Promise<WorkUseCaseResult<TaskResponse>> {
      return createTaskInternal(actor, { kind: "projectId", projectId }, input);
    },

    async createTaskByProjectRef(
      actor: AuditActorContext,
      projectRef: string,
      input: CreateTaskRequest,
      options?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<TaskResponse>> {
      return createTaskInternal(
        actor,
        {
          kind: "projectRef",
          projectRef,
          workspaceId: options?.workspaceId,
        },
        input,
      );
    },

    async getTask(
      actor: AuditActorContext,
      taskRef: string,
      options?: { workspaceId?: WorkspaceId; includeSourceLinks?: boolean; includeMemberships?: boolean; includePersonalPriority?: boolean; includeWorkLogs?: boolean; includeStatus?: boolean },
    ): Promise<WorkUseCaseResult<TaskResponse>> {
      return trackedUow.run<WorkUseCaseResult<TaskDetailResponse>>(async (repos) => {
        const resolvedRef = await resolveTaskRefInTx<TaskResponse>(
          repos,
          actor,
          taskRef,
          options,
        );
        if (!resolvedRef.found) {
          if (resolvedRef.deniedTarget) {
            await appendOutbox(repos, {
              workspaceId: resolvedRef.deniedTarget.effectiveProject.workspaceId,
              projectId: resolvedRef.deniedTarget.effectiveProject.id,
              eventType: "task.read.denied",
              action: "task.read",
              outcome: "denied",
              actor,
              targetType: "task",
              targetId: resolvedRef.deniedTarget.task.id,
              reasonCode: "FORBIDDEN",
              payload: {
                taskId: resolvedRef.deniedTarget.task.id,
                projectId: resolvedRef.deniedTarget.effectiveProject.id,
              },
            });
          }
          return resolvedRef.failure;
        }

        const { task, effectiveProject, role } = resolvedRef.ctx;
        const readAuthz = await evaluateProjectAuthz(
          repos,
          actor,
          effectiveProject,
          {
            resourceType: "task",
            resourceId: task.id,
            resourceVersion: task.version,
            action: "read",
            legacyAllowed: canReadProject(role),
          },
        );
        if (!readAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: effectiveProject.workspaceId,
            projectId: effectiveProject.id,
            eventType: "task.read.denied",
            action: "task.read",
            outcome: "denied",
            actor,
            targetType: "task",
            targetId: task.id,
            reasonCode: readAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: {
              taskId: task.id,
              projectId: effectiveProject.id,
              ...(readAuthz.deniedByDualEnforcement
                ? {
                    accessKitReasonCode: readAuthz.reasonCode,
                    policyRevision: readAuthz.policyRevision,
                  }
                : {}),
            },
          });
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        // Details (including correction reasons) belong to the editor, not the general task DTO.
        const showLogs = options?.includeWorkLogs && actor.userId && canWriteProjectTasks(role) &&
          (await evaluateProjectAuthz(repos,actor,effectiveProject,{
            resourceType:"task",resourceId:task.id,resourceVersion:task.version,action:"write",legacyAllowed:true,
          })).allowed;
        const [
          issueKey,
          activeNamespace,
          assigneeNames,
          approvalStatuses,
          customFieldsByTaskId,
        ] = await Promise.all([
          repos.issueKeys.findByTaskId(task.id),
          repos.issueKeys.findNamespaceByProjectId(effectiveProject.id),
          resolveAssigneeDisplayNames(repos, [task]),
          repos.taskApprovals.latestStatusByTaskIds(task.workspaceId, [
            task.id,
          ]),
          hydrateTasksCustomFieldsInTx(repos, [
            { id: task.id, effectiveProjectId: effectiveProject.id },
          ], options?.includeStatus),
        ]);

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            ...(options?.includeSourceLinks && actor.userId && {
              sourceLinks: (await repos.businessApps.listTaskSources(task.workspaceId, [task.id], deps.sourceUrlPolicy))[task.id] ?? [],
            }),
            ...(options?.includePersonalPriority && actor.userId && actor.userId === task.assigneeId &&
              canWriteProjectTasks(role) && !effectiveProject.archivedAt && {
              personalPriority: (await repos.tasks.listPersonalPriorities(
                task.workspaceId, actor.userId, task.id,
              )).get(task.id) ?? null,
            }),
            ...(showLogs && actor.userId && {
              workLogDetails: await workLogDetails(repos,task,actor.userId,canManageProject(role)),
            }),
            ...(options?.includeMemberships && !task.parentTaskId ? {
              memberships: await placements.listMemberships(repos, actor, effectiveProject,
                { taskId: task.id, version: task.version }),
            } : {}),
            task: toTaskDto(
              task,
              effectiveProject.id,
              issueKey,
              activeNamespace !== null,
              task.assigneeId
                ? (assigneeNames.get(task.assigneeId) ?? null)
                : undefined,
              approvalStatuses.get(task.id),
              customFieldsByTaskId.get(task.id),
            ),
          },
        };
      });
    },

    async listProjectTasks(
      actor: AuditActorContext,
      projectId: ProjectId,
      rawFilter?: RawTaskFilterInput,
      options?: { includePlacements?: boolean; includeStatus?: boolean },
    ): Promise<WorkUseCaseResult<TaskListResponse>> {
      return trackedUow.run(async (repos) => {
        const project = await repos.projects.findById(projectId);
        if (!project) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const role = await resolveActorProjectRole(repos, actor.userId, project);
        const listAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "task",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "list",
          legacyAllowed: canReadProject(role),
          entryPoint: "list",
        });
        if (!listAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.tasks.read.denied",
            action: "task.list",
            outcome: "denied",
            actor,
            targetType: "project",
            targetId: project.id,
            reasonCode: listAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: {
              projectId: project.id,
              ...(listAuthz.deniedByDualEnforcement
                ? {
                    accessKitReasonCode: listAuthz.reasonCode,
                    policyRevision: listAuthz.policyRevision,
                  }
                : {}),
            },
          });
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        if (rawFilter !== undefined) {
          return buildFilteredProjectTaskListInTx(
            repos,
            actor,
            project,
            rawFilter,
            options?.includePlacements,
            options?.includeStatus,
          );
        }

        const data = await buildProjectTaskListInTx(repos, project, options?.includeStatus);
        if (options?.includePlacements) {
          const tags = await repos.businessApps.sourceTags(project.workspaceId, data.tasks.map(task => task.id));
          for (const task of data.tasks) {
            if (tags.has(task.id)) Object.assign(task, {sourceTags: tags.get(task.id)});
          }
          const links = await placements.listPlacements(repos, actor, project);
          if (links.length) data.placements = links;
        }
        return { ok: true, data };
      });
    },

    async listProjectTasksByRef(
      actor: AuditActorContext,
      projectRef: string,
      options?: { workspaceId?: WorkspaceId; filter?: RawTaskFilterInput },
    ): Promise<WorkUseCaseResult<TaskListResponse>> {
      return trackedUow.run(async (repos) => {
        const resolved = await resolveReadableProjectRefInTx<TaskListResponse>(
          repos,
          actor,
          projectRef,
          { ...options, action: "list", entryPoint: "list", resourceType: "task" },
        );
        if (!resolved.found) {
          if (resolved.deniedProject) {
            await appendOutbox(repos, {
              workspaceId: resolved.deniedProject.workspaceId,
              projectId: resolved.deniedProject.id,
              eventType: "project.tasks.read.denied",
              action: "task.list",
              outcome: "denied",
              actor,
              targetType: "project",
              targetId: resolved.deniedProject.id,
              reasonCode: "FORBIDDEN",
              payload: { projectId: resolved.deniedProject.id },
            });
          }
          return resolved.failure;
        }

        if (options?.filter !== undefined) {
          return buildFilteredProjectTaskListInTx(
            repos,
            actor,
            resolved.project,
            options.filter,
          );
        }

        return {
          ok: true,
          data: await buildProjectTaskListInTx(repos, resolved.project),
        };
      });
    },

    async updateTask(
      actor: AuditActorContext,
      taskRef: string,
      patch: UpdateTaskRequest & Record<string, unknown>,
      options?: { workspaceId?: WorkspaceId; requireExpectedVersion?: boolean; customFieldGuard?: string },
    ): Promise<WorkUseCaseResult<TaskResponse>> {
      if (actor.channel === "automation") return fail(403, "FORBIDDEN", "error.forbidden");
      if (!isPlainObject(patch)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if ("id" in patch && patch.id !== undefined) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        patch.customFields !== undefined &&
        !isPlainObject(patch.customFields)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (patch.expectedVersion !== undefined) {
        if (
          typeof patch.expectedVersion !== "number" ||
          !Number.isSafeInteger(patch.expectedVersion) ||
          patch.expectedVersion < 1
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      } else if (options?.requireExpectedVersion) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        patch.title !== undefined &&
        (typeof patch.title !== "string" || patch.title.trim() === "")
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (!validEstimate(patch.estimateHours) || !validEstimate(patch.actualHours)) return fail(400, "VALIDATION_ERROR", "error.validation");
      if (
        patch.description !== undefined &&
        (typeof patch.description !== "string" ||
          patch.description.length > MAX_TASK_DESCRIPTION_LENGTH)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        patch.projectId !== undefined &&
        (typeof patch.projectId !== "string" ||
          !isValidEntityId("prj", patch.projectId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        patch.statusId !== undefined &&
        patch.statusId !== null &&
        (typeof patch.statusId !== "string" || !isValidEntityId("sts", patch.statusId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        patch.sectionId !== undefined &&
        patch.sectionId !== null &&
        (typeof patch.sectionId !== "string" || !isValidEntityId("sec", patch.sectionId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        patch.cycleId !== undefined &&
        patch.cycleId !== null &&
        (typeof patch.cycleId !== "string" || !isValidEntityId("cyc", patch.cycleId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        patch.assigneeId !== undefined &&
        patch.assigneeId !== null &&
        (typeof patch.assigneeId !== "string" || !isValidEntityId("usr", patch.assigneeId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        patch.startOn !== undefined &&
        patch.startOn !== null &&
        (typeof patch.startOn !== "string" || !isValidIsoDate(patch.startOn))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        patch.dueOn !== undefined &&
        patch.dueOn !== null &&
        (typeof patch.dueOn !== "string" || !isValidIsoDate(patch.dueOn))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        patch.completedAt !== undefined &&
        patch.completedAt !== null &&
        (typeof patch.completedAt !== "string" ||
          !isValidIsoTimestamp(patch.completedAt))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (patch.taskKind !== undefined && !isTaskKind(patch.taskKind)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (patch.progress !== undefined && !isValidTaskProgress(patch.progress)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      const newParentId = patch.parentTaskId;
      if (newParentId !== undefined && (
        (newParentId !== null && (typeof newParentId !== "string" || !isValidEntityId("tsk", newParentId))) ||
        patch.projectId !== undefined || patch.sectionId !== undefined
      )) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      const needsStatusOrProjectLock =
        newParentId !== undefined ||
        patch.statusId !== undefined ||
        patch.customFields !== undefined ||
        patch.sectionId !== undefined ||
        patch.cycleId !== undefined ||
        patch.projectId !== undefined ||
        patch.completedAt !== undefined;

      let didRebalance = false;

      for (
        let attempt = 0;
        attempt < (needsStatusOrProjectLock ? MAX_START_LOCK_RETRIES + 2 : 1);
        attempt += 1
      ) {
        try {
          return await trackedUow.run(async (repos) => {
            let resolvedCtx: ResolvedTaskContext;
            if (needsStatusOrProjectLock) {
              const discovered = await resolveTaskRefInTx<TaskResponse>(
                repos,
                actor,
                taskRef,
                { ...options, lockForWrite: false },
              );
              if (!discovered.found) {
                if (discovered.deniedTarget) {
                  await appendOutbox(repos, {
                    workspaceId:
                      discovered.deniedTarget.effectiveProject.workspaceId,
                    projectId: discovered.deniedTarget.effectiveProject.id,
                    eventType: "task.update.denied",
                    action: "task.update",
                    outcome: "denied",
                    actor,
                    targetType: "task",
                    targetId: discovered.deniedTarget.task.id,
                    reasonCode: "FORBIDDEN",
                    payload: {
                      taskId: discovered.deniedTarget.task.id,
                      projectId: discovered.deniedTarget.effectiveProject.id,
                    },
                  });
                }
                return discovered.failure;
              }
              if (!canReadProject(discovered.ctx.role)) {
                await appendOutbox(repos, {
                  workspaceId: discovered.ctx.effectiveProject.workspaceId,
                  projectId: discovered.ctx.effectiveProject.id,
                  eventType: "task.update.denied",
                  action: "task.update",
                  outcome: "denied",
                  actor,
                  targetType: "task",
                  targetId: discovered.ctx.task.id,
                  reasonCode: "FORBIDDEN",
                  payload: {
                    taskId: discovered.ctx.task.id,
                    projectId: discovered.ctx.effectiveProject.id,
                  },
                });
                return fail(404, "NOT_FOUND", "error.notFound");
              }

              const projectIdsToLock = [discovered.ctx.effectiveProject.id];
              if (
                patch.projectId !== undefined &&
                patch.projectId !== discovered.ctx.effectiveProject.id
              ) {
                projectIdsToLock.push(patch.projectId);
              }
              projectIdsToLock.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
              for (const pid of projectIdsToLock) {
                if (newParentId !== undefined) {
                  // Serialize tree changes, including opposite concurrent moves, before locking task rows.
                  if (!await repos.projects.findByIdForUpdate(pid)) return fail(404, "NOT_FOUND", "error.notFound");
                } else {
                  await repos.projects.lockForTaskWrite(pid);
                }
              }

              const extraLockSet = new Set<TaskPublicId>();
              if (newParentId) extraLockSet.add(newParentId);
              if (
                (patch.sectionId !== undefined || newParentId !== undefined) &&
                (patch.projectId === undefined ||
                  patch.projectId === discovered.ctx.effectiveProject.id)
              ) {
                const descendants = await collectSameProjectDescendantsInTx(
                  repos,
                  [discovered.ctx.task.id],
                  discovered.ctx.effectiveProject.id,
                );
                for (const d of descendants) {
                  extraLockSet.add(d.id);
                }
              }
              if (
                (patch.completedAt !== undefined || patch.statusId !== undefined || patch.customFields !== undefined) &&
                discovered.ctx.task.parentTaskId !== null &&
                discovered.ctx.task.projectId !== null
              ) {
                extraLockSet.add(discovered.ctx.task.parentTaskId);
              }
              const extraLockIds =
                extraLockSet.size > 0 ? Array.from(extraLockSet) : undefined;

              const locked = await loadTaskContextInTx(
                repos,
                actor,
                discovered.ctx.task.id,
                options?.workspaceId,
                { lockForWrite: true, extraLockIds },
              );
              if (!locked) {
                return fail(404, "NOT_FOUND", "error.notFound");
              }
              if (
                locked.effectiveProject.id !== discovered.ctx.effectiveProject.id
              ) {
                throw new StartLockOrderRetryError();
              }
              resolvedCtx = locked;
            } else {
              const resolvedRef = await resolveTaskRefInTx<TaskResponse>(
                repos,
                actor,
                taskRef,
                { ...options, lockForWrite: true },
              );
              if (!resolvedRef.found) {
                if (resolvedRef.deniedTarget) {
                  await appendOutbox(repos, {
                    workspaceId:
                      resolvedRef.deniedTarget.effectiveProject.workspaceId,
                    projectId: resolvedRef.deniedTarget.effectiveProject.id,
                    eventType: "task.update.denied",
                    action: "task.update",
                    outcome: "denied",
                    actor,
                    targetType: "task",
                    targetId: resolvedRef.deniedTarget.task.id,
                    reasonCode: "FORBIDDEN",
                    payload: {
                      taskId: resolvedRef.deniedTarget.task.id,
                      projectId: resolvedRef.deniedTarget.effectiveProject.id,
                    },
                  });
                }
                return resolvedRef.failure;
              }
              resolvedCtx = resolvedRef.ctx;
            }

            const {
              task: existing,
              effectiveProject: sourceProject,
              role: sourceRole,
            } = resolvedCtx;
        const sourceReadAuthz = await evaluateProjectAuthz(
          repos,
          actor,
          sourceProject,
          {
            resourceType: "task",
            resourceId: existing.id,
            resourceVersion: existing.version,
            action: "read",
            legacyAllowed: canReadProject(sourceRole),
          },
        );
        if (!sourceReadAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: sourceProject.workspaceId,
            projectId: sourceProject.id,
            eventType: "task.update.denied",
            action: "task.update",
            outcome: "denied",
            actor,
            targetType: "task",
            targetId: existing.id,
            reasonCode: sourceReadAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: {
              taskId: existing.id,
              projectId: sourceProject.id,
              ...(sourceReadAuthz.deniedByDualEnforcement
                ? {
                    accessKitReasonCode: sourceReadAuthz.reasonCode,
                    policyRevision: sourceReadAuthz.policyRevision,
                  }
                : {}),
            },
          });
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const sourceWriteAuthz = await evaluateProjectAuthz(
          repos,
          actor,
          sourceProject,
          {
            resourceType: "task",
            resourceId: existing.id,
            resourceVersion: existing.version,
            action: "write",
            legacyAllowed: canWriteProjectTasks(sourceRole),
          },
        );
        if (!sourceWriteAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: sourceProject.workspaceId,
            projectId: sourceProject.id,
            eventType: "task.update.denied",
            action: "task.update",
            outcome: "denied",
            actor,
            targetType: "task",
            targetId: existing.id,
            reasonCode: sourceWriteAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: {
              taskId: existing.id,
              projectId: sourceProject.id,
              ...(sourceWriteAuthz.deniedByDualEnforcement
                ? {
                    accessKitReasonCode: sourceWriteAuthz.reasonCode,
                    policyRevision: sourceWriteAuthz.policyRevision,
                  }
                : {}),
            },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const logs = existing.workLogs ?? [];
        const logged = logs.reduce((sum,entry)=>sum + Math.round(entry.hours * 100),0);
        if (patch.actualHours !== undefined && Math.round((patch.actualHours ?? 0)*100) < logged) {
          return fail(400, "VALIDATION_ERROR", "workLog.minimum");
        }
        let actualHours = patch.actualHours;
        const entry = patch.workLog;
        let workLogs: TaskRecord["workLogs"];
        if (entry !== undefined) {
          if (!actor.userId || patch.expectedVersion === undefined ||
              !isPlainObject(entry) || typeof entry.id !== "string" || !/^[a-zA-Z0-9_-]{12,64}$/.test(entry.id)) {
            return fail(400,"VALIDATION_ERROR","error.validation");
          }
          const prior = logs.find(l => l.id === entry.id);
          const cancel = entry.action === "cancel";
          const correcting = cancel || entry.action === "correct";
          const fields = workLogInputFields(entry.action);
          if (Object.keys(entry).some(key => !fields.includes(key)) ||
              (correcting && (typeof entry.reason !== "string" || !entry.reason.trim() || entry.reason.length > 500))) {
            return fail(400,"VALIDATION_ERROR","error.validation");
          }
          // A work-log edit is always standalone. Keep the same 400 for every
          // mixed request, but record a denied correction before returning it.
          const mixed = Object.keys(patch).some(key => key !== "expectedVersion" && key !== "workLog");
          const deniedCorrection = correcting && prior && prior.person !== actor.userId && !canManageProject(sourceRole);
          if (deniedCorrection) {
            await appendOutbox(repos, {
              workspaceId: sourceProject.workspaceId, projectId: sourceProject.id,
              eventType: "task.update.denied", action: "task.update", outcome: "denied",
              actor, targetType: "task", targetId: existing.id, reasonCode: "FORBIDDEN",
              payload: { taskId: existing.id, projectId: sourceProject.id, changedFields: ["workLog"] },
            });
          }
          if (mixed) return fail(400, "VALIDATION_ERROR", "error.validation");
          if (correcting && (!prior || deniedCorrection)) return fail(404, "NOT_FOUND", "error.notFound");
          if (patch.expectedVersion !== existing.version || (correcting ? !prior?.hours : !!prior))
            return fail(409,"VERSION_CONFLICT","error.versionConflict",{currentVersion:existing.version});

          const date = cancel ? prior!.date : entry.date;
          const hours = cancel ? 0 : entry.hours;
          if (typeof date !== "string" || !isValidIsoDate(date) || typeof hours !== "number" ||
              !validEstimate(hours) || (!cancel && hours <= 0) || hours > 24)
            return fail(400,"VALIDATION_ERROR","workLog.invalid");
          const person = prior?.person ?? actor.userId;
          const timezone = (await repos.workspaceSettings.findByWorkspaceId(existing.workspaceId))?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE;
          const dayTotal = logs.filter(l=>l.id !== entry.id && l.person === person && l.date === date)
            .reduce((sum,l)=>sum+Math.round(l.hours*100),Math.round(hours*100));
          // Only adjust the dated part. Legacy undated time must not be reassigned or lost.
          actualHours = (Math.round((existing.actualHours ?? 0)*100) - Math.round((prior?.hours ?? 0)*100) + Math.round(hours*100))/100;
          const now = deps.clock.now();
          if (dayTotal > 2400 || !validEstimate(actualHours) || (!cancel && date > formatDateInTimezone(now,timezone)))
            return fail(400,"VALIDATION_ERROR","workLog.invalid");
          if (prior) {
            const change = {by:actor.userId,at:now.toISOString(),reason:entry.reason!.trim(),
              before:{date:prior.date,hours:prior.hours},after:cancel ? null : {date,hours}};
            workLogs = logs.map(l => l !== prior ? l : {...prior,date,hours,history:[...(prior.history ?? []),change]});
          } else workLogs = [...logs,{id:entry.id,date,hours,person}];
        }
        if (
          patch.expectedVersion !== undefined &&
          existing.version !== patch.expectedVersion
        ) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
            currentVersion: existing.version,
          });
        }

        let targetProject = sourceProject;
        const isMovingProject =
          patch.projectId !== undefined && patch.projectId !== sourceProject.id;
        if (isMovingProject) {
          const requestedTarget = await repos.projects.findById(patch.projectId!);
          if (!requestedTarget) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          const targetRole = await resolveActorProjectRole(
            repos,
            actor.userId,
            requestedTarget,
          );
          const targetReadAuthz = await evaluateProjectAuthz(
            repos,
            actor,
            requestedTarget,
            {
              resourceType: "project",
              resourceId: requestedTarget.id,
              resourceVersion: requestedTarget.version,
              action: "read",
              legacyAllowed: canReadProject(targetRole),
            },
          );
          if (!targetReadAuthz.allowed) {
            await appendOutbox(repos, {
              workspaceId: requestedTarget.workspaceId,
              projectId: requestedTarget.id,
              eventType: "task.move.denied",
              action: "task.move",
              outcome: "denied",
              actor,
              targetType: "project",
              targetId: requestedTarget.id,
              reasonCode: targetReadAuthz.deniedByDualEnforcement
                ? "ACCESSKIT_DUAL_DENY"
                : "FORBIDDEN",
              payload: {
                taskId: existing.id,
                projectId: requestedTarget.id,
                ...(targetReadAuthz.deniedByDualEnforcement
                  ? {
                      accessKitReasonCode: targetReadAuthz.reasonCode,
                      policyRevision: targetReadAuthz.policyRevision,
                    }
                  : {}),
              },
            });
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          if (requestedTarget.workspaceId !== sourceProject.workspaceId) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          const targetWriteAuthz = await evaluateProjectAuthz(
            repos,
            actor,
            requestedTarget,
            {
              resourceType: "task",
              resourceId: existing.id,
              resourceVersion: existing.version,
              action: "write",
              legacyAllowed: canWriteProjectTasks(targetRole),
            },
          );
          if (!targetWriteAuthz.allowed) {
            await appendOutbox(repos, {
              workspaceId: requestedTarget.workspaceId,
              projectId: requestedTarget.id,
              eventType: "task.move.denied",
              action: "task.move",
              outcome: "denied",
              actor,
              targetType: "project",
              targetId: requestedTarget.id,
              reasonCode: targetWriteAuthz.deniedByDualEnforcement
                ? "ACCESSKIT_DUAL_DENY"
                : "FORBIDDEN",
              payload: {
                taskId: existing.id,
                projectId: requestedTarget.id,
                ...(targetWriteAuthz.deniedByDualEnforcement
                  ? {
                      accessKitReasonCode: targetWriteAuthz.reasonCode,
                      policyRevision: targetWriteAuthz.policyRevision,
                    }
                  : {}),
              },
            });
            return fail(403, "FORBIDDEN", "error.forbidden");
          }
          targetProject = requestedTarget;
        }

        const workflow = await resolveStatusInput(repos, targetProject.id, patch.statusId, patch.customFields);
        if (!workflow) return fail(400, "VALIDATION_ERROR", "error.validation");
        let resolvedStatusId: StatusId | null | undefined = workflow.statusId;
        let prefetchedTargetStatuses: ProjectStatusRecord[] | undefined;
        if (patch.statusId !== undefined && patch.statusId !== null) {
          const status = await repos.statuses.findById(patch.statusId);
          if (!status || status.projectId !== targetProject.id) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
        } else if (isMovingProject && resolvedStatusId === undefined) {
          prefetchedTargetStatuses = await repos.statuses.listByProject(
            targetProject.id,
          );
          resolvedStatusId = prefetchedTargetStatuses[0]?.id ?? null;
        }

        let resolvedSectionId: SectionId | null | undefined = patch.sectionId;
        if (newParentId) {
          const parent = resolvedCtx.lockedById?.get(newParentId);
          const scope = parent && await resolveTaskEffectiveProject(repos, parent);
          if (!parent || !scope || scope.project.id !== sourceProject.id) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          for (const action of ["read", "write"] as const) {
            const access = await evaluateProjectAuthz(repos, actor, sourceProject, {
              resourceType: "task", resourceId: parent.id, resourceVersion: parent.version, action,
              legacyAllowed: action === "read" ? canReadProject(sourceRole) : canWriteProjectTasks(sourceRole),
            });
            if (!access.allowed) {
              await appendOutbox(repos, {
                workspaceId: sourceProject.workspaceId, projectId: sourceProject.id,
                eventType: "task.update.denied", action: "task.update", outcome: "denied",
                actor, targetType: "task", targetId: existing.id,
                reasonCode: access.deniedByDualEnforcement ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN",
                payload: {
                  taskId: existing.id, projectId: sourceProject.id, changedFields: ["parentTaskId"],
                  ...(access.deniedByDualEnforcement
                    ? { accessKitReasonCode: access.reasonCode, policyRevision: access.policyRevision }
                    : {}),
                },
              });
              return action === "read"
                ? fail(404, "NOT_FOUND", "error.notFound") : fail(403, "FORBIDDEN", "error.forbidden");
            }
          }
          // Follow structural parents even past explicit project ownership boundaries.
          const seen = new Set<TaskPublicId>([existing.id]);
          let ancestor: TaskRecord | null = parent;
          while (ancestor) {
            if (seen.has(ancestor.id)) return fail(400, "VALIDATION_ERROR", "error.validation");
            seen.add(ancestor.id);
            ancestor = ancestor.parentTaskId ? await repos.tasks.findById(ancestor.parentTaskId) : null;
          }
          if (existing.projectId === null) {
            // Inherited descendants must still be able to resolve their project after the move.
            let frontier = [existing.id];
            for (let depth = scope.depth + 1; frontier.length; depth++) {
              if (depth >= MAX_PARENT_HOPS) return fail(400, "VALIDATION_ERROR", "error.validation");
              frontier = (await repos.tasks.listSubtasksByParentIds(frontier))
                .filter((child) => child.projectId === null).map((child) => child.id);
            }
          }
          resolvedSectionId = parent.sectionId;
        }
        if (patch.sectionId !== undefined && patch.sectionId !== null) {
          const section = await repos.sections.findById(patch.sectionId);
          if (!section || section.projectId !== targetProject.id) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
        } else if (
          isMovingProject &&
          patch.sectionId === undefined &&
          existing.sectionId !== null
        ) {
          resolvedSectionId = null;
        }

        let resolvedCycleId: CycleId | null | undefined = patch.cycleId;
        if (patch.cycleId !== undefined && patch.cycleId !== null) {
          const cycle = await repos.devFlow.findCycleById(patch.cycleId, {
            forUpdate: true,
          });
          if (
            !cycle ||
            cycle.projectId !== targetProject.id ||
            cycle.status === "completed"
          ) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
        } else if (
          isMovingProject &&
          patch.cycleId === undefined &&
          existing.cycleId !== null
        ) {
          resolvedCycleId = null;
        }

        if (patch.assigneeId !== undefined && patch.assigneeId !== null) {
          const assigneeMembership = await repos.memberships.findByWorkspaceAndUser(
            targetProject.workspaceId,
            patch.assigneeId,
          );
          if (!assigneeMembership) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
        }

        let moveSortOrder: string | undefined;
        if (isMovingProject || (newParentId !== undefined && existing.parentTaskId !== newParentId)) {
          const siblings = newParentId
            ? await repos.tasks.listSubtasks(newParentId)
            : await repos.tasks.listTopLevelByProject(targetProject.id);
          const nextSort = generateSortOrderBetween(siblings.at(-1)?.sortOrder ?? null, null);
          if (nextSort === null || needsRebalance(nextSort)) {
            throw new RebalanceRequiredRetryError(targetProject.id, newParentId ?? null);
          }
          moveSortOrder = nextSort;
        }

        const nextStartOn =
          patch.startOn !== undefined ? patch.startOn : existing.startOn;
        const nextDueOn =
          patch.dueOn !== undefined ? patch.dueOn : existing.dueOn;
        if (!isValidTaskDateRange(nextStartOn, nextDueOn)) {
          return fail(400, "VALIDATION_ERROR", "error.invalidDateRange");
        }

        if (patch.description !== undefined && patch.description !== existing.description) {
          const mediaViolation = await extractAndValidateMarkdownImageRefsInTx(
            repos,
            actor,
            targetProject.workspaceId,
            existing.description ?? "",
            patch.description,
            deps.authzEvaluator,
          );
          if (mediaViolation) {
            return fail(422, "INVALID_MEDIA_REFERENCE", "error.invalidMediaReference", {
              details: { reason: mediaViolation },
            });
          }
        }

        const nowIso = deps.clock.now().toISOString();
        const updated = await repos.tasks.update(existing.id, {
          ...(patch.title !== undefined ? { title: patch.title.trim() } : {}),
          ...(patch.description !== undefined
            ? { description: patch.description }
            : {}),
          // Inherited children need explicit ownership when detached.
          ...(isMovingProject || newParentId === null ? { projectId: targetProject.id, parentTaskId: null } : {}),
          ...(newParentId !== undefined ? { parentTaskId: newParentId } : {}),
          ...(moveSortOrder !== undefined ? { sortOrder: moveSortOrder } : {}),
          ...(resolvedStatusId !== undefined
            ? { statusId: resolvedStatusId }
            : {}),
          ...(resolvedSectionId !== undefined
            ? { sectionId: resolvedSectionId }
            : {}),
          ...(resolvedCycleId !== undefined
            ? { cycleId: resolvedCycleId }
            : {}),
          ...(isMovingProject &&
          (existing.triageMergedIntoTaskId !== null ||
            existing.triageState === "merged")
            ? {
                ...(existing.triageMergedIntoTaskId !== null
                  ? { triageMergedIntoTaskId: null }
                  : {}),
                ...(existing.triageState === "merged"
                  ? { triageState: "none" as const }
                  : {}),
              }
            : {}),
          ...(patch.assigneeId !== undefined
            ? { assigneeId: patch.assigneeId }
            : {}),
          ...(actualHours !== undefined ? { actualHours } : {}),
          ...(workLogs && {workLogs}),
          ...(patch.estimateHours !== undefined ? { estimateHours: patch.estimateHours } : {}),
          ...(patch.startOn !== undefined ? { startOn: patch.startOn } : {}),
          ...(patch.dueOn !== undefined ? { dueOn: patch.dueOn } : {}),
          ...(patch.completedAt !== undefined ? { completedAt: patch.completedAt } : {}),
          ...(patch.taskKind !== undefined ? { taskKind: patch.taskKind } : {}),
          ...(patch.progress !== undefined ? { progress: patch.progress } : {}),
          updatedAt: nowIso,
        });
        if (!updated) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        let propagatedSectionDescendants: Array<{
          taskId: TaskPublicId;
          taskVersion: number;
        }> = [];
        if (isMovingProject) {
          const { movingInheritedDescendants, detachChildIds } =
            await partitionMovingSubtreeInTx(
              repos,
              existing.id,
              targetProject.id,
            );
          // Check the locked subtree in the same transaction as the move. The
          // first pass rolls back, including the parent update above. Never
          // disclose a task name, ID or value in the confirmation response.
          if (options?.customFieldGuard !== undefined) {
            const descendantIds = movingInheritedDescendants.map(child => child.id);
            const locked = await repos.tasks.lockByIdsForUpdate(descendantIds);
            const affected = await repos.customFields.listValuesByTaskIds([existing.id, ...descendantIds]);
            if (affected.length) {
              const affectedIds = new Set(affected.map(value => value.taskId));
              const versions = new Map([[existing.id, existing.version]]);
              for (const child of locked) {
                if (!affectedIds.has(child.id)) continue;
                // Do not expose counts or authorize deletion of inaccessible child values.
                for (const action of ["read", "write"] as const) {
                  const permission = await evaluateProjectAuthz(repos, actor, sourceProject, {
                    resourceType: "task", resourceId: child.id, resourceVersion: child.version, action,
                    legacyAllowed: action === "read" ? canReadProject(sourceRole) : canWriteProjectTasks(sourceRole),
                  });
                  if (!permission.allowed) {
                    throw new MoveDenied({
                      workspaceId: sourceProject.workspaceId, projectId: sourceProject.id,
                      eventType: "task.move.denied", action: "task.move", outcome: "denied",
                      actor, targetType: "task", targetId: existing.id,
                      reasonCode: permission.deniedByDualEnforcement ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN",
                      payload: {
                        taskId: existing.id, projectId: sourceProject.id, changedFields: ["projectId"],
                        ...(permission.deniedByDualEnforcement
                          ? { accessKitReasonCode: permission.reasonCode, policyRevision: permission.policyRevision }
                          : {}),
                      },
                    });
                  }
                }
                versions.set(child.id, child.version);
              }
              if (affected.some(v => !versions.has(v.taskId))) {
                throw new RollbackWorkResultError(fail(409, "CONFLICT", "error.conflict"));
              }
              const revisions = affected.map(v =>
                [v.taskId, versions.get(v.taskId), v.fieldId, v.updatedAt].join(":"),
              ).sort();
              const bytes = new TextEncoder().encode(JSON.stringify([sourceProject.id,
                targetProject.id, existing.id, existing.version, revisions]));
              const hash = await globalThis.crypto.subtle.digest("SHA-256", bytes);
              const confirmation = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
              if (options.customFieldGuard !== confirmation) {
                throw new RollbackWorkResultError(fail(409, "CONFLICT", "cf.loss", {
                  details: { confirmation, tasks: affectedIds.size, values: affected.length },
                }));
              }
            }
          }
          if (detachChildIds.length > 0) {
            await repos.tasks.clearParentTaskIds(detachChildIds, nowIso);
          }
          const nextDescendantSectionId = updated.sectionId;
          const sectionResetIds = movingInheritedDescendants
            .filter((d) => d.sectionId !== nextDescendantSectionId)
            .map((d) => d.id);
          if (sectionResetIds.length > 0) {
            await repos.tasks.updateSectionForTaskIds(
              sectionResetIds,
              nextDescendantSectionId,
              nowIso,
            );
          }
          await remapMovingSubtreeStatusesInTx(
            repos,
            movingInheritedDescendants,
            sourceProject.id,
            targetProject.id,
            prefetchedTargetStatuses,
            nowIso,
          );
          await assignMissingKeysForSubtreeInTx(
            repos,
            updated,
            movingInheritedDescendants,
            targetProject,
            nowIso,
          );
          const movedTaskIds = [
            updated.id,
            ...movingInheritedDescendants.map((d) => d.id),
          ];
          await repos.taskRecurrences.updateProjectForTaskIds?.(
            movedTaskIds,
            targetProject.id,
            nowIso,
          );
          const clearedIncoming =
            (await repos.tasks.clearIncomingTriageMerges?.(
              movedTaskIds,
              nowIso,
            )) ?? [];
          for (const item of clearedIncoming) {
            const clearedProjId = item.projectId ?? sourceProject.id;
            await appendOutbox(repos, {
              workspaceId: existing.workspaceId,
              projectId: clearedProjId,
              eventType: "task.updated",
              action: "task.update",
              outcome: "succeeded",
              actor,
              targetType: "task",
              targetId: item.id,
              reasonCode: null,
              payload: {
                taskId: item.id,
                taskVersion: item.version,
                projectId: clearedProjId,
                changes: {
                  triageState: "none",
                  triageMergedIntoTaskId: null,
                },
              },
            });
          }
          await repos.devFlow.updateTaskGithubLinksProject?.(
            movedTaskIds,
            targetProject.id,
            nowIso,
          );
          for (const movedTaskId of movedTaskIds) {
            await repos.customFields.deleteAllValuesForTask(movedTaskId);
          }
          for (const desc of movingInheritedDescendants) {
            if (
              desc.cycleId !== null ||
              desc.triageMergedIntoTaskId !== null ||
              desc.triageState === "merged"
            ) {
              await repos.tasks.update(desc.id, {
                ...(desc.cycleId !== null ? { cycleId: null } : {}),
                ...(desc.triageMergedIntoTaskId !== null
                  ? { triageMergedIntoTaskId: null }
                  : {}),
                ...(desc.triageState === "merged"
                  ? { triageState: "none" as const }
                  : {}),
                updatedAt: nowIso,
              });
            }
          }
        } else if (
          resolvedSectionId !== undefined &&
          updated.sectionId !== existing.sectionId
        ) {
          propagatedSectionDescendants =
            await propagateSectionToLockedSameProjectDescendantsInTx(
              repos,
              [existing.id],
              targetProject.id,
              updated.sectionId,
              nowIso,
              resolvedCtx.lockedById!,
            );
        }

        let customFieldEventData:
          | {
              changedFieldIds: string[];
              beforeCustomFields: Record<string, CustomFieldValue>;
              afterCustomFields: Record<string, CustomFieldValue>;
              referenceDate: string;
            }
          | undefined;
        if (workflow.values && Object.keys(workflow.values).length) {
          const beforeHydrated = await hydrateTasksCustomFieldsInTx(repos, [
            { id: updated.id, effectiveProjectId: targetProject.id },
          ]);
          const beforeCustomFields: Record<string, CustomFieldValue> =
            beforeHydrated.get(updated.id) ?? {};
          const cfApplied = await applyTaskCustomFieldsInTx(repos, {
            workspaceId: targetProject.workspaceId,
            projectId: targetProject.id,
            taskId: updated.id,
            updatedBy: actor.userId,
            values: workflow.values,
            enforceAllRequired: false,
            nowIso,
          });
          if (!cfApplied.ok) {
            throw new RollbackWorkResultError(cfApplied.failure);
          }
          const afterHydrated = await hydrateTasksCustomFieldsInTx(repos, [
            { id: updated.id, effectiveProjectId: targetProject.id },
          ]);
          const afterCustomFields: Record<string, CustomFieldValue> =
            afterHydrated.get(updated.id) ?? {};
          const submittedKeys = Object.keys(workflow.values);
          const changedFieldIds = submittedKeys.filter(
            (fid) =>
              !areCustomFieldValuesEqual(
                beforeCustomFields[fid] ?? null,
                afterCustomFields[fid] ?? null,
              ),
          );
          const referenceDate = await resolveWorkspaceReferenceDate(
            repos,
            targetProject.workspaceId,
            nowIso,
          );
          customFieldEventData = {
            changedFieldIds,
            beforeCustomFields,
            afterCustomFields,
            referenceDate,
          };
        }

        const updateOutboxEvent = await appendOutbox(repos, {
          workspaceId: targetProject.workspaceId,
          projectId: targetProject.id,
          eventType: isMovingProject ? "task.moved" : "task.updated",
          action: isMovingProject ? "task.move" : "task.update",
          outcome: "succeeded",
          actor,
          targetType: "task",
          targetId: updated.id,
          reasonCode: null,
          payload: {
            taskId: updated.id,
            taskVersion: updated.version,
            ...(isMovingProject
              ? {}
              : {
                  before: { statusId: existing.statusId, assigneeId: existing.assigneeId, completedAt: existing.completedAt },
                  after: { statusId: updated.statusId, assigneeId: updated.assigneeId, completedAt: updated.completedAt },
                }),
            ...(customFieldEventData ? customFieldEventData : {}),
            projectId: targetProject.id,
            ...(isMovingProject ? { fromProjectId: sourceProject.id } : {}),
            ...(didRebalance ? { rebalanced: true } : {}),
            changes: {
              ...(patch.title !== undefined ? { title: updated.title } : {}),
              ...(patch.description !== undefined
                ? { description: updated.description }
                : {}),
              ...(newParentId !== undefined ? { parentTaskId: updated.parentTaskId, sortOrder: updated.sortOrder } : {}),
              ...(isMovingProject ? { projectId: updated.projectId } : {}),
              ...(resolvedStatusId !== undefined
                ? { statusId: updated.statusId }
                : {}),
              ...(resolvedSectionId !== undefined
                ? { sectionId: updated.sectionId }
                : {}),
              ...(patch.assigneeId !== undefined
                ? { assigneeId: updated.assigneeId }
                : {}),
              ...(actualHours !== undefined ? { actualHours: updated.actualHours ?? null } : {}),
              ...(patch.estimateHours !== undefined ? { estimateHours: updated.estimateHours ?? null } : {}),
              ...(patch.startOn !== undefined ? { startOn: updated.startOn } : {}),
              ...(patch.dueOn !== undefined ? { dueOn: updated.dueOn } : {}),
              ...(patch.completedAt !== undefined
                ? { completedAt: updated.completedAt }
                : {}),
              ...(patch.taskKind !== undefined
                ? { taskKind: updated.taskKind }
                : {}),
              ...(patch.progress !== undefined
                ? { progress: updated.progress }
                : {}),
            },
          },
        });
        await appendPropagatedSectionOutboxInTx(repos, {
          workspaceId: targetProject.workspaceId,
          projectId: targetProject.id,
          actor,
          propagated: propagatedSectionDescendants,
          sectionId: updated.sectionId,
        });

        if (updated.assigneeId && updated.assigneeId !== existing.assigneeId) {
          await autoFollowInTx(repos, {
            taskId: updated.id,
            workspaceId: targetProject.workspaceId,
            userId: updated.assigneeId,
            source: "assignee",
            addedByUserId: actor.userId,
            nowIso,
          });
        }

        if (
          updated.assigneeId &&
          updated.assigneeId !== existing.assigneeId &&
          updated.assigneeId !== actor.userId
        ) {
          await notifyTaskRecipientsInTx(repos, deps, {
            workspaceId: targetProject.workspaceId,
            project: targetProject,
            task: {
              id: updated.id,
              version: updated.version,
              title: updated.title,
              dueOn: updated.dueOn,
            },
            actor,
            kind: "task_assigned",
            emailKind: "task_assigned",
            recipientUserIds: [updated.assigneeId],
            title: `Assigned: ${updated.title}`,
            bodyPreview: updated.title,
            sourceEventId: updateOutboxEvent.eventId,
            appendOutbox,
          });
        }

        const isCompletionTransition =
          existing.deletedAt === null && updated.deletedAt === null &&
          existing.completedAt === null && updated.completedAt !== null;
        if (existing.deletedAt === null && updated.deletedAt === null) {
          if (isCompletionTransition || updated.statusId !== existing.statusId) {
            const st =
              updated.statusId === null
                ? null
                : (prefetchedTargetStatuses?.find(
                    (s) => s.id === updated.statusId,
                  ) ??
                  (await repos.statuses.findById(updated.statusId)));
            await notifyTaskFollowersInTx(repos, deps, {
              workspaceId: targetProject.workspaceId,
              project: targetProject,
              task: { id: updated.id, version: updated.version, title: updated.title },
              actor,
              kind: isCompletionTransition ? "task_completed" : "status_changed",
              emailKind: null,
              title: isCompletionTransition ? `Completed: ${updated.title}` : `Status changed: ${updated.title}`,
              bodyPreview: st?.name ?? "",
              sourceEventId: updateOutboxEvent.eventId,
              appendOutbox,
            });
          }

          if (updated.dueOn !== existing.dueOn) {
            await notifyTaskFollowersInTx(repos, deps, {
              workspaceId: targetProject.workspaceId,
              project: targetProject,
              task: {
                id: updated.id,
                version: updated.version,
                title: updated.title,
                dueOn: updated.dueOn,
              },
              actor,
              kind: "due_changed",
              emailKind: null,
              title: `Due date changed: ${updated.title}`,
              bodyPreview: updated.dueOn ?? "",
              sourceEventId: updateOutboxEvent.eventId,
              appendOutbox,
            });
          }

          if (updated.description !== existing.description && updated.description && updated.description.includes("@")) {
            const prevUserIds = new Set(
              existing.description && existing.description.includes("@")
                ? await resolveReadableMentionedUsersInTx(
                    repos,
                    targetProject.workspaceId,
                    targetProject,
                    existing.description,
                    { task: existing, authzEvaluator: deps.authzEvaluator },
                  )
                : [],
            );
            const nextUserIds = await resolveReadableMentionedUsersInTx(
              repos,
              targetProject.workspaceId,
              targetProject,
              updated.description,
              { task: updated, authzEvaluator: deps.authzEvaluator },
            );
            const mentionedUsers = nextUserIds.filter((uid) => !prevUserIds.has(uid));
            if (mentionedUsers.length > 0) {
              for (const mentionedUserId of mentionedUsers) {
                await autoFollowInTx(repos, {
                  taskId: updated.id,
                  workspaceId: targetProject.workspaceId,
                  userId: mentionedUserId,
                  source: "mention",
                  addedByUserId: actor.userId,
                  nowIso,
                });
              }
              await notifyTaskRecipientsInTx(repos, deps, {
                workspaceId: targetProject.workspaceId,
                project: targetProject,
                task: {
                  id: updated.id,
                  version: updated.version,
                  title: updated.title,
                  dueOn: updated.dueOn,
                },
                actor,
                kind: "mention",
                emailKind: "mention",
                recipientUserIds: mentionedUsers,
                title: `Mentioned in ${updated.title}`,
                bodyPreview: stripMarkdownForSnippet(updated.description).slice(0, 200),
                sourceEventId: updateOutboxEvent.eventId,
                appendOutbox,
              });
            }
          }
        }

        let nextRecurringTask: TaskResponse["nextRecurringTask"] = null;
        if (isCompletionTransition && hooks?.onTaskCompletedInTx) {
          nextRecurringTask = await hooks.onTaskCompletedInTx(
            repos, actor, targetProject, updated, nowIso, didRebalance,
          );
        }

        const [
          issueKey,
          activeNamespace,
          assigneeNames,
          approvalStatuses,
          customFieldsByTaskId,
        ] = await Promise.all([
          repos.issueKeys.findByTaskId(updated.id),
          repos.issueKeys.findNamespaceByProjectId(targetProject.id),
          resolveAssigneeDisplayNames(repos, [updated]),
          repos.taskApprovals.latestStatusByTaskIds(updated.workspaceId, [
            updated.id,
          ]),
          hydrateTasksCustomFieldsInTx(repos, [
            { id: updated.id, effectiveProjectId: targetProject.id },
          ], !!workflow.fieldId),
        ]);

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            task: toTaskDto(
              updated,
              targetProject.id,
              issueKey,
              activeNamespace !== null,
              updated.assigneeId
                ? (assigneeNames.get(updated.assigneeId) ?? null)
                : undefined,
              approvalStatuses.get(updated.id),
              customFieldsByTaskId.get(updated.id),
            ),
            ...(nextRecurringTask !== null ? { nextRecurringTask } : {}),
          },
        };
          });
        } catch (error) {
          if (error instanceof MoveDenied) {
            await trackedUow.run(repos => appendOutbox(repos, error.audit));
            return error.result;
          }
          if (error instanceof RollbackWorkResultError) {
            return error.result as WorkUseCaseResult<TaskResponse>;
          }
          if (error instanceof StartLockOrderRetryError) {
            continue;
          }
          if (error instanceof RebalanceRequiredRetryError) {
            didRebalance = true;
            await rebalanceSiblingsInOwnTx(error.projectId, error.parentTaskId);
            continue;
          }
          throw error;
        }
      }

      throw new Error("Task update lock-order retry budget exceeded");
    },

    async moveTask(
      actor: AuditActorContext,
      taskRef: string,
      input: MoveTaskRequest & Record<string, unknown>,
      options?: { workspaceId?: WorkspaceId; requireExpectedVersion?: boolean },
    ): Promise<WorkUseCaseResult<TaskResponse>> {
      if (actor.channel === "automation") {
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        typeof input.projectId !== "string" ||
        !isValidEntityId("prj", input.projectId)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.statusId !== undefined &&
        input.statusId !== null &&
        (typeof input.statusId !== "string" ||
          !isValidEntityId("sts", input.statusId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.sectionId !== undefined &&
        input.sectionId !== null &&
        (typeof input.sectionId !== "string" ||
          !isValidEntityId("sec", input.sectionId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      return this.updateTask(
        actor,
        taskRef,
        {
          projectId: input.projectId,
          ...(input.statusId !== undefined ? { statusId: input.statusId } : {}),
          ...(input.sectionId !== undefined
            ? { sectionId: input.sectionId }
            : {}),
          ...(input.expectedVersion !== undefined
            ? { expectedVersion: input.expectedVersion }
            : {}),
        },
        { ...options, customFieldGuard: input.customFieldGuard },
      );
    },

    async searchTasks(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      input: {
        query?: string;
        projectRef?: string;
        limit?: number;
      },
    ): Promise<WorkUseCaseResult<TaskSearchResponse>> {
      const rawQuery = typeof input.query === "string" ? input.query : "";
      const trimmedQuery = rawQuery.trim();
      const rawLimit =
        typeof input.limit === "number" && Number.isFinite(input.limit)
          ? Math.trunc(input.limit)
          : 20;
      const limit = Math.min(Math.max(rawLimit, 1), 100);

      return trackedUow.run(async (repos) => {
        const wsMembership = actor.userId
          ? await repos.memberships.findByWorkspaceAndUser(workspaceId, actor.userId)
          : null;
        if (!wsMembership) {
          await appendOutbox(repos, {
            workspaceId: null,
            projectId: null,
            eventType: "task.search.denied",
            action: "task.search",
            outcome: "denied",
            actor,
            targetType: "workspace",
            targetId: workspaceId,
            reasonCode: "FORBIDDEN",
            payload: { workspaceId },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const items = await searchWorkspaceInTx(repos, actor, workspaceId, {
          trimmedQuery,
          projectRef: input.projectRef,
          limit,
        });
        if (!items.ok) {
          return items;
        }
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            query: rawQuery,
            items: items.data,
          },
        };
      });
    },

    async searchTasksByRef(
      actor: AuditActorContext,
      input: {
        query?: string;
        workspaceId?: WorkspaceId;
        projectRef?: string;
        limit?: number;
      },
    ): Promise<WorkUseCaseResult<TaskSearchResponse>> {
      if (input.workspaceId !== undefined) {
        if (!isValidEntityId("wks", input.workspaceId)) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        return this.searchTasks(actor, input.workspaceId, {
          query: input.query,
          projectRef: input.projectRef,
          limit: input.limit,
        });
      }

      const rawQuery = typeof input.query === "string" ? input.query : "";
      const trimmedQuery = rawQuery.trim();
      const rawLimit =
        typeof input.limit === "number" && Number.isFinite(input.limit)
          ? Math.trunc(input.limit)
          : 20;
      const limit = Math.min(Math.max(rawLimit, 1), 100);

      return trackedUow.run(async (repos) => {
        if (input.projectRef !== undefined && input.projectRef.trim() !== "") {
          const resolvedProject =
            await resolveReadableProjectRefInTx<TaskSearchResponse>(
              repos,
              actor,
              input.projectRef,
            );
          if (!resolvedProject.found) {
            if (resolvedProject.deniedProject) {
              await appendOutbox(repos, {
                workspaceId: resolvedProject.deniedProject.workspaceId,
                projectId: resolvedProject.deniedProject.id,
                eventType: "task.search.denied",
                action: "task.search",
                outcome: "denied",
                actor,
                targetType: "project",
                targetId: resolvedProject.deniedProject.id,
                reasonCode: "FORBIDDEN",
                payload: {
                  workspaceId: resolvedProject.deniedProject.workspaceId,
                  projectRef: input.projectRef.trim(),
                },
              });
            }
            return resolvedProject.failure;
          }

          const items = await searchWorkspaceInTx(
            repos,
            actor,
            resolvedProject.project.workspaceId,
            {
              trimmedQuery,
              projectRef: resolvedProject.project.id,
              limit,
            },
          );
          if (!items.ok) {
            return items as WorkUseCaseResult<TaskSearchResponse>;
          }
          return {
            ok: true,
            data: {
              contractVersion: CONTRACT_VERSION,
              query: rawQuery,
              items: items.data,
            },
          };
        }

        const summaries = actor.userId
          ? await repos.memberships.listSummariesForUser(actor.userId)
          : [];
        if (summaries.length === 0) {
          return {
            ok: true,
            data: {
              contractVersion: CONTRACT_VERSION,
              query: rawQuery,
              items: [],
            },
          };
        }

        const collected: TaskSearchItemDto[] = [];
        for (const summary of summaries) {
          const res = await searchWorkspaceInTx(
            repos,
            actor,
            summary.workspaceId,
            { trimmedQuery, limit },
          );
          if (res.ok) {
            collected.push(...res.data);
          }
        }

        const exactPriority = (kind: TaskSearchMatchKind): number =>
          kind === "exact_id" ? 0 : kind === "exact_key" ? 1 : 2;
        const deduped = new Map<TaskPublicId, TaskSearchItemDto>();
        for (const item of collected) {
          const prev = deduped.get(item.task.id);
          if (
            !prev ||
            exactPriority(item.matchKind) < exactPriority(prev.matchKind)
          ) {
            deduped.set(item.task.id, item);
          }
        }

        const sorted = Array.from(deduped.values()).sort((a, b) => {
          const pa = exactPriority(a.matchKind);
          const pb = exactPriority(b.matchKind);
          if (pa !== pb) {
            return pa - pb;
          }
          if (a.task.updatedAt !== b.task.updatedAt) {
            return a.task.updatedAt > b.task.updatedAt ? -1 : 1;
          }
          return a.task.id > b.task.id ? -1 : a.task.id < b.task.id ? 1 : 0;
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            query: rawQuery,
            items: sorted.slice(0, limit),
          },
        };
      });
    },

    async copyTask(
      actor: AuditActorContext,
      sourceTaskRef: string,
      input: CopyTaskRequest & Record<string, unknown>,
      options?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<TaskResponse>> {
      if (actor.channel === "automation") return fail(403, "FORBIDDEN", "error.forbidden");
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.title !== undefined &&
        (typeof input.title !== "string" || input.title.trim() === "")
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.projectId !== undefined &&
        (typeof input.projectId !== "string" || !isValidEntityId("prj", input.projectId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.parentTaskId !== undefined &&
        input.parentTaskId !== null &&
        (typeof input.parentTaskId !== "string" ||
          !isValidEntityId("tsk", input.parentTaskId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.inheritParentProject !== undefined &&
        typeof input.inheritParentProject !== "boolean"
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.sectionId !== undefined &&
        input.sectionId !== null &&
        (typeof input.sectionId !== "string" ||
          !isValidEntityId("sec", input.sectionId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      let didRebalance = false;

      for (let attempt = 0; attempt < MAX_START_LOCK_RETRIES + 2; attempt += 1) {
        try {
          return await trackedUow.run(async (repos) => {
            const discovered = await resolveTaskRefInTx<TaskResponse>(
              repos,
              actor,
              sourceTaskRef,
              { ...options, lockForWrite: false },
            );
            if (!discovered.found) {
              if (discovered.deniedTarget) {
                await appendOutbox(repos, {
                  workspaceId:
                    discovered.deniedTarget.effectiveProject.workspaceId,
                  projectId: discovered.deniedTarget.effectiveProject.id,
                  eventType: "task.copy.denied",
                  action: "task.copy",
                  outcome: "denied",
                  actor,
                  targetType: "task",
                  targetId: discovered.deniedTarget.task.id,
                  reasonCode: "FORBIDDEN",
                  payload: {
                    taskId: discovered.deniedTarget.task.id,
                    projectId: discovered.deniedTarget.effectiveProject.id,
                  },
                });
              }
              return discovered.failure;
            }
            if (!canReadProject(discovered.ctx.role)) {
              await appendOutbox(repos, {
                workspaceId: discovered.ctx.effectiveProject.workspaceId,
                projectId: discovered.ctx.effectiveProject.id,
                eventType: "task.copy.denied",
                action: "task.copy",
                outcome: "denied",
                actor,
                targetType: "task",
                targetId: discovered.ctx.task.id,
                reasonCode: "FORBIDDEN",
                payload: {
                  taskId: discovered.ctx.task.id,
                  projectId: discovered.ctx.effectiveProject.id,
                },
              });
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            const projectIdsToLock = [discovered.ctx.effectiveProject.id];
            if (
              input.projectId !== undefined &&
              input.projectId !== discovered.ctx.effectiveProject.id
            ) {
              projectIdsToLock.push(input.projectId);
            }
            projectIdsToLock.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
            for (const pid of projectIdsToLock) {
              await repos.projects.lockForTaskWrite(pid);
            }

            const locked = await loadTaskContextInTx(
              repos,
              actor,
              discovered.ctx.task.id,
              options?.workspaceId,
              { lockForWrite: true },
            );
            if (!locked) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            if (
              locked.effectiveProject.id !== discovered.ctx.effectiveProject.id
            ) {
              throw new StartLockOrderRetryError();
            }

            const {
              task: sourceTask,
              effectiveProject: sourceProject,
              role: sourceRole,
            } = locked;
        const copySourceReadAuthz = await evaluateProjectAuthz(
          repos,
          actor,
          sourceProject,
          {
            resourceType: "task",
            resourceId: sourceTask.id,
            resourceVersion: sourceTask.version,
            action: "read",
            legacyAllowed: canReadProject(sourceRole),
          },
        );
        if (!copySourceReadAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: sourceProject.workspaceId,
            projectId: sourceProject.id,
            eventType: "task.copy.denied",
            action: "task.copy",
            outcome: "denied",
            actor,
            targetType: "task",
            targetId: sourceTask.id,
            reasonCode: copySourceReadAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: {
              taskId: sourceTask.id,
              projectId: sourceProject.id,
              ...(copySourceReadAuthz.deniedByDualEnforcement
                ? {
                    accessKitReasonCode: copySourceReadAuthz.reasonCode,
                    policyRevision: copySourceReadAuthz.policyRevision,
                  }
                : {}),
            },
          });
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        let targetProject = sourceProject;
        let targetRole = sourceRole;
        if (input.projectId !== undefined && input.projectId !== sourceProject.id) {
          const requestedTarget = await repos.projects.findById(input.projectId);
          if (!requestedTarget) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          const requestedTargetRole = await resolveActorProjectRole(
            repos,
            actor.userId,
            requestedTarget,
          );
          const copyTargetReadAuthz = await evaluateProjectAuthz(
            repos,
            actor,
            requestedTarget,
            {
              resourceType: "task",
              resourceId: requestedTarget.id,
              resourceVersion: requestedTarget.version,
              action: "read",
              legacyAllowed: canReadProject(requestedTargetRole),
            },
          );
          if (!copyTargetReadAuthz.allowed) {
            await appendOutbox(repos, {
              workspaceId: requestedTarget.workspaceId,
              projectId: requestedTarget.id,
              eventType: "task.copy.denied",
              action: "task.copy",
              outcome: "denied",
              actor,
              targetType: "project",
              targetId: requestedTarget.id,
              reasonCode: copyTargetReadAuthz.deniedByDualEnforcement
                ? "ACCESSKIT_DUAL_DENY"
                : "FORBIDDEN",
              payload: {
                sourceTaskId: sourceTask.id,
                projectId: requestedTarget.id,
                ...(copyTargetReadAuthz.deniedByDualEnforcement
                  ? {
                      accessKitReasonCode: copyTargetReadAuthz.reasonCode,
                      policyRevision: copyTargetReadAuthz.policyRevision,
                    }
                  : {}),
              },
            });
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          if (requestedTarget.workspaceId !== sourceProject.workspaceId) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          targetProject = requestedTarget;
          targetRole = requestedTargetRole;
        }

        const copyTargetWriteAuthz = await evaluateProjectAuthz(
          repos,
          actor,
          targetProject,
          {
            resourceType: "task",
            resourceId: sourceTask.id,
            resourceVersion: sourceTask.version,
            action: "write",
            legacyAllowed: canWriteProjectTasks(targetRole),
          },
        );
        if (!copyTargetWriteAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: targetProject.workspaceId,
            projectId: targetProject.id,
            eventType: "task.copy.denied",
            action: "task.copy",
            outcome: "denied",
            actor,
            targetType: "project",
            targetId: targetProject.id,
            reasonCode: copyTargetWriteAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: {
              sourceTaskId: sourceTask.id,
              projectId: targetProject.id,
              ...(copyTargetWriteAuthz.deniedByDualEnforcement
                ? {
                    accessKitReasonCode: copyTargetWriteAuthz.reasonCode,
                    policyRevision: copyTargetWriteAuthz.policyRevision,
                  }
                : {}),
            },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const parentTaskId = input.parentTaskId ?? null;
        let parentDepth = 0;
        if (parentTaskId) {
          const parentLocked = await lockTaskChainInTx(repos, parentTaskId);
          if (!parentLocked) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          if (parentLocked.project.id !== targetProject.id) {
            const parentAccessFailure =
              await verifyCrossProjectParentReadableInTx<TaskResponse>(
                repos,
                actor,
                parentTaskId,
                parentLocked.project,
              );
            if (parentAccessFailure) {
              return parentAccessFailure;
            }
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          parentDepth = parentLocked.depth;
        }

        const storedProjectId =
          parentTaskId && input.inheritParentProject !== false ? null : targetProject.id;

        if (storedProjectId === null && parentDepth + 1 >= MAX_PARENT_HOPS) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }

        let resolvedStatusId: StatusId | null = null;
        if (targetProject.id === sourceProject.id) {
          resolvedStatusId = sourceTask.statusId;
        } else {
          const targetStatuses = await repos.statuses.listByProject(targetProject.id);
          resolvedStatusId = targetStatuses[0]?.id ?? null;
        }

        let resolvedSectionId: SectionId | null | undefined = input.sectionId;
        if (input.sectionId !== undefined) {
          if (input.sectionId !== null) {
            const targetSection = await repos.sections.findById(input.sectionId);
            if (!targetSection || targetSection.projectId !== targetProject.id) {
              return fail(400, "VALIDATION_ERROR", "error.validation");
            }
          }
          resolvedSectionId = input.sectionId;
        } else if (
          targetProject.id === sourceProject.id &&
          sourceTask.sectionId !== null
        ) {
          const sourceSection = await repos.sections.findById(
            sourceTask.sectionId,
          );
          resolvedSectionId =
            sourceSection && sourceSection.projectId === targetProject.id
              ? sourceSection.id
              : null;
        } else if (targetProject.id !== sourceProject.id) {
          resolvedSectionId = undefined;
        }

        const { task, issueKey } = await insertTaskAndIssueKeyInTx(repos, {
          actor,
          effectiveProject: targetProject,
          storedProjectId,
          parentTaskId,
          statusId: resolvedStatusId,
          ...(resolvedSectionId !== undefined
            ? { sectionId: resolvedSectionId }
            : {}),
          title: typeof input.title === "string" ? input.title.trim() : sourceTask.title,
          description: sourceTask.description,
          assigneeId: sourceTask.assigneeId,
          estimateHours: sourceTask.estimateHours,
          startOn: sourceTask.startOn,
          dueOn: sourceTask.dueOn,
          taskKind: sourceTask.taskKind,
          progress: 0,
          creationKind: "copy",
          copiedFromTaskId: sourceTask.id,
          rebalanced: didRebalance,
          ...(targetProject.id === sourceProject.id
            ? {
                afterInsertBeforeOutbox: async (createdTask) => {
                  const carriedCustomFields = await collectCarryOverCustomFieldsInTx(
                    repos,
                    {
                      workspaceId: targetProject.workspaceId,
                      projectId: targetProject.id,
                      sourceTaskId: sourceTask.id,
                    },
                  );
                  if (Object.keys(carriedCustomFields).length === 0) {
                    return undefined;
                  }
                  const cfApplied = await applyTaskCustomFieldsInTx(repos, {
                    workspaceId: targetProject.workspaceId,
                    projectId: targetProject.id,
                    taskId: createdTask.id,
                    updatedBy: null,
                    values: carriedCustomFields,
                    enforceAllRequired: false,
                    nowIso: createdTask.createdAt,
                  });
                  if (!cfApplied.ok) {
                    throw new RollbackWorkResultError(cfApplied.failure);
                  }
                  const cfHydrated = await hydrateTasksCustomFieldsInTx(repos, [
                    { id: createdTask.id, effectiveProjectId: targetProject.id },
                  ]);
                  const afterCustomFields = cfHydrated.get(createdTask.id) ?? {};
                  const referenceDate =
                    Object.keys(afterCustomFields).length > 0
                      ? await resolveWorkspaceReferenceDate(
                          repos,
                          targetProject.workspaceId,
                          createdTask.createdAt,
                        )
                      : undefined;
                  return {
                    afterCustomFields,
                    ...(referenceDate ? { referenceDate } : {}),
                  };
                },
              }
            : {}),
        });

        await autoFollowInTx(repos, {
          taskId: task.id,
          workspaceId: targetProject.workspaceId,
          userId: actor.userId,
          source: "creator",
          addedByUserId: actor.userId,
          nowIso: task.createdAt,
        });
        if (task.assigneeId) {
          await autoFollowInTx(repos, {
            taskId: task.id,
            workspaceId: targetProject.workspaceId,
            userId: task.assigneeId,
            source: "assignee",
            addedByUserId: actor.userId,
            nowIso: task.createdAt,
          });
        }
        if (task.assigneeId && task.assigneeId !== actor.userId) {
          await notifyTaskRecipientsInTx(repos, deps, {
            workspaceId: targetProject.workspaceId,
            project: targetProject,
            task: { id: task.id, version: task.version, title: task.title, dueOn: task.dueOn },
            actor,
            kind: "task_assigned",
            emailKind: "task_assigned",
            recipientUserIds: [task.assigneeId],
            title: `Assigned: ${task.title}`,
            bodyPreview: task.title,
            sourceEventId: deps.idGenerator.next("evt"),
            appendOutbox,
          });
        }

        const [assigneeNames, customFieldsByTaskId] = await Promise.all([
          resolveAssigneeDisplayNames(repos, [task]),
          hydrateTasksCustomFieldsInTx(repos, [
            { id: task.id, effectiveProjectId: targetProject.id },
          ]),
        ]);
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            task: toTaskDto(
              task,
              targetProject.id,
              issueKey,
              true,
              task.assigneeId ? (assigneeNames.get(task.assigneeId) ?? null) : undefined,
              undefined,
              customFieldsByTaskId.get(task.id),
            ),
          },
        };
          });
        } catch (error) {
          if (error instanceof StartLockOrderRetryError) {
            continue;
          }
          if (error instanceof RebalanceRequiredRetryError) {
            didRebalance = true;
            await rebalanceSiblingsInOwnTx(error.projectId, error.parentTaskId);
            continue;
          }
          throw error;
        }
      }

      throw new Error("Task copy lock-order retry budget exceeded");
    },

    async reorderTask(
      actor: AuditActorContext,
      taskRef: string,
      input: ReorderTaskRequest & Record<string, unknown>,
      options?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<TaskResponse>> {
      if (actor.channel === "automation") {
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const validAnchor = (id: unknown, anchor: ReorderTaskRequest["expectedBefore"]) =>
        id == null ? anchor === undefined :
          isPlainObject(anchor) && Object.keys(anchor).length === 3 &&
          Number.isSafeInteger(anchor.version) && anchor.version > 0 &&
          typeof anchor.sortOrder === "string" && anchor.sortOrder.length > 0 &&
          typeof anchor.updatedAt === "string" && isValidIsoTimestamp(anchor.updatedAt);
      if (!Number.isSafeInteger(input.expectedVersion) || (input.expectedVersion ?? 0) < 1 ||
          typeof input.expectedUpdatedAt !== "string" || !isValidIsoTimestamp(input.expectedUpdatedAt) ||
          !validAnchor(input.beforeTaskId, input.expectedBefore) ||
          !validAnchor(input.afterTaskId, input.expectedAfter)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const beforeTaskId = input.beforeTaskId ?? null;
      const afterTaskId = input.afterTaskId ?? null;
      if (
        input.beforeTaskId !== undefined &&
        input.beforeTaskId !== null &&
        (typeof input.beforeTaskId !== "string" ||
          !isValidEntityId("tsk", input.beforeTaskId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.afterTaskId !== undefined &&
        input.afterTaskId !== null &&
        (typeof input.afterTaskId !== "string" ||
          !isValidEntityId("tsk", input.afterTaskId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.sectionId !== undefined &&
        input.sectionId !== null &&
        (typeof input.sectionId !== "string" ||
          !isValidEntityId("sec", input.sectionId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        beforeTaskId === null &&
        afterTaskId === null &&
        input.sectionId === undefined
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (beforeTaskId !== null && afterTaskId !== null && beforeTaskId === afterTaskId) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        options?.workspaceId !== undefined &&
        !isValidEntityId("wks", options.workspaceId)
      ) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }

      let useRebalanceTx = false;

      for (let attempt = 0; attempt < MAX_START_LOCK_RETRIES + 3; attempt += 1) {
        try {
          return await trackedUow.run(async (repos) => {
            const discovered = await resolveTaskRefInTx<TaskResponse>(
              repos,
              actor,
              taskRef,
              { ...options, lockForWrite: false },
            );
            if (!discovered.found) {
              if (discovered.deniedTarget) {
                await appendOutbox(repos, {
                  workspaceId:
                    discovered.deniedTarget.effectiveProject.workspaceId,
                  projectId: discovered.deniedTarget.effectiveProject.id,
                  eventType: "task.update.denied",
                  action: "task.reorder",
                  outcome: "denied",
                  actor,
                  targetType: "task",
                  targetId: discovered.deniedTarget.task.id,
                  reasonCode: "FORBIDDEN",
                  payload: {
                    taskId: discovered.deniedTarget.task.id,
                    projectId: discovered.deniedTarget.effectiveProject.id,
                  },
                });
              }
              return discovered.failure;
            }
            if (!canReadProject(discovered.ctx.role)) {
              await appendOutbox(repos, {
                workspaceId: discovered.ctx.effectiveProject.workspaceId,
                projectId: discovered.ctx.effectiveProject.id,
                eventType: "task.update.denied",
                action: "task.reorder",
                outcome: "denied",
                actor,
                targetType: "task",
                targetId: discovered.ctx.task.id,
                reasonCode: "FORBIDDEN",
                payload: {
                  taskId: discovered.ctx.task.id,
                  projectId: discovered.ctx.effectiveProject.id,
                },
              });
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            const projectId = discovered.ctx.effectiveProject.id;
            const targetId = discovered.ctx.task.id;
            // Acquire project-level lock before any task row lock, and acquire FOR UPDATE
            // up front when rebalancing to avoid FOR KEY SHARE -> FOR UPDATE upgrade deadlocks.
            if (useRebalanceTx) {
              const lockedProj = await repos.projects.findByIdForUpdate(projectId);
              if (!lockedProj) {
                return fail(404, "NOT_FOUND", "error.notFound");
              }
            } else {
              const lockedProj = await repos.projects.lockForTaskWrite(projectId);
              if (!lockedProj) {
                return fail(404, "NOT_FOUND", "error.notFound");
              }
            }

            // Discover ancestor chain read-only first so the target task, its ancestors,
            // and any neighbor / rebalance targets can be locked together in canonical ID order.
            const chainIds: TaskPublicId[] = [];
            const chainSeen = new Set<TaskPublicId>();
            let cursorId: TaskPublicId | null = targetId;
            let targetHint: TaskRecord | null = null;
            for (let hop = 0; hop < MAX_PARENT_HOPS && cursorId; hop += 1) {
              if (chainSeen.has(cursorId)) {
                return fail(404, "NOT_FOUND", "error.notFound");
              }
              chainSeen.add(cursorId);
              chainIds.push(cursorId);
              const row = await repos.tasks.findById(cursorId);
              if (!row) {
                return fail(404, "NOT_FOUND", "error.notFound");
              }
              if (!targetHint) {
                targetHint = row;
              }
              if (row.projectId !== null) {
                break;
              }
              cursorId = row.parentTaskId;
            }
            if (!targetHint) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            const lockIds = new Set<TaskPublicId>(chainIds);
            if (beforeTaskId !== null) lockIds.add(beforeTaskId);
            if (afterTaskId !== null) lockIds.add(afterTaskId);

            const expectedParentId = targetHint.parentTaskId;
            const expectedStoredProjectId = targetHint.projectId ?? projectId;
            if (useRebalanceTx) {
              const siblings =
                expectedParentId !== null
                  ? await repos.tasks.listSubtasks(expectedParentId)
                  : await repos.tasks.listTopLevelByProject(expectedStoredProjectId);
              for (const sibling of siblings) {
                lockIds.add(sibling.id);
              }
            }
            if (input.sectionId !== undefined) {
              const preDescendants = await collectSameProjectDescendantsInTx(
                repos,
                [targetId],
                projectId,
              );
              for (const desc of preDescendants) {
                lockIds.add(desc.id);
              }
            }

            const lockedRows = await repos.tasks.lockByIdsForUpdate(
              Array.from(lockIds),
            );
            const byId = new Map(lockedRows.map((t) => [t.id, t]));
            const existing = byId.get(targetId);
            if (!existing) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            if (options?.workspaceId && existing.workspaceId !== options.workspaceId) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            // Re-verify inherited project chain under locked rows.
            let walkCurrent: TaskRecord = existing;
            const walkSeen = new Set<TaskPublicId>();
            let resolvedProjectId: ProjectId | null = null;
            for (let hop = 0; hop < MAX_PARENT_HOPS; hop += 1) {
              if (walkCurrent.projectId) {
                resolvedProjectId = walkCurrent.projectId;
                break;
              }
              if (!walkCurrent.parentTaskId || walkSeen.has(walkCurrent.parentTaskId)) {
                return fail(404, "NOT_FOUND", "error.notFound");
              }
              walkSeen.add(walkCurrent.id);
              const lockedParent = byId.get(walkCurrent.parentTaskId);
              if (!lockedParent) {
                throw new StartLockOrderRetryError();
              }
              if (lockedParent.workspaceId !== existing.workspaceId) {
                return fail(404, "NOT_FOUND", "error.notFound");
              }
              walkCurrent = lockedParent;
              if (hop + 1 >= MAX_PARENT_HOPS) {
                return fail(404, "NOT_FOUND", "error.notFound");
              }
            }
            if (!resolvedProjectId || resolvedProjectId !== projectId) {
              throw new StartLockOrderRetryError();
            }
            if (
              useRebalanceTx &&
              (existing.parentTaskId !== expectedParentId ||
                (existing.projectId ?? projectId) !== expectedStoredProjectId)
            ) {
              throw new StartLockOrderRetryError();
            }

            const effectiveProject = await repos.projects.findById(resolvedProjectId);
            if (
              !effectiveProject ||
              effectiveProject.workspaceId !== existing.workspaceId
            ) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            const role = await resolveActorProjectRole(
              repos,
              actor.userId,
              effectiveProject,
            );
            const reorderReadAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              effectiveProject,
              {
                resourceType: "task",
                resourceId: existing.id,
                resourceVersion: existing.version,
                action: "read",
                legacyAllowed: canReadProject(role),
              },
            );
            if (!reorderReadAuthz.allowed) {
              await appendOutbox(repos, {
                workspaceId: effectiveProject.workspaceId,
                projectId: effectiveProject.id,
                eventType: "task.update.denied",
                action: "task.reorder",
                outcome: "denied",
                actor,
                targetType: "task",
                targetId: existing.id,
                reasonCode: reorderReadAuthz.deniedByDualEnforcement
                  ? "ACCESSKIT_DUAL_DENY"
                  : "FORBIDDEN",
                payload: {
                  taskId: existing.id,
                  projectId: effectiveProject.id,
                  ...(reorderReadAuthz.deniedByDualEnforcement
                    ? {
                        accessKitReasonCode: reorderReadAuthz.reasonCode,
                        policyRevision: reorderReadAuthz.policyRevision,
                      }
                    : {}),
                },
              });
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            const reorderWriteAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              effectiveProject,
              {
                resourceType: "task",
                resourceId: existing.id,
                resourceVersion: existing.version,
                action: "write",
                legacyAllowed: canWriteProjectTasks(role),
              },
            );
            if (!reorderWriteAuthz.allowed) {
              await appendOutbox(repos, {
                workspaceId: effectiveProject.workspaceId,
                projectId: effectiveProject.id,
                eventType: "task.update.denied",
                action: "task.reorder",
                outcome: "denied",
                actor,
                targetType: "task",
                targetId: existing.id,
                reasonCode: reorderWriteAuthz.deniedByDualEnforcement
                  ? "ACCESSKIT_DUAL_DENY"
                  : "FORBIDDEN",
                payload: {
                  taskId: existing.id,
                  projectId: effectiveProject.id,
                  ...(reorderWriteAuthz.deniedByDualEnforcement
                    ? {
                        accessKitReasonCode: reorderWriteAuthz.reasonCode,
                        policyRevision: reorderWriteAuthz.policyRevision,
                      }
                    : {}),
                },
              });
              return fail(403, "FORBIDDEN", "error.forbidden");
            }

            if (input.expectedVersion !== existing.version || input.expectedUpdatedAt !== existing.updatedAt) {
              return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
                currentVersion: existing.version,
              });
            }
            if (beforeTaskId === existing.id || afterTaskId === existing.id) {
              return fail(400, "VALIDATION_ERROR", "error.validation");
            }

            // Sort-only moves preserve the content version. Even two moves within one
            // clock tick must issue different placement preconditions under the row lock.
            const nowIso = new Date(Math.max(
              deps.clock.now().getTime(), Date.parse(existing.updatedAt) + 1,
            )).toISOString();
            const isSameSiblingScope = (candidate: TaskRecord): boolean => {
              if (candidate.workspaceId !== existing.workspaceId) {
                return false;
              }
              if (existing.parentTaskId !== null) {
                return candidate.parentTaskId === existing.parentTaskId;
              }
              return (
                candidate.parentTaskId === null &&
                candidate.projectId === existing.projectId
              );
            };
            const isReadableNeighbor = async (
              candidate: TaskRecord | null,
            ): Promise<boolean> => {
              if (!candidate || !isSameSiblingScope(candidate)) {
                return false;
              }
              if (
                candidate.projectId !== null &&
                candidate.projectId !== effectiveProject.id
              ) {
                const neighborProject = await repos.projects.findById(
                  candidate.projectId,
                );
                if (
                  !neighborProject ||
                  neighborProject.workspaceId !== effectiveProject.workspaceId
                ) {
                  return false;
                }
                const neighborRole = await resolveActorProjectRole(
                  repos,
                  actor.userId,
                  neighborProject,
                );
                const neighborReadAuthz = await evaluateProjectAuthz(
                  repos,
                  actor,
                  neighborProject,
                  {
                    resourceType: "task",
                    resourceId: candidate.id,
                    resourceVersion: candidate.version,
                    action: "read",
                    legacyAllowed: canReadProject(neighborRole),
                  },
                );
                if (!neighborReadAuthz.allowed) {
                  await appendOutbox(repos, {
                    workspaceId: effectiveProject.workspaceId, projectId: effectiveProject.id,
                    eventType: "task.update.denied", action: "task.reorder", outcome: "denied",
                    actor, targetType: "task", targetId: existing.id,
                    reasonCode: neighborReadAuthz.deniedByDualEnforcement ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN",
                    payload: {
                      taskId: existing.id, projectId: effectiveProject.id,
                      changedFields: [candidate.id === beforeTaskId ? "beforeTaskId" : "afterTaskId"],
                      ...(neighborReadAuthz.deniedByDualEnforcement
                        ? { accessKitReasonCode: neighborReadAuthz.reasonCode, policyRevision: neighborReadAuthz.policyRevision }
                        : {}),
                    },
                  });
                  return false;
                }
              }
              return true;
            };

            const beforeTask =
              beforeTaskId !== null ? (byId.get(beforeTaskId) ?? null) : null;
            const afterTask =
              afterTaskId !== null ? (byId.get(afterTaskId) ?? null) : null;
            if (
              (beforeTaskId !== null && !(await isReadableNeighbor(beforeTask))) ||
              (afterTaskId !== null && !(await isReadableNeighbor(afterTask)))
            ) {
              return fail(400, "VALIDATION_ERROR", "error.validation");
            }

            const changed = (row: TaskRecord | null, expected: ReorderTaskRequest["expectedBefore"]) =>
              row && (row.version !== expected?.version || row.updatedAt !== expected.updatedAt ||
                row.sortOrder !== expected.sortOrder);
            if (changed(beforeTask, input.expectedBefore) || changed(afterTask, input.expectedAfter)) {
              return fail(409, "VERSION_CONFLICT", "error.versionConflict");
            }

            if (input.sectionId !== undefined && input.sectionId !== null) {
              const targetSection = await repos.sections.findById(input.sectionId);
              if (
                !targetSection ||
                targetSection.projectId !== effectiveProject.id
              ) {
                return fail(400, "VALIDATION_ERROR", "error.validation");
              }
            }

            const sectionUpdate =
              input.sectionId !== undefined
                ? {
                    sectionId: input.sectionId,
                    bumpVersion: input.sectionId !== existing.sectionId,
                  }
                : undefined;

            let updatedTask: TaskRecord | null = null;

            if (!useRebalanceTx) {
              let nextSortOrder: string;
              if (beforeTask === null && afterTask === null) {
                // Moving into an empty section without sibling anchors preserves existing sortOrder.
                nextSortOrder = existing.sortOrder;
              } else {
                const siblingScope =
                  existing.parentTaskId !== null
                    ? { parentTaskId: existing.parentTaskId }
                    : {
                        projectId: existing.projectId!,
                        parentTaskId: null as null,
                      };
                if (beforeTask && afterTask) {
                  const cmp = compareSortOrder(
                    beforeTask.sortOrder,
                    afterTask.sortOrder,
                  );
                  if (cmp > 0 || (cmp === 0 && beforeTask.id >= afterTask.id)) {
                    return fail(400, "VALIDATION_ERROR", "error.validation");
                  }
                  if (cmp === 0) {
                    throw new RebalanceRequiredRetryError(
                      effectiveProject.id,
                      existing.parentTaskId,
                    );
                  }
                }

                let lowerKey: string | null = beforeTask?.sortOrder ?? null;
                let upperKey: string | null = afterTask?.sortOrder ?? null;
                if (beforeTask && !afterTask) {
                  upperKey = await repos.tasks.findAdjacentSortOrder(
                    siblingScope,
                    beforeTask,
                    existing.id,
                    "next",
                  );
                } else if (!beforeTask && afterTask) {
                  lowerKey = await repos.tasks.findAdjacentSortOrder(
                    siblingScope,
                    afterTask,
                    existing.id,
                    "prev",
                  );
                } else if (beforeTask && afterTask) {
                  const immediateNext = await repos.tasks.findAdjacentSortOrder(
                    siblingScope,
                    beforeTask,
                    existing.id,
                    "next",
                  );
                  if (
                    immediateNext !== null &&
                    compareSortOrder(immediateNext, afterTask.sortOrder) <= 0
                  ) {
                    upperKey = immediateNext;
                  }
                }

                if (
                  lowerKey !== null &&
                  upperKey !== null &&
                  compareSortOrder(lowerKey, upperKey) >= 0
                ) {
                  throw new RebalanceRequiredRetryError(
                    effectiveProject.id,
                    existing.parentTaskId,
                  );
                }

                const candidateSortOrder = generateSortOrderBetween(
                  lowerKey,
                  upperKey,
                );
                if (
                  candidateSortOrder === null ||
                  needsRebalance(candidateSortOrder)
                ) {
                  throw new RebalanceRequiredRetryError(
                    effectiveProject.id,
                    existing.parentTaskId,
                  );
                }
                nextSortOrder = candidateSortOrder;
              }

              updatedTask = await repos.tasks.updateSortOrder(
                existing.id,
                nextSortOrder,
                nowIso,
                sectionUpdate,
              );
            } else {
              const others = lockedRows
                .filter((t) => t.id !== existing.id && isSameSiblingScope(t))
                .sort((a, b) => {
                  const ord = compareSortOrder(a.sortOrder, b.sortOrder);
                  if (ord !== 0) return ord;
                  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
                });

              const beforeIdx = beforeTask
                ? others.findIndex((t) => t.id === beforeTask.id)
                : -1;
              const afterIdx = afterTask
                ? others.findIndex((t) => t.id === afterTask.id)
                : -1;
              if (beforeTask && afterTask && beforeIdx >= afterIdx) {
                return fail(400, "VALIDATION_ERROR", "error.validation");
              }

              let insertAt: number;
              if (beforeTask && afterTask) {
                insertAt = beforeIdx + 1;
              } else if (beforeTask) {
                insertAt = beforeIdx + 1;
              } else if (afterTask) {
                insertAt = afterIdx;
              } else {
                insertAt = 0;
              }

              const reordered = [
                ...others.slice(0, insertAt),
                existing,
                ...others.slice(insertAt),
              ];
              const freshKeys = generateInitialSortOrders(reordered.length);
              const targetIdx = reordered.findIndex((t) => t.id === existing.id);
              const targetKey = freshKeys[targetIdx]!;
              const bulkEntries = reordered
                .map((t, idx) => ({ id: t.id, sortOrder: freshKeys[idx]! }))
                .filter(
                  (entry) =>
                    entry.id !== existing.id || sectionUpdate === undefined,
                );
              if (bulkEntries.length > 0) {
                await repos.tasks.bulkUpdateSortOrders(bulkEntries, nowIso);
              }
              updatedTask =
                sectionUpdate !== undefined
                  ? await repos.tasks.updateSortOrder(
                      existing.id,
                      targetKey,
                      nowIso,
                      sectionUpdate,
                    )
                  : {
                      ...existing,
                      sortOrder: targetKey,
                      updatedAt: nowIso,
                    };
            }

            if (!updatedTask) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            const propagatedSectionDescendants = sectionUpdate?.bumpVersion
              ? await propagateSectionToLockedSameProjectDescendantsInTx(
                  repos,
                  [updatedTask.id],
                  effectiveProject.id,
                  updatedTask.sectionId,
                  nowIso,
                  byId,
                )
              : [];

            await appendOutbox(repos, {
              workspaceId: effectiveProject.workspaceId,
              projectId: effectiveProject.id,
              eventType: "task.updated",
              action: "task.reorder",
              outcome: "succeeded",
              actor,
              targetType: "task",
              targetId: updatedTask.id,
              reasonCode: null,
              payload: {
                taskId: updatedTask.id,
                taskVersion: updatedTask.version,
                projectId: effectiveProject.id,
                ...(useRebalanceTx ? { rebalanced: true } : {}),
                changes: {
                  sortOrder: updatedTask.sortOrder,
                  ...(input.sectionId !== undefined
                    ? { sectionId: updatedTask.sectionId }
                    : {}),
                },
              },
            });
            await appendPropagatedSectionOutboxInTx(repos, {
              workspaceId: effectiveProject.workspaceId,
              projectId: effectiveProject.id,
              actor,
              propagated: propagatedSectionDescendants,
              sectionId: updatedTask.sectionId,
            });

            const [
              issueKey,
              activeNamespace,
              assigneeNames,
              approvalStatuses,
              customFieldsByTaskId,
            ] = await Promise.all([
              repos.issueKeys.findByTaskId(updatedTask.id),
              repos.issueKeys.findNamespaceByProjectId(effectiveProject.id),
              resolveAssigneeDisplayNames(repos, [updatedTask]),
              repos.taskApprovals.latestStatusByTaskIds(
                updatedTask.workspaceId,
                [updatedTask.id],
              ),
              hydrateTasksCustomFieldsInTx(repos, [
                { id: updatedTask.id, effectiveProjectId: effectiveProject.id },
              ]),
            ]);

            return {
              ok: true,
              data: {
                contractVersion: CONTRACT_VERSION,
                task: toTaskDto(
                  updatedTask,
                  effectiveProject.id,
                  issueKey,
                  activeNamespace !== null,
                  updatedTask.assigneeId
                    ? (assigneeNames.get(updatedTask.assigneeId) ?? null)
                    : undefined,
                  approvalStatuses.get(updatedTask.id),
                  customFieldsByTaskId.get(updatedTask.id),
                ),
              },
            };
          });
        } catch (error) {
          if (error instanceof RebalanceRequiredRetryError) {
            useRebalanceTx = true;
            continue;
          }
          if (error instanceof StartLockOrderRetryError) {
            continue;
          }
          throw error;
        }
      }

      throw new Error("Task reorder retry budget exceeded");
    },

    async deleteTask(
      actor: AuditActorContext,
      taskRef: string,
      options?: { workspaceId?: WorkspaceId; expectedVersion?: number },
    ): Promise<WorkUseCaseResult<DeleteTaskResponse>> {
      if (actor.channel === "automation") return fail(403, "FORBIDDEN", "error.forbidden");
      const blocked =
        await checkAuditBackpressure<DeleteTaskResponse>("task.delete");
      if (blocked) return blocked;
      for (let attempt = 0; attempt < MAX_START_LOCK_RETRIES + 2; attempt += 1) {
        try {
          return await trackedUow.run(async (repos) => {
            const discovered = await resolveTaskRefInTx<DeleteTaskResponse>(
              repos,
              actor,
              taskRef,
              { ...options, lockForWrite: false },
            );
            if (!discovered.found) {
              if (discovered.deniedTarget) {
                await appendOutbox(repos, {
                  workspaceId:
                    discovered.deniedTarget.effectiveProject.workspaceId,
                  projectId: discovered.deniedTarget.effectiveProject.id,
                  eventType: "task.delete.denied",
                  action: "task.delete",
                  outcome: "denied",
                  actor,
                  targetType: "task",
                  targetId: discovered.deniedTarget.task.id,
                  reasonCode: "FORBIDDEN",
                  payload: {
                    taskId: discovered.deniedTarget.task.id,
                    projectId: discovered.deniedTarget.effectiveProject.id,
                  },
                });
              }
              return discovered.failure;
            }
            if (!canReadProject(discovered.ctx.role)) {
              await appendOutbox(repos, {
                workspaceId: discovered.ctx.effectiveProject.workspaceId,
                projectId: discovered.ctx.effectiveProject.id,
                eventType: "task.delete.denied",
                action: "task.delete",
                outcome: "denied",
                actor,
                targetType: "task",
                targetId: discovered.ctx.task.id,
                reasonCode: "FORBIDDEN",
                payload: {
                  taskId: discovered.ctx.task.id,
                  projectId: discovered.ctx.effectiveProject.id,
                },
              });
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            // Acquire project-level lock before task row locks to match
            // enableDevProject(), deleteProjectStatus(), startTask(), and updateTask().
            await repos.projects.lockForTaskWrite(
              discovered.ctx.effectiveProject.id,
            );
            const locked = await loadTaskContextInTx(
              repos,
              actor,
              discovered.ctx.task.id,
              options?.workspaceId,
              { lockForWrite: true },
            );
            if (!locked) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            if (
              locked.effectiveProject.id !== discovered.ctx.effectiveProject.id
            ) {
              throw new StartLockOrderRetryError();
            }

            const { task: existing, effectiveProject, role } = locked;
            const delReadAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              effectiveProject,
              {
                resourceType: "task",
                resourceId: existing.id,
                resourceVersion: existing.version,
                action: "read",
                legacyAllowed: canReadProject(role),
              },
            );
            if (!delReadAuthz.allowed) {
              await appendOutbox(repos, {
                workspaceId: effectiveProject.workspaceId,
                projectId: effectiveProject.id,
                eventType: "task.delete.denied",
                action: "task.delete",
                outcome: "denied",
                actor,
                targetType: "task",
                targetId: existing.id,
                reasonCode: delReadAuthz.deniedByDualEnforcement
                  ? "ACCESSKIT_DUAL_DENY"
                  : "FORBIDDEN",
                payload: { taskId: existing.id, projectId: effectiveProject.id },
              });
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            const delWriteAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              effectiveProject,
              {
                resourceType: "task",
                resourceId: existing.id,
                resourceVersion: existing.version,
                action: "delete",
                legacyAllowed: canWriteProjectTasks(role),
              },
            );
            if (!delWriteAuthz.allowed) {
              await appendOutbox(repos, {
                workspaceId: effectiveProject.workspaceId,
                projectId: effectiveProject.id,
                eventType: "task.delete.denied",
                action: "task.delete",
                outcome: "denied",
                actor,
                targetType: "task",
                targetId: existing.id,
                reasonCode: delWriteAuthz.deniedByDualEnforcement
                  ? "ACCESSKIT_DUAL_DENY"
                  : "FORBIDDEN",
                payload: {
                  taskId: existing.id,
                  projectId: effectiveProject.id,
                  ...(delWriteAuthz.deniedByDualEnforcement
                    ? {
                        accessKitReasonCode: delWriteAuthz.reasonCode,
                        policyRevision: delWriteAuthz.policyRevision,
                      }
                    : {}),
                },
              });
              return fail(403, "FORBIDDEN", "error.forbidden");
            }

            const lockedSubtree = new Map<TaskPublicId, TaskRecord>([
              [existing.id, existing],
            ]);
            const MAX_SUBTREE_LOCK_ROUNDS = 16;
            let verifiedDescendantIds: TaskPublicId[] | null = null;

            for (let round = 0; round < MAX_SUBTREE_LOCK_ROUNDS; round += 1) {
              const discovered = await collectAllDescendantsInTx(repos, [
                existing.id,
              ]);
              const missingIds = discovered
                .map((d) => d.id)
                .filter((id) => !lockedSubtree.has(id));
              if (missingIds.length > 0) {
                const newlyLocked = await repos.tasks.lockByIdsForUpdate(
                  missingIds,
                );
                for (const row of newlyLocked) {
                  lockedSubtree.set(row.id, row);
                }
                continue;
              }

              // Re-verify reachability strictly through the locked rows' current
              // parentTaskId links so any descendant moved out before acquiring its
              // lock (along with its own subtree) is never soft-deleted.
              const childrenByParent = new Map<TaskPublicId, TaskPublicId[]>();
              for (const row of lockedSubtree.values()) {
                if (
                  row.id !== existing.id &&
                  row.parentTaskId !== null &&
                  row.workspaceId === existing.workspaceId
                ) {
                  let list = childrenByParent.get(row.parentTaskId);
                  if (!list) {
                    list = [];
                    childrenByParent.set(row.parentTaskId, list);
                  }
                  list.push(row.id);
                }
              }
              const reachable = new Set<TaskPublicId>([existing.id]);
              const bfsQueue: TaskPublicId[] = [existing.id];
              while (bfsQueue.length > 0) {
                const curId = bfsQueue.shift()!;
                const children = childrenByParent.get(curId);
                if (!children) {
                  continue;
                }
                for (const childId of children) {
                  if (!reachable.has(childId)) {
                    reachable.add(childId);
                    bfsQueue.push(childId);
                  }
                }
              }
              verifiedDescendantIds = Array.from(reachable).filter(
                (id) => id !== existing.id,
              );
              break;
            }

            if (verifiedDescendantIds === null) {
              throw new StartLockOrderRetryError();
            }

            const accessKitActive = Boolean(
              deps.authzEvaluator && deps.authzEvaluator.getMode() !== "off",
            );
            const descProjectCache = new Map<
              ProjectId,
              { project: ProjectRecord; role: ProjectRole | null }
            >([[effectiveProject.id, { project: effectiveProject, role }]]);

            const failCascadeDeleteDenied = async (deniedAuthz?: {
              deniedByDualEnforcement: boolean;
              reasonCode?: string;
              policyRevision?: number;
            }) => {
              await appendOutbox(repos, {
                workspaceId: effectiveProject.workspaceId,
                projectId: effectiveProject.id,
                eventType: "task.delete.denied",
                action: "task.delete",
                outcome: "denied",
                actor,
                targetType: "task",
                targetId: existing.id,
                reasonCode: deniedAuthz?.deniedByDualEnforcement
                  ? "ACCESSKIT_DUAL_DENY"
                  : "FORBIDDEN",
                payload: {
                  taskId: existing.id,
                  projectId: effectiveProject.id,
                  ...(deniedAuthz?.deniedByDualEnforcement
                    ? {
                        accessKitReasonCode: deniedAuthz.reasonCode,
                        policyRevision: deniedAuthz.policyRevision,
                      }
                    : {}),
                },
              });
              return fail<DeleteTaskResponse>(
                403,
                "FORBIDDEN",
                "error.forbidden",
              );
            };

            for (const descId of verifiedDescendantIds) {
              const desc = lockedSubtree.get(descId);
              if (!desc) {
                continue;
              }
              if (
                desc.projectId !== null &&
                desc.projectId !== effectiveProject.id
              ) {
                let cached = descProjectCache.get(desc.projectId);
                if (!cached) {
                  const resolved = await resolveTaskEffectiveProject(repos, desc);
                  if (
                    !resolved ||
                    resolved.project.workspaceId !== existing.workspaceId
                  ) {
                    return failCascadeDeleteDenied();
                  }
                  const descRole = await resolveActorProjectRole(
                    repos,
                    actor.userId,
                    resolved.project,
                  );
                  cached = { project: resolved.project, role: descRole };
                  descProjectCache.set(desc.projectId, cached);
                }
                const descReadAuthz = await evaluateProjectAuthz(
                  repos,
                  actor,
                  cached.project,
                  {
                    resourceType: "task",
                    resourceId: desc.id,
                    resourceVersion: desc.version,
                    action: "read",
                    legacyAllowed: canReadProject(cached.role),
                  },
                );
                if (!descReadAuthz.allowed) {
                  return failCascadeDeleteDenied(descReadAuthz);
                }
                const descDelAuthz = await evaluateProjectAuthz(
                  repos,
                  actor,
                  cached.project,
                  {
                    resourceType: "task",
                    resourceId: desc.id,
                    resourceVersion: desc.version,
                    action: "delete",
                    legacyAllowed: canWriteProjectTasks(cached.role),
                  },
                );
                if (!descDelAuthz.allowed) {
                  return failCascadeDeleteDenied(descDelAuthz);
                }
              } else if (accessKitActive) {
                const descDelAuthz = await evaluateProjectAuthz(
                  repos,
                  actor,
                  effectiveProject,
                  {
                    resourceType: "task",
                    resourceId: desc.id,
                    resourceVersion: desc.version,
                    action: "delete",
                    legacyAllowed: canWriteProjectTasks(role),
                  },
                );
                if (!descDelAuthz.allowed) {
                  return failCascadeDeleteDenied(descDelAuthz);
                }
              }
            }

            // Authorize the entire cascade before exposing a version conflict.
            const expectedVersion = options?.expectedVersion;
            if (expectedVersion === undefined || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
              return fail(400, "VALIDATION_ERROR", "error.validation");
            }
            if (existing.version !== expectedVersion) {
              return fail(409, "VERSION_CONFLICT", "error.versionConflict", { currentVersion: existing.version });
            }
            const existingKey = await repos.issueKeys.findByTaskId(existing.id);
            const allTargetIds = [existing.id, ...verifiedDescendantIds];

            const deletedAt = deps.clock.now().toISOString();
            const deletedBatchId = deps.idGenerator.next("del");
            const deletedCount = await repos.tasks.softDeleteSubtree(
              allTargetIds,
              deletedAt,
              deletedBatchId,
            );
            if (deletedCount === 0) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            await appendOutbox(repos, {
              workspaceId: effectiveProject.workspaceId,
              projectId: effectiveProject.id,
              eventType: "task.deleted",
              action: "task.delete",
              outcome: "succeeded",
              actor,
              targetType: "task",
              targetId: existing.id,
              reasonCode: null,
              payload: {
                taskId: existing.id,
                taskVersion: existing.version + 1,
                projectId: effectiveProject.id,
                deletedBatchId,
                deletedDescendantIds: verifiedDescendantIds,
                issueKey: existingKey
                  ? formatIssueKey(
                      existingKey.currentPrefix,
                      existingKey.issueNumber,
                    )
                  : null,
              },
            });

            return {
              ok: true,
              data: {
                contractVersion: CONTRACT_VERSION,
                deletedTaskId: existing.id,
                deletedBatchId,
              },
            };
          });
        } catch (error) {
          if (error instanceof StartLockOrderRetryError) {
            continue;
          }
          throw error;
        }
      }

      throw new Error("Task delete lock-order retry budget exceeded");
    },
  };
}
