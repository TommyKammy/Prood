import {
  CONTRACT_VERSION,
  type CustomFieldValueDto,
  type DeleteTaskRecurrenceResponse,
  type TaskDto,
  type TaskRecurrenceDto,
  type TaskRecurrenceResponse,
  type UpsertTaskRecurrenceRequest,
} from "@prood/contracts";
import {
  canReadProject,
  canWriteProjectTasks,
  computeNextOccurrenceDates,
  DEFAULT_WORKSPACE_TIMEZONE,
  getZonedDateTimeParts,
  validateTaskRecurrenceRule,
  type AuditActorContext,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type { Delivery } from "../automation.js";
import type {
  ProjectRecord,
  TaskRecord,
  TaskRecurrenceRecord,
  TransactionRepositories,
} from "../persistence.js";
import {
  hydrateTasksCustomFieldsInTx,
  MAX_PARENT_HOPS,
  resolveActorProjectRole,
  resolveTaskEffectiveProject,
} from "../work-helpers.js";
import {
  fail,
  isPlainObject,
  RollbackWorkResultError,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";
import type { CreateTaskInTxFn } from "./tasks-use-cases.js";

function parseDaysOfWeekJson(raw: string): number[] {
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter(
      (n): n is number => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 6,
    );
  } catch {
    return [];
  }
}

export function toTaskRecurrenceDto(
  record: TaskRecurrenceRecord,
): TaskRecurrenceDto {
  return {
    id: record.id,
    taskId: record.taskId,
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    frequency: record.frequency,
    interval: record.interval,
    daysOfWeek: parseDaysOfWeekJson(record.daysOfWeekJson),
    dayOfMonth: record.dayOfMonth,
    endMode: record.endMode,
    endDate: record.endDate,
    maxOccurrences: record.maxOccurrences,
    occurrencesCreated: record.occurrencesCreated,
    enabled: record.enabled,
    lastTriggeredAt: record.lastTriggeredAt,
    version: record.version,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export type TriggerTaskRecurrenceOnCompleteFn = (
  repos: TransactionRepositories,
  actor: AuditActorContext,
  project: ProjectRecord,
  completedTask: TaskRecord,
  nowIso: string,
  didRebalance?: boolean,
  automationCause?: Delivery,
  recurrenceOptions?: { bypassWriteAuthz?: boolean },
) => Promise<TaskDto | null>;

/**
 * Builds single-task completion-triggered recurrence use cases (`v38`).
 */
export function createRecurrenceUseCases(
  runtime: WorkRuntime,
  createTaskInTx: CreateTaskInTxFn,
) {
  const {
    deps,
    trackedUow,
    appendOutbox,
    resolveTaskRefInTx,
    evaluateProjectAuthz,
  } = runtime;

  const triggerTaskRecurrenceOnCompleteInTx: TriggerTaskRecurrenceOnCompleteFn =
    async (
      repos,
      actor,
      project,
      completedTask,
      nowIso,
      didRebalance = false,
      automationCause,
      recurrenceOptions,
    ): Promise<TaskDto | null> => {
      if (
        completedTask.deletedAt !== null ||
        project.deletedAt !== null ||
        project.archivedAt !== null
      ) {
        return null;
      }

      const rule = await repos.taskRecurrences.findByTaskIdForUpdate(
        completedTask.id,
      );
      if (!rule || !rule.enabled) {
        return null;
      }

      const slotKey = `complete:${completedTask.id}`;
      const existingRun = await repos.taskRecurrences.findRunBySlot(
        rule.id,
        slotKey,
      );
      if (existingRun) {
        return null;
      }

      const wsSettings = await repos.workspaceSettings.findByWorkspaceId(
        project.workspaceId,
      );
      const timeZone = wsSettings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE;
      const fallbackIsoDate = getZonedDateTimeParts(
        new Date(nowIso),
        timeZone,
      ).isoDate;

      const daysOfWeek = parseDaysOfWeekJson(rule.daysOfWeekJson);
      const nextDates = computeNextOccurrenceDates(
        {
          frequency: rule.frequency,
          interval: rule.interval,
          daysOfWeek,
          dayOfMonth: rule.dayOfMonth,
          endMode: rule.endMode,
          endDate: rule.endDate,
          maxOccurrences: rule.maxOccurrences,
          enabled: rule.enabled,
          occurrencesCreated: rule.occurrencesCreated,
        },
        {
          startOn: completedTask.startOn,
          dueOn: completedTask.dueOn,
        },
        fallbackIsoDate,
      );
      if (!nextDates) {
        return null;
      }

      const statuses = await repos.statuses.listByProject(project.id);
      const defaultStatus =
        statuses.find((s) => s.category === "todo") ??
        statuses.find((s) => s.category !== "done") ??
        null;

      let resolvedSectionId: TaskRecord["sectionId"] = null;
      if (completedTask.sectionId !== null) {
        const sec = await repos.sections.findById(completedTask.sectionId);
        if (sec && sec.projectId === project.id && sec.deletedAt === null) {
          resolvedSectionId = sec.id;
        }
      }

      let resolvedAssigneeId: TaskRecord["assigneeId"] = null;
      if (completedTask.assigneeId !== null) {
        const assigneeUser = await repos.users.findById(
          completedTask.assigneeId,
        );
        if (assigneeUser && assigneeUser.disabledAt === null) {
          const assigneeRole = await resolveActorProjectRole(
            repos,
            assigneeUser.id,
            project,
          );
          if (canReadProject(assigneeRole)) {
            resolvedAssigneeId = assigneeUser.id;
          }
        }
      }

      let resolvedParentTaskId: TaskRecord["parentTaskId"] = null;
      let inheritParentProject = false;
      if (completedTask.parentTaskId !== null) {
        const parentTask = await repos.tasks.findById(
          completedTask.parentTaskId,
        );
        if (parentTask && parentTask.deletedAt === null) {
          const parentEffective = await resolveTaskEffectiveProject(
            repos,
            parentTask,
          );
          if (
            parentEffective &&
            parentEffective.project.id === project.id &&
            parentEffective.depth + 1 < MAX_PARENT_HOPS
          ) {
            resolvedParentTaskId = parentTask.id;
            inheritParentProject = completedTask.projectId === null;
          }
        }
      }

      const [hydratedCustomFields, activeDefs] = await Promise.all([
        hydrateTasksCustomFieldsInTx(repos, [
          { id: completedTask.id, effectiveProjectId: project.id },
        ]),
        repos.customFields.listDefinitionsByProject(project.id, {
          includeDeleted: false,
        }),
      ]);
      const sourceCustomFields = hydratedCustomFields.get(completedTask.id) ?? {};
      const carriedCustomFields: Record<string, CustomFieldValueDto> = {};
      for (const def of activeDefs) {
        const val = sourceCustomFields[def.id];
        if (val === undefined || val === null) continue;
        if (def.fieldType === "single_select") {
          if (
            typeof val === "string" &&
            def.options.some((o) => o.id === val && !o.archived)
          ) {
            carriedCustomFields[def.id] = val;
          }
        } else if (def.fieldType === "multi_select") {
          if (Array.isArray(val)) {
            const activeIds = new Set<string>(
              def.options.filter((o) => !o.archived).map((o) => o.id),
            );
            const kept = val.filter((id) => activeIds.has(id));
            if (kept.length > 0) {
              carriedCustomFields[def.id] = kept;
            }
          }
        } else if (def.fieldType === "user") {
          if (typeof val === "string") {
            const userRecord = await repos.users.findById(val as UserId);
            if (userRecord && userRecord.disabledAt === null) {
              const member = await repos.memberships.findByWorkspaceAndUser(
                project.workspaceId,
                userRecord.id,
              );
              if (member) {
                carriedCustomFields[def.id] = val;
              }
            }
          }
        } else {
          carriedCustomFields[def.id] = val;
        }
      }

      const createdRes = await createTaskInTx(
        repos,
        actor,
        { kind: "projectId", projectId: project.id },
        {
          parentTaskId: resolvedParentTaskId,
          inheritParentProject,
          title: completedTask.title,
          description: completedTask.description,
          statusId: defaultStatus ? defaultStatus.id : null,
          sectionId: resolvedSectionId,
          assigneeId: resolvedAssigneeId,
          startOn: nextDates.startOn,
          dueOn: nextDates.dueOn,
          taskKind: completedTask.taskKind,
          progress: 0,
          ...(Object.keys(carriedCustomFields).length > 0
            ? { customFields: carriedCustomFields }
            : {}),
        },
        {
          didRebalance,
          skipRequiredCustomFields: true,
          ...(automationCause ? { automationCause } : {}),
          ...(recurrenceOptions?.bypassWriteAuthz
            ? { bypassWriteAuthz: true }
            : {}),
        },
      );
      if (!createdRes.ok) {
        throw new RollbackWorkResultError(createdRes);
      }

      const spawnedTask = createdRes.data.task;
      const recordedRun = await repos.taskRecurrences.recordRun({
        id: deps.idGenerator.next("rcr"),
        recurrenceId: rule.id,
        workspaceId: project.workspaceId,
        projectId: project.id,
        slotKey,
        sourceTaskId: completedTask.id,
        spawnedTaskId: spawnedTask.id,
        createdAt: nowIso,
      });
      if (!recordedRun) {
        throw new Error(
          `Recurrence slot conflict for recurrence ${rule.id} (${slotKey})`,
        );
      }

      const transferred = await repos.taskRecurrences.transferToTask({
        id: rule.id,
        expectedVersion: rule.version,
        nextTaskId: spawnedTask.id,
        projectId: project.id,
        occurrencesCreated: rule.occurrencesCreated + 1,
        lastTriggeredAt: nowIso,
        updatedAt: nowIso,
      });
      if (!transferred) {
        throw new Error(
          `Failed to transfer recurrence ${rule.id} to task ${spawnedTask.id}`,
        );
      }

      await appendOutbox(
        repos,
        {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "task_recurrence.triggered",
          action: "task_recurrence.trigger",
          outcome: "succeeded",
          actor,
          targetType: "task_recurrence",
          targetId: rule.id,
          reasonCode: null,
          payload: {
            recurrenceId: rule.id,
            sourceTaskId: completedTask.id,
            spawnedTaskId: spawnedTask.id,
            occurrenceNumber: transferred.occurrencesCreated,
          },
        },
        undefined,
        automationCause,
      );

      return spawnedTask;
    };

  async function getTaskRecurrence(
    actor: AuditActorContext,
    taskRef: string,
    options?: { workspaceId?: WorkspaceId },
  ): Promise<WorkUseCaseResult<TaskRecurrenceResponse>> {
    return trackedUow.runReadOnly(async (repos) => {
      const resolved = await resolveTaskRefInTx<TaskRecurrenceResponse>(
        repos,
        actor,
        taskRef,
        { workspaceId: options?.workspaceId },
      );
      if (!resolved.found) {
        return resolved.failure;
      }
      const { task, effectiveProject, role } = resolved.ctx;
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
      if (
        !readAuthz.allowed ||
        effectiveProject.deletedAt !== null ||
        task.deletedAt !== null
      ) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const recurrenceReadAuthz = await evaluateProjectAuthz(
        repos,
        actor,
        effectiveProject,
        {
          resourceType: "recurrence",
          resourceId: task.id,
          resourceVersion: task.version,
          action: "read",
          legacyAllowed: canReadProject(role),
        },
      );
      if (!recurrenceReadAuthz.allowed) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const recurrence = await repos.taskRecurrences.findByTaskId(task.id);
      return {
        ok: true,
        data: {
          contractVersion: CONTRACT_VERSION,
          recurrence: recurrence
            ? {
                ...toTaskRecurrenceDto(recurrence),
                projectId: effectiveProject.id,
              }
            : null,
        },
      };
    });
  }

  async function upsertTaskRecurrence(
    actor: AuditActorContext,
    taskRef: string,
    rawInput: UpsertTaskRecurrenceRequest & Record<string, unknown>,
    options?: { workspaceId?: WorkspaceId },
  ): Promise<WorkUseCaseResult<TaskRecurrenceResponse>> {
    if (!isPlainObject(rawInput)) {
      return fail(400, "VALIDATION_ERROR", "error.validation");
    }
    let expectedVersion: number | undefined;
    if (rawInput.expectedVersion !== undefined) {
      if (
        typeof rawInput.expectedVersion !== "number" ||
        !Number.isInteger(rawInput.expectedVersion) ||
        rawInput.expectedVersion < 1
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      expectedVersion = rawInput.expectedVersion;
    }

    const validated = validateTaskRecurrenceRule(rawInput);
    if (!validated.ok) {
      return fail(400, "VALIDATION_ERROR", "error.validation");
    }

    return trackedUow.run(async (repos) => {
      const resolved = await resolveTaskRefInTx<TaskRecurrenceResponse>(
        repos,
        actor,
        taskRef,
        { workspaceId: options?.workspaceId, lockForWrite: true },
      );
      if (!resolved.found) {
        if (resolved.deniedTarget && actor.userId !== null) {
          await appendOutbox(repos, {
            workspaceId: resolved.deniedTarget.effectiveProject.workspaceId,
            projectId: resolved.deniedTarget.effectiveProject.id,
            eventType: "task_recurrence.denied",
            action: "task_recurrence.upsert",
            outcome: "denied",
            actor,
            targetType: "task",
            targetId: resolved.deniedTarget.task.id,
            reasonCode: "FORBIDDEN",
            payload: { taskId: resolved.deniedTarget.task.id },
          });
        }
        return resolved.failure;
      }

      const { task, effectiveProject, role } = resolved.ctx;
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
      if (
        !readAuthz.allowed ||
        effectiveProject.deletedAt !== null ||
        task.deletedAt !== null
      ) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const writeAuthz = await evaluateProjectAuthz(
        repos,
        actor,
        effectiveProject,
        {
          resourceType: "task",
          resourceId: task.id,
          resourceVersion: task.version,
          action: "write",
          legacyAllowed: canWriteProjectTasks(role),
        },
      );
      if (!writeAuthz.allowed) {
        await appendOutbox(repos, {
          workspaceId: effectiveProject.workspaceId,
          projectId: effectiveProject.id,
          eventType: "task_recurrence.denied",
          action: "task_recurrence.upsert",
          outcome: "denied",
          actor,
          targetType: "task",
          targetId: task.id,
          reasonCode: writeAuthz.deniedByDualEnforcement
            ? "ACCESSKIT_DUAL_DENY"
            : "FORBIDDEN",
          payload: {
            taskId: task.id,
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
      const recurrenceWriteAuthz = await evaluateProjectAuthz(
        repos,
        actor,
        effectiveProject,
        {
          resourceType: "recurrence",
          resourceId: task.id,
          resourceVersion: task.version,
          action: "write",
          legacyAllowed: canWriteProjectTasks(role),
        },
      );
      if (!recurrenceWriteAuthz.allowed) {
        await appendOutbox(repos, {
          workspaceId: effectiveProject.workspaceId,
          projectId: effectiveProject.id,
          eventType: "task_recurrence.denied",
          action: "task_recurrence.upsert",
          outcome: "denied",
          actor,
          targetType: "task",
          targetId: task.id,
          reasonCode: recurrenceWriteAuthz.deniedByDualEnforcement
            ? "ACCESSKIT_DUAL_DENY"
            : "FORBIDDEN",
          payload: {
            taskId: task.id,
            ...(recurrenceWriteAuthz.deniedByDualEnforcement
              ? {
                  accessKitReasonCode: recurrenceWriteAuthz.reasonCode,
                  policyRevision: recurrenceWriteAuthz.policyRevision,
                }
              : {}),
          },
        });
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      if (effectiveProject.archivedAt !== null) {
        return fail(409, "CONFLICT", "error.projectArchived");
      }

      const nowIso = deps.clock.now().toISOString();
      const existing = await repos.taskRecurrences.findByTaskIdForUpdate(task.id);
      const daysOfWeekJson = JSON.stringify(validated.value.daysOfWeek);

      let saved: TaskRecurrenceRecord;
      if (!existing) {
        if (expectedVersion !== undefined) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict");
        }
        saved = await repos.taskRecurrences.create({
          id: deps.idGenerator.next("rcr"),
          taskId: task.id,
          workspaceId: effectiveProject.workspaceId,
          projectId: effectiveProject.id,
          frequency: validated.value.frequency,
          interval: validated.value.interval,
          daysOfWeekJson,
          dayOfMonth: validated.value.dayOfMonth,
          endMode: validated.value.endMode,
          endDate: validated.value.endDate,
          maxOccurrences: validated.value.maxOccurrences,
          enabled: validated.value.enabled,
          createdAt: nowIso,
        });
      } else {
        const versionToUse = expectedVersion ?? existing.version;
        const updatedRes = await repos.taskRecurrences.updateWithVersion({
          id: existing.id,
          expectedVersion: versionToUse,
          projectId: effectiveProject.id,
          frequency: validated.value.frequency,
          interval: validated.value.interval,
          daysOfWeekJson,
          dayOfMonth: validated.value.dayOfMonth,
          endMode: validated.value.endMode,
          endDate: validated.value.endDate,
          maxOccurrences: validated.value.maxOccurrences,
          enabled: validated.value.enabled,
          updatedAt: nowIso,
        });
        if (!updatedRes.ok) {
          return updatedRes.reason === "VERSION_CONFLICT"
            ? fail(409, "VERSION_CONFLICT", "error.versionConflict", {
                currentVersion: updatedRes.currentVersion,
              })
            : fail(404, "NOT_FOUND", "error.notFound");
        }
        saved = updatedRes.record;
      }

      await appendOutbox(repos, {
        workspaceId: effectiveProject.workspaceId,
        projectId: effectiveProject.id,
        eventType: "task_recurrence.upserted",
        action: "task_recurrence.upsert",
        outcome: "succeeded",
        actor,
        targetType: "task_recurrence",
        targetId: saved.id,
        reasonCode: null,
        payload: {
          recurrenceId: saved.id,
          taskId: task.id,
          frequency: saved.frequency,
          interval: saved.interval,
          enabled: saved.enabled,
          version: saved.version,
        },
      });

      return {
        ok: true,
        data: {
          contractVersion: CONTRACT_VERSION,
          recurrence: toTaskRecurrenceDto(saved),
        },
      };
    });
  }

  async function deleteTaskRecurrence(
    actor: AuditActorContext,
    taskRef: string,
    options?: { workspaceId?: WorkspaceId },
  ): Promise<WorkUseCaseResult<DeleteTaskRecurrenceResponse>> {
    return trackedUow.run(async (repos) => {
      const resolved = await resolveTaskRefInTx<DeleteTaskRecurrenceResponse>(
        repos,
        actor,
        taskRef,
        { workspaceId: options?.workspaceId, lockForWrite: true },
      );
      if (!resolved.found) {
        if (resolved.deniedTarget && actor.userId !== null) {
          await appendOutbox(repos, {
            workspaceId: resolved.deniedTarget.effectiveProject.workspaceId,
            projectId: resolved.deniedTarget.effectiveProject.id,
            eventType: "task_recurrence.denied",
            action: "task_recurrence.delete",
            outcome: "denied",
            actor,
            targetType: "task",
            targetId: resolved.deniedTarget.task.id,
            reasonCode: "FORBIDDEN",
            payload: { taskId: resolved.deniedTarget.task.id },
          });
        }
        return resolved.failure;
      }

      const { task, effectiveProject, role } = resolved.ctx;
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
      if (
        !readAuthz.allowed ||
        effectiveProject.deletedAt !== null ||
        task.deletedAt !== null
      ) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const writeAuthz = await evaluateProjectAuthz(
        repos,
        actor,
        effectiveProject,
        {
          resourceType: "task",
          resourceId: task.id,
          resourceVersion: task.version,
          action: "write",
          legacyAllowed: canWriteProjectTasks(role),
        },
      );
      if (!writeAuthz.allowed) {
        await appendOutbox(repos, {
          workspaceId: effectiveProject.workspaceId,
          projectId: effectiveProject.id,
          eventType: "task_recurrence.denied",
          action: "task_recurrence.delete",
          outcome: "denied",
          actor,
          targetType: "task",
          targetId: task.id,
          reasonCode: writeAuthz.deniedByDualEnforcement
            ? "ACCESSKIT_DUAL_DENY"
            : "FORBIDDEN",
          payload: {
            taskId: task.id,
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
      const recurrenceDeleteAuthz = await evaluateProjectAuthz(
        repos,
        actor,
        effectiveProject,
        {
          resourceType: "recurrence",
          resourceId: task.id,
          resourceVersion: task.version,
          action: "delete",
          legacyAllowed: canWriteProjectTasks(role),
        },
      );
      if (!recurrenceDeleteAuthz.allowed) {
        await appendOutbox(repos, {
          workspaceId: effectiveProject.workspaceId,
          projectId: effectiveProject.id,
          eventType: "task_recurrence.denied",
          action: "task_recurrence.delete",
          outcome: "denied",
          actor,
          targetType: "task",
          targetId: task.id,
          reasonCode: recurrenceDeleteAuthz.deniedByDualEnforcement
            ? "ACCESSKIT_DUAL_DENY"
            : "FORBIDDEN",
          payload: {
            taskId: task.id,
            ...(recurrenceDeleteAuthz.deniedByDualEnforcement
              ? {
                  accessKitReasonCode: recurrenceDeleteAuthz.reasonCode,
                  policyRevision: recurrenceDeleteAuthz.policyRevision,
                }
              : {}),
          },
        });
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      if (effectiveProject.archivedAt !== null) {
        return fail(409, "CONFLICT", "error.projectArchived");
      }

      const deleted = await repos.taskRecurrences.deleteByTaskId(task.id);
      if (deleted) {
        await appendOutbox(repos, {
          workspaceId: effectiveProject.workspaceId,
          projectId: effectiveProject.id,
          eventType: "task_recurrence.deleted",
          action: "task_recurrence.delete",
          outcome: "succeeded",
          actor,
          targetType: "task",
          targetId: task.id,
          reasonCode: null,
          payload: { taskId: task.id },
        });
      }

      return {
        ok: true,
        data: {
          contractVersion: CONTRACT_VERSION,
          deleted,
          taskId: task.id,
        },
      };
    });
  }

  return {
    triggerTaskRecurrenceOnCompleteInTx,
    getTaskRecurrence,
    upsertTaskRecurrence,
    deleteTaskRecurrence,
  };
}
