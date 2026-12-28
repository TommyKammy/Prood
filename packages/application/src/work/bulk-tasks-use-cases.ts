import {
  CONTRACT_VERSION,
  type BulkTaskAction,
  type BulkTaskEditRequest,
  type BulkTaskEditResponse,
  type TaskDto,
} from "@prood/contracts";
import {
  canReadProject,
  canWriteProjectTasks,
  canonicalizeIdempotencyPayload,
  isBulkTaskAction,
  isValidEntityId,
  isValidTaskDateRange,
  isValidIsoDate,
  shiftScheduleDates,
  MAX_BULK_TASK_IDS,
  normalizeIdempotencyKey,
  type AuditActorContext,
  type ProjectId,
  type SectionId,
  type StatusId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { routeTaskEvent } from "../automation.js";
import type { TaskRecord, TransactionRepositories } from "../persistence.js";
import {
  hydrateTasksCustomFieldsInTx,
  resolveActorProjectRole,
  resolveAssigneeDisplayNames,
  resolveTaskEffectiveProject,
  toTaskDto,
} from "../work-helpers.js";
import {
  autoFollowInTx,
  notifyTaskFollowersInTx,
  notifyTaskRecipientsInTx,
} from "./task-followers-use-cases.js";
import type { TriggerTaskRecurrenceOnCompleteFn } from "./recurrence-use-cases.js";
import {
  fail,
  IdempotencyRaceRollbackError,
  isPlainObject,
  MAX_IDEMPOTENCY_RACE_RETRIES,
  RebalanceRequiredRetryError,
  RollbackWorkResultError,
  StartLockOrderRetryError,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";

const TASK_BULK_EDIT_OPERATION = "task.bulk_edit" as const;
const MAX_SUBTREE_LOCK_ROUNDS = 16;

const BASE_ALLOWED_KEYS = new Set<string>([
  "action",
  "taskIds",
  "idempotencyKey",
]);

function allowedKeysForAction(action: BulkTaskAction): Set<string> {
  const keys = new Set(BASE_ALLOWED_KEYS);
  if (action === "setSection") keys.add("sectionId");
  else if (action === "setStatus") keys.add("statusId");
  else if (action === "setAssignee") keys.add("assigneeId");
  else if (action === "shiftSchedule") keys.add("scheduleShift");
  if (action !== "shiftSchedule") keys.add("expectedVersions");
  return keys;
}

function validVersions(ids: TaskPublicId[], versions: Record<string, number> | undefined): boolean {
  return isPlainObject(versions) && Object.keys(versions).length === ids.length &&
    ids.every(id => Object.hasOwn(versions, id) && Number.isSafeInteger(versions[id]) && versions[id]! > 0);
}

function validateAndNormalizeBulkInput(
  input: BulkTaskEditRequest & Record<string, unknown>,
):
  | {
      ok: true;
      action: BulkTaskAction;
      taskIds: TaskPublicId[];
      sectionId?: SectionId | null;
      statusId?: StatusId | null;
      assigneeId?: UserId | null;
      idempotencyKey: string | null;
      fingerprint: string;
      scheduleShift?: NonNullable<BulkTaskEditRequest["scheduleShift"]>;
      projectIdPlaceholderNeeded?: never;
    }
  | { ok: false } {
  if (!isPlainObject(input) || !isBulkTaskAction(input.action)) {
    return { ok: false };
  }
  const action = input.action;
  const allowedKeys = allowedKeysForAction(action);
  for (const key of Object.keys(input)) {
    if (!allowedKeys.has(key)) {
      return { ok: false };
    }
  }

  if (
    !Array.isArray(input.taskIds) ||
    input.taskIds.length === 0 ||
    input.taskIds.length > MAX_BULK_TASK_IDS
  ) {
    return { ok: false };
  }

  const seen = new Set<string>();
  const taskIds: TaskPublicId[] = [];
  for (const entry of input.taskIds) {
    if (typeof entry !== "string" || !isValidEntityId("tsk", entry)) {
      return { ok: false };
    }
    if (seen.has(entry)) {
      return { ok: false };
    }
    seen.add(entry);
    taskIds.push(entry);
  }

  let sectionId: SectionId | null | undefined;
  if (action === "setSection") {
    if (!("sectionId" in input) || input.sectionId === undefined) {
      return { ok: false };
    }
    if (
      input.sectionId !== null &&
      (typeof input.sectionId !== "string" ||
        !isValidEntityId("sec", input.sectionId))
    ) {
      return { ok: false };
    }
    sectionId = input.sectionId;
  }

  let statusId: StatusId | null | undefined;
  if (action === "setStatus") {
    if (!("statusId" in input) || input.statusId === undefined) {
      return { ok: false };
    }
    if (
      input.statusId !== null &&
      (typeof input.statusId !== "string" ||
        !isValidEntityId("sts", input.statusId))
    ) {
      return { ok: false };
    }
    statusId = input.statusId;
  }

  let assigneeId: UserId | null | undefined;
  if (action === "setAssignee") {
    if (!("assigneeId" in input) || input.assigneeId === undefined) {
      return { ok: false };
    }
    if (
      input.assigneeId !== null &&
      (typeof input.assigneeId !== "string" ||
        !isValidEntityId("usr", input.assigneeId))
    ) {
      return { ok: false };
    }
    assigneeId = input.assigneeId;
  }

  if (action !== "shiftSchedule" && !validVersions(taskIds, input.expectedVersions)) {
    return { ok: false };
  }
  if (action === "shiftSchedule") {
    const shift = input.scheduleShift;
    if (!isPlainObject(shift) || (shift.dueOn === undefined
          ? !Number.isSafeInteger(shift.days) || shift.days === 0
          : typeof shift.dueOn !== "string" || !isValidIsoDate(shift.dueOn) || "days" in shift) ||
        Object.keys(shift).some(k => k !== "days" && k !== "dueOn" && k !== "expectedVersions") ||
        !validVersions(taskIds, shift.expectedVersions)) {
      return { ok: false };
    }
  }

  let idempotencyKey: string | null = null;
  if (input.idempotencyKey !== undefined) {
    if (typeof input.idempotencyKey !== "string") {
      return { ok: false };
    }
    idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
    if (!idempotencyKey) {
      return { ok: false };
    }
  }

  return {
    ok: true,
    action,
    taskIds,
    ...(action === "setSection" ? { sectionId } : {}),
    ...(action === "setStatus" ? { statusId } : {}),
    ...(action === "setAssignee" ? { assigneeId } : {}),
    idempotencyKey,
    ...(action === "shiftSchedule" ? { scheduleShift: input.scheduleShift! } : {}),
    fingerprint: "",
  };
}

/**
 * Provides atomic, project-scoped bulk task mutations (`complete`, `reopen`,
 * `setSection`, `setStatus`, `setAssignee`, `delete`) with single-TX
 * re-authorization, idempotency replay, aggregate audit, and per-task SSE emission.
 */
export function createBulkTaskUseCases(
  runtime: WorkRuntime,
  triggerTaskRecurrenceOnCompleteInTx?: TriggerTaskRecurrenceOnCompleteFn,
) {
  const {
    deps,
    trackedUow,
    appendOutbox,
    rebalanceSiblingsInOwnTx,
    collectAllDescendantsInTx,
    collectSameProjectDescendantsInTx,
    propagateSectionToLockedSameProjectDescendantsInTx,
    evaluateProjectAuthz,
    checkAuditBackpressure,
  } = runtime;

  async function buildBulkTaskDtosInTx(
    repos: TransactionRepositories,
    project: { id: ProjectId; workspaceId: WorkspaceId },
    taskIds: readonly TaskPublicId[],
    orderedRecords: readonly TaskRecord[],
  ): Promise<TaskDto[]> {
    const [
      issueKeys,
      activeNamespace,
      assigneeNames,
      approvalStatuses,
      customFieldsByTaskId,
    ] = await Promise.all([
      repos.issueKeys.findByTaskIds(taskIds),
      repos.issueKeys.findNamespaceByProjectId(project.id),
      resolveAssigneeDisplayNames(repos, orderedRecords),
      repos.taskApprovals.latestStatusByTaskIds(project.workspaceId, taskIds),
      hydrateTasksCustomFieldsInTx(
        repos,
        orderedRecords.map((rec) => ({
          id: rec.id,
          effectiveProjectId: project.id,
        })),
      ),
    ]);
    return orderedRecords.map((rec) =>
      toTaskDto(
        rec,
        project.id,
        issueKeys.get(rec.id) ?? null,
        activeNamespace !== null,
        rec.assigneeId ? (assigneeNames.get(rec.assigneeId) ?? null) : undefined,
        approvalStatuses.get(rec.id),
        customFieldsByTaskId.get(rec.id),
      ),
    );
  }

  async function lockAndVerifyTasksInProjectInTx(
    repos: TransactionRepositories,
    sortedTaskIds: readonly TaskPublicId[],
    projectId: ProjectId,
    workspaceId: WorkspaceId,
    options?: {
      includeSameProjectDescendants?: boolean;
      includeSameProjectExplicitParents?: boolean;
    },
  ): Promise<
    | { ok: true; lockedById: Map<TaskPublicId, TaskRecord>; lockedTasks: TaskRecord[] }
    | { ok: false; retry: boolean }
  > {
    const MAX_PARENT_HOPS = 64;
    const preRows = await repos.tasks.findByIds(sortedTaskIds);
    const discovered = new Set<TaskPublicId>(sortedTaskIds);
    if (options?.includeSameProjectExplicitParents) {
      for (const row of preRows) {
        if (row.projectId !== null && row.parentTaskId !== null) {
          discovered.add(row.parentTaskId);
        }
      }
    }
    const ancestorQueue: TaskRecord[] = [...preRows];

    // Discover all inherited-project ancestors before acquiring FOR UPDATE locks.
    for (let hop = 0; hop < MAX_PARENT_HOPS && ancestorQueue.length > 0; hop += 1) {
      const nextParentIds: TaskPublicId[] = [];
      for (const row of ancestorQueue) {
        if (
          row.projectId === null &&
          row.parentTaskId !== null &&
          !discovered.has(row.parentTaskId)
        ) {
          discovered.add(row.parentTaskId);
          nextParentIds.push(row.parentTaskId);
        }
      }
      ancestorQueue.length = 0;
      if (nextParentIds.length === 0) break;
      const parentRows = await repos.tasks.findByIds(nextParentIds);
      ancestorQueue.push(...parentRows);
    }

    if (options?.includeSameProjectDescendants) {
      const descendants = await collectSameProjectDescendantsInTx(
        repos,
        sortedTaskIds,
        projectId,
      );
      for (const desc of descendants) {
        discovered.add(desc.id);
      }
    }

    const lockedAll = await repos.tasks.lockByIdsForUpdate(Array.from(discovered));
    const lockedById = new Map<TaskPublicId, TaskRecord>(
      lockedAll.map((r) => [r.id, r]),
    );

    let stable = true;
    let valid = true;
    for (const id of sortedTaskIds) {
      let cur = lockedById.get(id);
      if (!cur || cur.workspaceId !== workspaceId) {
        valid = false;
        break;
      }
      const seen = new Set<TaskPublicId>();
      for (let hop = 0; hop < MAX_PARENT_HOPS; hop += 1) {
        if (cur.projectId !== null) {
          if (cur.projectId !== projectId) {
            valid = false;
          }
          break;
        }
        if (!cur.parentTaskId || seen.has(cur.id)) {
          valid = false;
          break;
        }
        seen.add(cur.id);
        const parent = lockedById.get(cur.parentTaskId);
        if (!parent) {
          // Either parent disappeared/deleted OR parent changed concurrently before lock acquisition.
          const liveParent = await repos.tasks.findById(cur.parentTaskId);
          if (!liveParent) {
            valid = false;
          } else {
            stable = false;
          }
          break;
        }
        if (parent.workspaceId !== workspaceId) {
          valid = false;
          break;
        }
        cur = parent;
        if (hop + 1 >= MAX_PARENT_HOPS) {
          valid = false;
        }
      }
      if (!valid || !stable) break;
    }

    if (!valid) {
      return { ok: false, retry: false };
    }
    if (!stable) {
      return { ok: false, retry: true };
    }
    return {
      ok: true,
      lockedById,
      lockedTasks: sortedTaskIds.map((id) => lockedById.get(id)!),
    };
  }

  async function lockDescendantSubtreeForBulkDeleteInTx(
    repos: TransactionRepositories,
    sortedTaskIds: readonly TaskPublicId[],
    initialLockedTasks: readonly TaskRecord[],
    projectId: ProjectId,
  ): Promise<{
    lockedSubtree: Map<TaskPublicId, TaskRecord>;
    reachable: Set<TaskPublicId>;
    detachCrossProjectChildren: TaskRecord[];
  } | null> {
    const requestedSet = new Set<TaskPublicId>(sortedTaskIds);
    const lockedSubtree = new Map<TaskPublicId, TaskRecord>(
      initialLockedTasks.map((t) => [t.id, t]),
    );

    for (let round = 0; round < MAX_SUBTREE_LOCK_ROUNDS; round += 1) {
      const discovered = await collectAllDescendantsInTx(repos, sortedTaskIds);
      const missingIds = discovered
        .map((d) => d.id)
        .filter((id) => !lockedSubtree.has(id));
      if (missingIds.length > 0) {
        const newlyLocked = await repos.tasks.lockByIdsForUpdate(missingIds);
        for (const row of newlyLocked) {
          lockedSubtree.set(row.id, row);
        }
        continue;
      }

      const rootWorkspaceIds = new Set<string>(
        initialLockedTasks.map((t) => t.workspaceId),
      );
      const childrenByParent = new Map<TaskPublicId, TaskPublicId[]>();
      for (const row of lockedSubtree.values()) {
        if (
          !requestedSet.has(row.id) &&
          row.parentTaskId !== null &&
          rootWorkspaceIds.has(row.workspaceId) &&
          (row.projectId === null || row.projectId === projectId)
        ) {
          let list = childrenByParent.get(row.parentTaskId);
          if (!list) {
            list = [];
            childrenByParent.set(row.parentTaskId, list);
          }
          list.push(row.id);
        }
      }

      const reachable = new Set<TaskPublicId>(sortedTaskIds);
      const bfsQueue: TaskPublicId[] = [...sortedTaskIds];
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

      const detachCrossProjectChildren: TaskRecord[] = [];
      for (const row of lockedSubtree.values()) {
        if (
          !reachable.has(row.id) &&
          row.parentTaskId !== null &&
          reachable.has(row.parentTaskId) &&
          rootWorkspaceIds.has(row.workspaceId) &&
          row.projectId !== null &&
          row.projectId !== projectId
        ) {
          detachCrossProjectChildren.push(row);
        }
      }

      return { lockedSubtree, reachable, detachCrossProjectChildren };
    }

    return null;
  }

  return {
    async bulkEditTasks(
      actor: AuditActorContext,
      projectId: ProjectId,
      input: BulkTaskEditRequest & Record<string, unknown>,
    ): Promise<WorkUseCaseResult<BulkTaskEditResponse>> {
      // High-risk bulk edit/delete is restricted from MCP and automation channels (SEC-04).
      if (actor.channel === "automation" || actor.channel === "mcp") {
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      if (actor.userId === null) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("prj", projectId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }

      const validated = validateAndNormalizeBulkInput(input);
      if (!validated.ok) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      const { action, taskIds, sectionId, statusId, assigneeId, scheduleShift, idempotencyKey } =
        validated;
      const expectedVersions = input.expectedVersions;
      const auditAction =
        action === "delete" ? "task.bulk_delete" : "task.bulk_update";
      const fingerprint = canonicalizeIdempotencyPayload({
        projectId,
        action,
        taskIds,
        ...(action === "setSection" ? { sectionId } : {}),
        ...(action === "setStatus" ? { statusId } : {}),
        ...(action === "setAssignee" ? { assigneeId } : {}),
        ...(scheduleShift ? { scheduleShift } : {}),
        ...(expectedVersions ? { expectedVersions } : {}),
      });

      const sortedTaskIds = [...taskIds].sort((a, b) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      const blocked =
        await checkAuditBackpressure<BulkTaskEditResponse>("task.bulk_edit");
      if (blocked) return blocked;
      let didRebalance = false;

      for (
        let attempt = 0;
        attempt < MAX_IDEMPOTENCY_RACE_RETRIES + 2;
        attempt += 1
      ) {
        try {
          return await trackedUow.run(async (repos) => {
            const preProject = await repos.projects.findById(projectId);
            if (!preProject) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            const preRole = await resolveActorProjectRole(
              repos,
              actor.userId,
              preProject,
            );
            const preAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              preProject,
              {
                resourceType: "task",
                resourceId: preProject.id,
                resourceVersion: preProject.version,
                action: "read",
                legacyAllowed: canReadProject(preRole),
              },
            );
            if (!preAuthz.allowed) {
              await appendOutbox(repos, {
                workspaceId: preProject.workspaceId,
                projectId: preProject.id,
                eventType: "task.bulk_edit.denied",
                action: auditAction,
                outcome: "denied",
                actor,
                targetType: "project",
                targetId: preProject.id,
                reasonCode: preAuthz.deniedByDualEnforcement
                  ? "ACCESSKIT_DUAL_DENY"
                  : "FORBIDDEN",
                payload: {
                  projectId: preProject.id,
                  bulkAction: action,
                  requestedCount: taskIds.length,
                  ...(preAuthz.deniedByDualEnforcement
                    ? {
                        accessKitReasonCode: preAuthz.reasonCode,
                        policyRevision: preAuthz.policyRevision,
                      }
                    : {}),
                },
              });
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            await repos.projects.lockForTaskWrite(projectId);
            const project = await repos.projects.findById(projectId);
            if (!project) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            const role = await resolveActorProjectRole(
              repos,
              actor.userId,
              project,
            );
            const lockedReadAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              project,
              {
                resourceType: "task",
                resourceId: project.id,
                resourceVersion: project.version,
                action: "read",
                legacyAllowed: canReadProject(role),
              },
            );
            if (!lockedReadAuthz.allowed) {
              await appendOutbox(repos, {
                workspaceId: project.workspaceId,
                projectId: project.id,
                eventType: "task.bulk_edit.denied",
                action: auditAction,
                outcome: "denied",
                actor,
                targetType: "project",
                targetId: project.id,
                reasonCode: lockedReadAuthz.deniedByDualEnforcement
                  ? "ACCESSKIT_DUAL_DENY"
                  : "FORBIDDEN",
                payload: {
                  projectId: project.id,
                  bulkAction: action,
                  requestedCount: taskIds.length,
                  ...(lockedReadAuthz.deniedByDualEnforcement
                    ? {
                        accessKitReasonCode: lockedReadAuthz.reasonCode,
                        policyRevision: lockedReadAuthz.policyRevision,
                      }
                    : {}),
                },
              });
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            if (idempotencyKey !== null) {
              const existing = await repos.idempotency.findByKey(
                actor.userId!,
                TASK_BULK_EDIT_OPERATION,
                idempotencyKey,
              );
              if (existing) {
                if (
                  existing.projectId === project.id &&
                  existing.requestFingerprint === fingerprint
                ) {
                  const replayResponse = JSON.parse(
                    existing.responseJson,
                  ) as BulkTaskEditResponse;
                  if (replayResponse.action === "delete") {
                    const resurrected = await repos.tasks.findByIds([
                      ...(replayResponse.deletedTaskIds ?? taskIds),
                      ...(replayResponse.deletedDescendantIds ?? []),
                    ]);
                    for (const row of resurrected) {
                      const effective = await resolveTaskEffectiveProject(
                        repos,
                        row,
                      );
                      const liveRole = effective
                        ? await resolveActorProjectRole(
                            repos,
                            actor.userId,
                            effective.project,
                          )
                        : null;
                      const liveDelReadAuthz = effective
                        ? await evaluateProjectAuthz(
                            repos,
                            actor,
                            effective.project,
                            {
                              resourceType: "task",
                              resourceId: row.id,
                              resourceVersion: row.version,
                              action: "read",
                              legacyAllowed: canReadProject(liveRole),
                            },
                          )
                        : null;
                      if (!effective || !liveDelReadAuthz?.allowed) {
                        await appendOutbox(repos, {
                          workspaceId: project.workspaceId,
                          projectId: project.id,
                          eventType: "task.bulk_edit.denied",
                          action: auditAction,
                          outcome: "denied",
                          actor,
                          targetType: "project",
                          targetId: project.id,
                          reasonCode: liveDelReadAuthz?.deniedByDualEnforcement
                            ? "ACCESSKIT_DUAL_DENY"
                            : "FORBIDDEN",
                          payload: {
                            projectId: project.id,
                            bulkAction: action,
                            requestedCount: taskIds.length,
                            ...(liveDelReadAuthz?.deniedByDualEnforcement
                              ? {
                                  accessKitReasonCode: liveDelReadAuthz.reasonCode,
                                  policyRevision: liveDelReadAuthz.policyRevision,
                                }
                              : {}),
                          },
                        });
                        return fail(404, "NOT_FOUND", "error.notFound");
                      }
                    }
                    return {
                      ok: true,
                      data: {
                        ...replayResponse,
                        idempotentReplay: true,
                      },
                    };
                  }

                  // Live re-authorization & DTO reconstruction (SEC-08 / H-1):
                  // never replay cached TaskDto payloads without checking that
                  // every task is still active and belongs to `project.id`.
                  const liveRows = await repos.tasks.findByIds(taskIds);
                  const liveById = new Map<TaskPublicId, TaskRecord>(
                    liveRows.map((row) => [row.id, row]),
                  );
                  const orderedLive: TaskRecord[] = [];
                  for (const id of taskIds) {
                    const rec = liveById.get(id);
                    const effective = rec
                      ? await resolveTaskEffectiveProject(repos, rec)
                      : null;
                    if (!rec || !effective || effective.project.id !== project.id) {
                      await appendOutbox(repos, {
                        workspaceId: project.workspaceId,
                        projectId: project.id,
                        eventType: "task.bulk_edit.denied",
                        action: auditAction,
                        outcome: "denied",
                        actor,
                        targetType: "project",
                        targetId: project.id,
                        reasonCode: "NOT_FOUND",
                        payload: {
                          projectId: project.id,
                          bulkAction: action,
                          requestedCount: taskIds.length,
                        },
                      });
                      return fail(404, "NOT_FOUND", "error.notFound");
                    }
                    if (scheduleShift) {
                      const access = await evaluateProjectAuthz(repos, actor, project, {
                        resourceType: "task", resourceId: rec.id, resourceVersion: rec.version,
                        action: "read", legacyAllowed: canReadProject(role),
                      });
                      if (!access.allowed) return fail(404, "NOT_FOUND", "error.notFound");
                    }
                    orderedLive.push(rec);
                  }
                  const liveDtos = await buildBulkTaskDtosInTx(
                    repos,
                    project,
                    taskIds,
                    orderedLive,
                  );
                  return {
                    ok: true,
                    data: {
                      ...replayResponse,
                      affectedCount: liveDtos.length,
                      tasks: liveDtos,
                      idempotentReplay: true,
                    },
                  };
                }
                const conflictWriteAuthz = await evaluateProjectAuthz(
                  repos,
                  actor,
                  project,
                  {
                    resourceType: "task",
                    resourceId: project.id,
                    resourceVersion: project.version,
                    action: action === "delete" ? "delete" : "bulk_write",
                    legacyAllowed: canWriteProjectTasks(role),
                  },
                );
                if (!conflictWriteAuthz.allowed) {
                  await appendOutbox(repos, {
                    workspaceId: project.workspaceId,
                    projectId: project.id,
                    eventType: "task.bulk_edit.denied",
                    action: auditAction,
                    outcome: "denied",
                    actor,
                    targetType: "project",
                    targetId: project.id,
                    reasonCode: conflictWriteAuthz.deniedByDualEnforcement
                      ? "ACCESSKIT_DUAL_DENY"
                      : "FORBIDDEN",
                    payload: {
                      projectId: project.id,
                      bulkAction: action,
                      requestedCount: taskIds.length,
                      ...(conflictWriteAuthz.deniedByDualEnforcement
                        ? {
                            accessKitReasonCode: conflictWriteAuthz.reasonCode,
                            policyRevision: conflictWriteAuthz.policyRevision,
                          }
                        : {}),
                    },
                  });
                  return fail(403, "FORBIDDEN", "error.forbidden");
                }
                if (action === "delete") {
                  const conflictBulkAuthz = await evaluateProjectAuthz(
                    repos,
                    actor,
                    project,
                    {
                      resourceType: "task",
                      resourceId: project.id,
                      resourceVersion: project.version,
                      action: "bulk_write",
                      legacyAllowed: canWriteProjectTasks(role),
                    },
                  );
                  if (!conflictBulkAuthz.allowed) {
                    await appendOutbox(repos, {
                      workspaceId: project.workspaceId,
                      projectId: project.id,
                      eventType: "task.bulk_edit.denied",
                      action: auditAction,
                      outcome: "denied",
                      actor,
                      targetType: "project",
                      targetId: project.id,
                      reasonCode: conflictBulkAuthz.deniedByDualEnforcement
                        ? "ACCESSKIT_DUAL_DENY"
                        : "FORBIDDEN",
                      payload: {
                        projectId: project.id,
                        bulkAction: action,
                        requestedCount: taskIds.length,
                        ...(conflictBulkAuthz.deniedByDualEnforcement
                          ? {
                              accessKitReasonCode: conflictBulkAuthz.reasonCode,
                              policyRevision: conflictBulkAuthz.policyRevision,
                            }
                          : {}),
                      },
                    });
                    return fail(403, "FORBIDDEN", "error.forbidden");
                  }
                }
                return fail(409, "CONFLICT", "error.idempotencyConflict");
              }
            }

            const bulkWriteAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              project,
              {
                resourceType: "task",
                resourceId: project.id,
                resourceVersion: project.version,
                action: "bulk_write",
                legacyAllowed: canWriteProjectTasks(role),
              },
            );
            if (!bulkWriteAuthz.allowed) {
              await appendOutbox(repos, {
                workspaceId: project.workspaceId,
                projectId: project.id,
                eventType: "task.bulk_edit.denied",
                action: auditAction,
                outcome: "denied",
                actor,
                targetType: "project",
                targetId: project.id,
                reasonCode: bulkWriteAuthz.deniedByDualEnforcement
                  ? "ACCESSKIT_DUAL_DENY"
                  : "FORBIDDEN",
                payload: {
                  projectId: project.id,
                  bulkAction: action,
                  requestedCount: taskIds.length,
                  ...(bulkWriteAuthz.deniedByDualEnforcement
                    ? {
                        accessKitReasonCode: bulkWriteAuthz.reasonCode,
                        policyRevision: bulkWriteAuthz.policyRevision,
                      }
                    : {}),
                },
              });
              return fail(403, "FORBIDDEN", "error.forbidden");
            }
            if (action === "delete") {
              const bulkDeleteAuthz = await evaluateProjectAuthz(
                repos,
                actor,
                project,
                {
                  resourceType: "task",
                  resourceId: project.id,
                  resourceVersion: project.version,
                  action: "delete",
                  legacyAllowed: canWriteProjectTasks(role),
                },
              );
              if (!bulkDeleteAuthz.allowed) {
                await appendOutbox(repos, {
                  workspaceId: project.workspaceId,
                  projectId: project.id,
                  eventType: "task.bulk_edit.denied",
                  action: auditAction,
                  outcome: "denied",
                  actor,
                  targetType: "project",
                  targetId: project.id,
                  reasonCode: bulkDeleteAuthz.deniedByDualEnforcement
                    ? "ACCESSKIT_DUAL_DENY"
                    : "FORBIDDEN",
                  payload: {
                    projectId: project.id,
                    bulkAction: action,
                    requestedCount: taskIds.length,
                    ...(bulkDeleteAuthz.deniedByDualEnforcement
                      ? {
                          accessKitReasonCode: bulkDeleteAuthz.reasonCode,
                          policyRevision: bulkDeleteAuthz.policyRevision,
                        }
                      : {}),
                  },
                });
                return fail(403, "FORBIDDEN", "error.forbidden");
              }
            }

            const lockCheck = await lockAndVerifyTasksInProjectInTx(
              repos,
              sortedTaskIds,
              project.id,
              project.workspaceId,
              {
                includeSameProjectDescendants: action === "setSection",
                includeSameProjectExplicitParents:
                  action === "complete" || action === "setStatus",
              },
            );
            // A concurrent identical request can commit while we wait for rows.
            // Restart through the authorized replay path before interpreting a
            // missing (deleted) row or advanced version as a new conflict.
            if (idempotencyKey !== null && await repos.idempotency.findByKey(
              actor.userId!, TASK_BULK_EDIT_OPERATION, idempotencyKey,
            )) {
              throw new IdempotencyRaceRollbackError();
            }
            if (!lockCheck.ok) {
              if (lockCheck.retry) {
                throw new StartLockOrderRetryError();
              }
              await appendOutbox(repos, {
                workspaceId: project.workspaceId,
                projectId: project.id,
                eventType: "task.bulk_edit.denied",
                action: auditAction,
                outcome: "denied",
                actor,
                targetType: "project",
                targetId: project.id,
                reasonCode: "FORBIDDEN",
                payload: {
                  projectId: project.id,
                  bulkAction: action,
                  requestedCount: taskIds.length,
                },
              });
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            const { lockedById, lockedTasks } = lockCheck;
            const shiftedDates = new Map<TaskPublicId, ReturnType<typeof shiftScheduleDates>>();
            if (scheduleShift) {
              // Validate the entire selection under the task locks before the first write.
              for (const task of lockedTasks) {
                for (const permission of ["read", "write"] as const) {
                  const access = await evaluateProjectAuthz(repos, actor, project, {
                    resourceType: "task", resourceId: task.id, resourceVersion: task.version, action: permission,
                    legacyAllowed: permission === "read" ? canReadProject(role) : canWriteProjectTasks(role),
                  });
                  if (!access.allowed) return permission === "read"
                    ? fail(404, "NOT_FOUND", "error.notFound") : fail(403, "FORBIDDEN", "error.forbidden");
                }
                if (task.version !== scheduleShift.expectedVersions[task.id]) {
                  return fail(409, "VERSION_CONFLICT", "error.versionConflict");
                }
                const dates = scheduleShift.dueOn !== undefined
                  ? { startOn: task.startOn, dueOn: scheduleShift.dueOn }
                  : shiftScheduleDates(task, scheduleShift.days);
                if ((!dates.startOn && !dates.dueOn) || !isValidTaskDateRange(dates.startOn, dates.dueOn)) {
                  return fail(400, "VALIDATION_ERROR", "error.invalidDateRange");
                }
                shiftedDates.set(task.id, dates);
              }
            }

            if (action === "setSection" && sectionId != null) {
              const section = await repos.sections.findById(sectionId);
              if (!section || section.projectId !== project.id) {
                return fail(400, "VALIDATION_ERROR", "error.validation");
              }
            }

            if (action === "setStatus" && statusId != null) {
              const status = await repos.statuses.findById(statusId);
              if (!status || status.projectId !== project.id) {
                return fail(400, "VALIDATION_ERROR", "error.validation");
              }
            }

            if (action === "setAssignee" && assigneeId != null) {
              const membership = await repos.memberships.findByWorkspaceAndUser(
                project.workspaceId,
                assigneeId,
              );
              if (!membership) {
                return fail(400, "VALIDATION_ERROR", "error.validation");
              }
            }

            const operationId = deps.idGenerator.next("opr");
            const nowIso = deps.clock.now().toISOString();
            let response: BulkTaskEditResponse;

            if (action === "delete") {
              for (const lockedTask of lockedTasks) {
                const perTaskDeleteAuthz = await evaluateProjectAuthz(
                  repos,
                  actor,
                  project,
                  {
                    resourceType: "task",
                    resourceId: lockedTask.id,
                    resourceVersion: lockedTask.version,
                    action: "delete",
                    legacyAllowed: canWriteProjectTasks(role),
                  },
                );
                if (!perTaskDeleteAuthz.allowed) {
                  await appendOutbox(repos, {
                    workspaceId: project.workspaceId,
                    projectId: project.id,
                    eventType: "task.bulk_edit.denied",
                    action: auditAction,
                    outcome: "denied",
                    actor,
                    targetType: "task",
                    targetId: lockedTask.id,
                    reasonCode: perTaskDeleteAuthz.deniedByDualEnforcement
                      ? "ACCESSKIT_DUAL_DENY"
                      : "FORBIDDEN",
                    payload: {
                      projectId: project.id,
                      taskId: lockedTask.id,
                      bulkAction: action,
                      requestedCount: taskIds.length,
                      ...(perTaskDeleteAuthz.deniedByDualEnforcement
                        ? {
                            accessKitReasonCode: perTaskDeleteAuthz.reasonCode,
                            policyRevision: perTaskDeleteAuthz.policyRevision,
                          }
                        : {}),
                    },
                  });
                  return fail(403, "FORBIDDEN", "error.forbidden");
                }
              }

              // Compare all explicit targets after authorization and before any deletion.
              if (lockedTasks.some(task => task.version !== expectedVersions?.[task.id])) {
                return fail(409, "VERSION_CONFLICT", "error.versionConflict");
              }

              const subtree = await lockDescendantSubtreeForBulkDeleteInTx(
                repos,
                sortedTaskIds,
                lockedTasks,
                project.id,
              );
              if (!subtree) {
                throw new StartLockOrderRetryError();
              }

              if (subtree.detachCrossProjectChildren.length > 0) {
                await repos.tasks.clearParentTaskIds(
                  subtree.detachCrossProjectChildren.map((child) => child.id),
                  nowIso,
                );
                for (const detached of subtree.detachCrossProjectChildren) {
                  await appendOutbox(repos, {
                    workspaceId: detached.workspaceId,
                    projectId: detached.projectId,
                    eventType: "task.updated",
                    action: "task.update",
                    outcome: "succeeded",
                    actor,
                    targetType: "task",
                    targetId: detached.id,
                    reasonCode: null,
                    payload: {
                      taskId: detached.id,
                      taskVersion: detached.version + 1,
                      projectId: detached.projectId,
                      changes: { parentTaskId: null },
                    },
                  });
                }
              }

              const requestedSet = new Set<TaskPublicId>(taskIds);
              const deletedDescendantIds = Array.from(subtree.reachable).filter(
                (id) => !requestedSet.has(id),
              );
              const allTargetIds = [...taskIds, ...deletedDescendantIds];

              // Assign a distinct deletedBatchId per independent root subtree so
              // restoring one task from Trash never couples or blocks unrelated tasks (M-4).
              const targetSet = new Set<TaskPublicId>(allTargetIds);
              const childrenWithinBulk = new Map<TaskPublicId, TaskPublicId[]>();
              for (const id of allTargetIds) {
                const row = subtree.lockedSubtree.get(id);
                if (
                  row?.parentTaskId !== null &&
                  row?.parentTaskId !== undefined &&
                  targetSet.has(row.parentTaskId)
                ) {
                  let list = childrenWithinBulk.get(row.parentTaskId);
                  if (!list) {
                    list = [];
                    childrenWithinBulk.set(row.parentTaskId, list);
                  }
                  list.push(id);
                }
              }
              const roots: TaskPublicId[] = [];
              for (const id of allTargetIds) {
                const row = subtree.lockedSubtree.get(id);
                if (
                  !row?.parentTaskId ||
                  !targetSet.has(row.parentTaskId)
                ) {
                  roots.push(id);
                }
              }

              let primaryDeletedBatchId: string | null = null;
              const deletedBatchIds: string[] = [];
              let deletedCount = 0;
              for (const rootId of roots) {
                const groupIds: TaskPublicId[] = [];
                const queue: TaskPublicId[] = [rootId];
                const seenInGroup = new Set<TaskPublicId>([rootId]);
                while (queue.length > 0) {
                  const cur = queue.shift()!;
                  groupIds.push(cur);
                  for (const childId of childrenWithinBulk.get(cur) ?? []) {
                    if (!seenInGroup.has(childId)) {
                      seenInGroup.add(childId);
                      queue.push(childId);
                    }
                  }
                }
                const batchId = deps.idGenerator.next("del");
                if (primaryDeletedBatchId === null) {
                  primaryDeletedBatchId = batchId;
                }
                deletedBatchIds.push(batchId);
                deletedCount += await repos.tasks.softDeleteSubtree(
                  groupIds,
                  nowIso,
                  batchId,
                );
              }
              const deletedBatchId =
                primaryDeletedBatchId ?? deps.idGenerator.next("del");
              if (deletedCount !== allTargetIds.length) {
                throw new Error(
                  `Bulk delete affected count mismatch: expected ${allTargetIds.length}, got ${deletedCount}`,
                );
              }

              const deletedTasks = allTargetIds.map((id) => ({
                taskId: id,
                taskVersion: (subtree.lockedSubtree.get(id)?.version ?? 0) + 1,
              }));

              await appendOutbox(repos, {
                workspaceId: project.workspaceId,
                projectId: project.id,
                eventType: "task.bulk_deleted",
                action: "task.bulk_delete",
                outcome: "succeeded",
                actor,
                targetType: "project",
                targetId: project.id,
                reasonCode: null,
                payload: {
                  operationId,
                  projectId: project.id,
                  bulkAction: "delete",
                  count: allTargetIds.length,
                  taskIds,
                  deletedDescendantIds,
                  deletedBatchId,
                  deletedTasks,
                },
              });

              response = {
                contractVersion: CONTRACT_VERSION,
                operationId,
                projectId: project.id,
                action: "delete",
                affectedCount: allTargetIds.length,
                deletedTaskIds: [...taskIds],
                deletedDescendantIds,
                deletedBatchId,
                ...(idempotencyKey !== null ? { idempotentReplay: false } : {}),
              };
            } else {
              const updatedById = new Map<TaskPublicId, TaskRecord>();
              const newlyAssignedIds: Array<{ id: TaskPublicId; version: number }> =
                [];
              const autoFollowAssignedIds: TaskPublicId[] = [];
              const newlyCompletedTasks: TaskRecord[] = [];
              if (!scheduleShift && lockedTasks.some(task => task.version !== expectedVersions?.[task.id])) {
                return fail(409, "VERSION_CONFLICT", "error.versionConflict");
              }
              const automationChanges: Array<{
                taskId: TaskPublicId;
                taskVersion: number;
                before: Pick<TaskRecord, "statusId" | "assigneeId" | "completedAt">;
                after: Pick<TaskRecord, "statusId" | "assigneeId" | "completedAt">;
              }> = [];

              for (const id of sortedTaskIds) {
                const existing = lockedById.get(id)!;
                // A mixed selection can include tasks already at the requested value.
                // Keep them in the response without invalidating queued rules or undo.
                if (
                  (action === "complete" && existing.completedAt !== null) ||
                  (action === "reopen" && existing.completedAt === null) ||
                  (action === "setStatus" && existing.statusId === (statusId ?? null))
                ) {
                  updatedById.set(id, existing);
                  continue;
                }
                let updateInput: Parameters<typeof repos.tasks.update>[1];
                if (action === "shiftSchedule") {
                  updateInput = { ...shiftedDates.get(existing.id)!, updatedAt: nowIso };
                } else if (action === "complete") {
                  updateInput = {
                    completedAt: nowIso,
                    updatedAt: nowIso,
                  };
                } else if (action === "reopen") {
                  updateInput = {
                    completedAt: null,
                    updatedAt: nowIso,
                  };
                } else if (action === "setSection") {
                  updateInput = {
                    sectionId: sectionId ?? null,
                    updatedAt: nowIso,
                  };
                } else if (action === "setStatus") {
                  updateInput = {
                    statusId: statusId ?? null,
                    updatedAt: nowIso,
                  };
                } else {
                  updateInput = {
                    assigneeId: assigneeId ?? null,
                    updatedAt: nowIso,
                  };
                }

                const updated = await repos.tasks.update(existing.id, updateInput);
                if (!updated) {
                  throw new Error(
                    `Bulk update failed for locked task ${existing.id}`,
                  );
                }
                updatedById.set(updated.id, updated);
                if (action === "complete" && updated.deletedAt === null &&
                    existing.completedAt === null && updated.completedAt !== null) {
                  newlyCompletedTasks.push(updated);
                }
                if (
                  existing.statusId !== updated.statusId ||
                  existing.completedAt !== updated.completedAt ||
                  existing.assigneeId !== updated.assigneeId
                ) {
                  automationChanges.push({
                    taskId: updated.id,
                    taskVersion: updated.version,
                    before: {
                      completedAt: existing.completedAt,
                      statusId: existing.statusId,
                      assigneeId: existing.assigneeId,
                    },
                    after: {
                      completedAt: updated.completedAt,
                      statusId: updated.statusId,
                      assigneeId: updated.assigneeId,
                    },
                  });
                }
                if (
                  action === "setAssignee" &&
                  updated.assigneeId &&
                  updated.assigneeId !== existing.assigneeId
                ) {
                  autoFollowAssignedIds.push(updated.id);
                  if (updated.assigneeId !== actor.userId) {
                    newlyAssignedIds.push({
                      id: updated.id,
                      version: updated.version,
                    });
                  }
                }
              }

              const orderedRecords = taskIds.map((id) => updatedById.get(id)!);
              const requestedSet = new Set<TaskPublicId>(taskIds);
              const propagatedSectionTasks =
                action === "setSection"
                  ? await propagateSectionToLockedSameProjectDescendantsInTx(
                      repos,
                      sortedTaskIds,
                      project.id,
                      sectionId ?? null,
                      nowIso,
                      lockedById,
                      requestedSet,
                    )
                  : [];
              const updatedDtos = await buildBulkTaskDtosInTx(
                repos,
                project,
                taskIds,
                orderedRecords,
              );

              if (
                action === "complete" &&
                triggerTaskRecurrenceOnCompleteInTx &&
                newlyCompletedTasks.length > 0
              ) {
                for (const completedTask of newlyCompletedTasks) {
                  await triggerTaskRecurrenceOnCompleteInTx(
                    repos,
                    actor,
                    project,
                    completedTask,
                    nowIso,
                    didRebalance,
                  );
                }
              }

              const changes: Record<string, unknown> =
                scheduleShift ? (scheduleShift.dueOn ? { dueOn: scheduleShift.dueOn } : { days: scheduleShift.days }) : action === "setSection"
                  ? { sectionId: sectionId ?? null }
                  : action === "setStatus"
                    ? { statusId: statusId ?? null }
                    : action === "setAssignee"
                      ? { assigneeId: assigneeId ?? null }
                      : action === "complete"
                        ? { completed: true }
                        : { completedAt: null };

              const outboxEvent = await appendOutbox(repos, {
                workspaceId: project.workspaceId,
                projectId: project.id,
                eventType: "task.bulk_updated",
                action: "task.bulk_update",
                outcome: "succeeded",
                actor,
                targetType: "project",
                targetId: project.id,
                reasonCode: null,
                payload: {
                  operationId,
                  projectId: project.id,
                  bulkAction: action,
                  count: updatedDtos.length,
                  // Preserve the selection for audit and task activity. Only actual
                  // writes belong in the per-task update stream.
                  taskIds,
                  updatedTasks: [
                    ...updatedDtos
                      .filter(t => t.version !== lockedById.get(t.id)?.version)
                      .map(t => ({ taskId: t.id, taskVersion: t.version })),
                    ...propagatedSectionTasks,
                  ],
                  // Dry runs need the same per-task snapshots as live delivery.
                  ...(automationChanges.length && {
                    taskTransitions: Object.fromEntries(automationChanges.map(({ taskId, ...change }) =>
                      [taskId, change])),
                  }),
                  changes,
                },
              });

              for (const change of automationChanges) {
                await routeTaskEvent(repos, {
                  ...outboxEvent,
                  eventId: deps.idGenerator.next("evt"),
                  eventType: "task.updated",
                  action: "task.update",
                  targetType: "task",
                  targetId: change.taskId,
                  payload: {
                    schemaVersion: outboxEvent.schemaVersion,
                    workspaceId: project.workspaceId,
                    projectId: project.id,
                    ...(actor.userId !== null ? { actorUserId: actor.userId } : {}),
                    taskId: change.taskId,
                    taskVersion: change.taskVersion,
                    before: change.before,
                    after: change.after,
                    operationId,
                  },
                });
              }

              if (action === "setAssignee" && assigneeId != null) {
                for (const id of autoFollowAssignedIds) {
                  await autoFollowInTx(repos, {
                    taskId: id,
                    workspaceId: project.workspaceId,
                    userId: assigneeId,
                    source: "assignee",
                    addedByUserId: actor.userId,
                    nowIso,
                  });
                }
                for (const entry of newlyAssignedIds) {
                  const taskRec = updatedById.get(entry.id);
                  if (!taskRec) continue;
                  await notifyTaskRecipientsInTx(repos, deps, {
                    workspaceId: project.workspaceId,
                    project,
                    task: {
                      id: taskRec.id,
                      version: taskRec.version,
                      title: taskRec.title,
                      dueOn: taskRec.dueOn,
                    },
                    actor,
                    kind: "task_assigned",
                    emailKind: "task_assigned",
                    recipientUserIds: [assigneeId],
                    title: `Assigned: ${taskRec.title}`,
                    bodyPreview: taskRec.title,
                    sourceEventId: outboxEvent.eventId,
                    appendOutbox,
                  });
                }
              }

              if (action === "complete" || action === "setStatus") {
                for (const completedTask of newlyCompletedTasks) {
                  await notifyTaskFollowersInTx(repos, deps, {
                    workspaceId: project.workspaceId,
                    project,
                    task: {
                      id: completedTask.id,
                      version: completedTask.version,
                      title: completedTask.title,
                    },
                    actor,
                    kind: "task_completed",
                    emailKind: null,
                    title: `Completed: ${completedTask.title}`,
                    bodyPreview: "",
                    sourceEventId: outboxEvent.eventId,
                    appendOutbox,
                  });
                }
                if (action === "setStatus") {
                  for (const change of automationChanges) {
                    if (change.before.statusId === change.after.statusId) continue;
                    const taskRec = updatedById.get(change.taskId);
                    if (!taskRec) continue;
                    await notifyTaskFollowersInTx(repos, deps, {
                      workspaceId: project.workspaceId,
                      project,
                      task: {
                        id: taskRec.id,
                        version: taskRec.version,
                        title: taskRec.title,
                      },
                      actor,
                      kind: "status_changed",
                      emailKind: null,
                      title: `Status changed: ${taskRec.title}`,
                      bodyPreview: "",
                      sourceEventId: outboxEvent.eventId,
                      appendOutbox,
                    });
                  }
                }
              }

              if (action === "shiftSchedule") {
                for (const taskRec of orderedRecords) {
                  const prevDueOn = lockedById.get(taskRec.id)?.dueOn ?? null;
                  if (prevDueOn === taskRec.dueOn) continue;
                  await notifyTaskFollowersInTx(repos, deps, {
                    workspaceId: project.workspaceId,
                    project,
                    task: {
                      id: taskRec.id,
                      version: taskRec.version,
                      title: taskRec.title,
                      dueOn: taskRec.dueOn,
                    },
                    actor,
                    kind: "due_changed",
                    emailKind: null,
                    title: `Due date changed: ${taskRec.title}`,
                    bodyPreview: taskRec.dueOn ?? "",
                    sourceEventId: outboxEvent.eventId,
                    appendOutbox,
                  });
                }
              }

              response = {
                contractVersion: CONTRACT_VERSION,
                operationId,
                projectId: project.id,
                action,
                affectedCount: updatedDtos.length,
                tasks: updatedDtos,
                ...(idempotencyKey !== null ? { idempotentReplay: false } : {}),
              };
            }

            if (idempotencyKey !== null) {
              const inserted = await repos.idempotency.createIfAbsent({
                actorUserId: actor.userId!,
                operation: TASK_BULK_EDIT_OPERATION,
                idempotencyKey,
                requestFingerprint: fingerprint,
                workspaceId: project.workspaceId,
                projectId: project.id,
                targetType: "bulk_task_operation",
                targetId: operationId,
                responseJson: JSON.stringify(response),
                createdAt: nowIso,
              });
              if (!inserted) {
                throw new IdempotencyRaceRollbackError();
              }
            }

            return { ok: true, data: response };
          });
        } catch (error) {
          if (error instanceof RollbackWorkResultError) {
            return error.result as WorkUseCaseResult<BulkTaskEditResponse>;
          }
          if (error instanceof RebalanceRequiredRetryError) {
            didRebalance = true;
            await rebalanceSiblingsInOwnTx(error.projectId, error.parentTaskId);
            continue;
          }
          if (
            error instanceof IdempotencyRaceRollbackError ||
            error instanceof StartLockOrderRetryError
          ) {
            continue;
          }
          throw error;
        }
      }

      throw new Error("Bulk task edit retry budget exceeded");
    },
  };
}
