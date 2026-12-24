import {
  CONTRACT_VERSION,
  type StartTaskRequest,
  type StartTaskResponse,
} from "@prood/contracts";
import {
  canReadProject,
  canWriteProjectTasks,
  formatIssueKey,
  isValidEntityId,
  planTaskStartTransition,
  type AuditActorContext,
  type WorkspaceId,
} from "@prood/domain";
import {
  hydrateTasksCustomFieldsInTx,
  resolveAssigneeDisplayNames,
  toTaskDto,
} from "../work-helpers.js";
import {
  fail,
  isPlainObject,
  MAX_START_LOCK_RETRIES,
  StartLockOrderRetryError,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";
import { notifyTaskTransitionInTx } from "./task-followers-use-cases.js";

export function createTaskStartUseCase(runtime: WorkRuntime) {
  const {
    deps,
    trackedUow,
    appendOutbox,
    loadTaskContextInTx,
    resolveTaskRefInTx,
    evaluateProjectAuthz,
  } = runtime;

  return {
    async startTask(
      actor: AuditActorContext,
      taskRef: string,
      input: StartTaskRequest & Record<string, unknown> = {},
      options?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<StartTaskResponse>> {
      if (actor.channel === "automation") {
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (input.reopen !== undefined && typeof input.reopen !== "boolean") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        options?.workspaceId !== undefined &&
        !isValidEntityId("wks", options.workspaceId)
      ) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (!actor.userId) {
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      const actorUserId = actor.userId;
      const reopen = input.reopen === true;

      for (let attempt = 0; attempt < MAX_START_LOCK_RETRIES; attempt += 1) {
        try {
          return await trackedUow.run(async (repos) => {
            const discovered = await resolveTaskRefInTx<StartTaskResponse>(
              repos,
              actor,
              taskRef,
              {
                ...(options?.workspaceId !== undefined
                  ? { workspaceId: options.workspaceId }
                  : {}),
                lockForWrite: false,
              },
            );
            if (!discovered.found) {
              if (discovered.deniedTarget) {
                await appendOutbox(repos, {
                  workspaceId:
                    discovered.deniedTarget.effectiveProject.workspaceId,
                  projectId: discovered.deniedTarget.effectiveProject.id,
                  eventType: "task.start.denied",
                  action: "task.start",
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
            const discoveredReadAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              discovered.ctx.effectiveProject,
              {
                resourceType: "task",
                resourceId: discovered.ctx.task.id,
                resourceVersion: discovered.ctx.task.version,
                action: "read",
                legacyAllowed: canReadProject(discovered.ctx.role),
              },
            );
            if (!discoveredReadAuthz.allowed) {
              await appendOutbox(repos, {
                workspaceId: discovered.ctx.effectiveProject.workspaceId,
                projectId: discovered.ctx.effectiveProject.id,
                eventType: "task.start.denied",
                action: "task.start",
                outcome: "denied",
                actor,
                targetType: "task",
                targetId: discovered.ctx.task.id,
                reasonCode: discoveredReadAuthz.deniedByDualEnforcement
                  ? "ACCESSKIT_DUAL_DENY"
                  : "FORBIDDEN",
                payload: {
                  taskId: discovered.ctx.task.id,
                  projectId: discovered.ctx.effectiveProject.id,
                  ...(discoveredReadAuthz.deniedByDualEnforcement
                    ? {
                        accessKitReasonCode: discoveredReadAuthz.reasonCode,
                        policyRevision: discoveredReadAuthz.policyRevision,
                      }
                    : {}),
                },
              });
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            // Lock the effective project BEFORE locking the task chain to maintain
            // a global project -> task lock order matching status rename/delete.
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

            const lockedReadAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              locked.effectiveProject,
              {
                resourceType: "task",
                resourceId: locked.task.id,
                resourceVersion: locked.task.version,
                action: "read",
                legacyAllowed: canReadProject(locked.role),
              },
            );
            if (!lockedReadAuthz.allowed) {
              await appendOutbox(repos, {
                workspaceId: locked.effectiveProject.workspaceId,
                projectId: locked.effectiveProject.id,
                eventType: "task.start.denied",
                action: "task.start",
                outcome: "denied",
                actor,
                targetType: "task",
                targetId: locked.task.id,
                reasonCode: lockedReadAuthz.deniedByDualEnforcement
                  ? "ACCESSKIT_DUAL_DENY"
                  : "FORBIDDEN",
                payload: {
                  taskId: locked.task.id,
                  projectId: locked.effectiveProject.id,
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
            const lockedWriteAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              locked.effectiveProject,
              {
                resourceType: "task",
                resourceId: locked.task.id,
                resourceVersion: locked.task.version,
                action: "write",
                legacyAllowed: canWriteProjectTasks(locked.role),
              },
            );
            if (!lockedWriteAuthz.allowed) {
              await appendOutbox(repos, {
                workspaceId: locked.effectiveProject.workspaceId,
                projectId: locked.effectiveProject.id,
                eventType: "task.start.denied",
                action: "task.start",
                outcome: "denied",
                actor,
                targetType: "task",
                targetId: locked.task.id,
                reasonCode: lockedWriteAuthz.deniedByDualEnforcement
                  ? "ACCESSKIT_DUAL_DENY"
                  : "FORBIDDEN",
                payload: {
                  taskId: locked.task.id,
                  projectId: locked.effectiveProject.id,
                  ...(lockedWriteAuthz.deniedByDualEnforcement
                    ? {
                        accessKitReasonCode: lockedWriteAuthz.reasonCode,
                        policyRevision: lockedWriteAuthz.policyRevision,
                      }
                    : {}),
                },
              });
              return fail(403, "FORBIDDEN", "error.forbidden");
            }

            const [projectStatuses, activeNamespace, issueKey] =
              await Promise.all([
                repos.statuses.listByProject(locked.effectiveProject.id),
                repos.issueKeys.findNamespaceByProjectId(
                  locked.effectiveProject.id,
                ),
                repos.issueKeys.findByTaskId(locked.task.id),
              ]);

            const transition = planTaskStartTransition({
              actorUserId,
              currentAssigneeId: locked.task.assigneeId,
              currentStatusId: locked.task.statusId,
              currentCompletedAt: locked.task.completedAt,
              projectStatuses,
              configuredStartStatusId: activeNamespace?.startStatusId ?? null,
              reopen,
            });

            if (!transition.ok) {
              if (transition.reason === "ALREADY_ASSIGNED") {
                await appendOutbox(repos, {
                  workspaceId: locked.effectiveProject.workspaceId,
                  projectId: locked.effectiveProject.id,
                  eventType: "task.start.denied",
                  action: "task.start",
                  outcome: "denied",
                  actor,
                  targetType: "task",
                  targetId: locked.task.id,
                  reasonCode: "ALREADY_ASSIGNED",
                  payload: {
                    taskId: locked.task.id,
                    projectId: locked.effectiveProject.id,
                    currentAssigneeId: locked.task.assigneeId,
                  },
                });
                return fail(409, "CONFLICT", "error.taskAlreadyAssigned");
              }

              await appendOutbox(repos, {
                workspaceId: locked.effectiveProject.workspaceId,
                projectId: locked.effectiveProject.id,
                eventType: "task.start.denied",
                action: "task.start",
                outcome: "denied",
                actor,
                targetType: "task",
                targetId: locked.task.id,
                reasonCode: "TASK_COMPLETED",
                payload: {
                  taskId: locked.task.id,
                  projectId: locked.effectiveProject.id,
                  statusId: locked.task.statusId,
                  completedAt: locked.task.completedAt,
                },
              });
              return fail(409, "CONFLICT", "error.taskCompletedReopenRequired");
            }

            if (!transition.changed) {
              const [assigneeNames, approvalStatuses, customFieldsByTaskId] =
                await Promise.all([
                  resolveAssigneeDisplayNames(repos, [locked.task]),
                  repos.taskApprovals.latestStatusByTaskIds(
                    locked.task.workspaceId,
                    [locked.task.id],
                  ),
                  hydrateTasksCustomFieldsInTx(repos, [
                    {
                      id: locked.task.id,
                      effectiveProjectId: locked.effectiveProject.id,
                    },
                  ]),
                ]);
              const taskDto = toTaskDto(
                locked.task,
                locked.effectiveProject.id,
                issueKey,
                activeNamespace !== null,
                locked.task.assigneeId
                  ? (assigneeNames.get(locked.task.assigneeId) ?? null)
                  : undefined,
                approvalStatuses.get(locked.task.id),
                customFieldsByTaskId.get(locked.task.id),
              );
              return {
                ok: true,
                data: {
                  contractVersion: CONTRACT_VERSION,
                  task: taskDto,
                  branchName: taskDto.branchName,
                  changed: false,
                },
              };
            }

            const nowIso = deps.clock.now().toISOString();
            const updated = await repos.tasks.update(locked.task.id, {
              assigneeId: transition.nextAssigneeId,
              statusId: transition.nextStatusId,
              completedAt: transition.nextCompletedAt,
              updatedAt: nowIso,
            });
            if (!updated) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            const [assigneeNames, approvalStatuses, customFieldsByTaskId] =
              await Promise.all([
                resolveAssigneeDisplayNames(repos, [updated]),
                repos.taskApprovals.latestStatusByTaskIds(updated.workspaceId, [
                  updated.id,
                ]),
                hydrateTasksCustomFieldsInTx(repos, [
                  {
                    id: updated.id,
                    effectiveProjectId: locked.effectiveProject.id,
                  },
                ]),
              ]);
            const taskDto = toTaskDto(
              updated,
              locked.effectiveProject.id,
              issueKey,
              activeNamespace !== null,
              updated.assigneeId
                ? (assigneeNames.get(updated.assigneeId) ?? null)
                : undefined,
              approvalStatuses.get(updated.id),
              customFieldsByTaskId.get(updated.id),
            );

            const startOutboxEvent = await appendOutbox(repos, {
              workspaceId: locked.effectiveProject.workspaceId,
              projectId: locked.effectiveProject.id,
              eventType: "task.started",
              action: "task.start",
              outcome: "succeeded",
              actor,
              targetType: "task",
              targetId: updated.id,
              reasonCode: null,
              payload: {
                taskId: updated.id,
                taskVersion: updated.version,
                before: {
                  completedAt: locked.task.completedAt,
                  statusId: locked.task.statusId,
                  assigneeId: locked.task.assigneeId,
                },
                after: {
                  completedAt: updated.completedAt,
                  statusId: updated.statusId,
                  assigneeId: updated.assigneeId,
                },
                projectId: locked.effectiveProject.id,
                issueKey: taskDto.issueKey,
                branchName: taskDto.branchName,
                previousAssigneeId: locked.task.assigneeId,
                assigneeId: updated.assigneeId,
                previousStatusId: locked.task.statusId,
                statusId: updated.statusId,
                reopened: transition.reopened,
              },
            });
            const nextStatusRecord = updated.statusId
              ? await repos.statuses.findById(updated.statusId)
              : null;
            await notifyTaskTransitionInTx(repos, deps, {
              workspaceId: locked.effectiveProject.workspaceId,
              project: locked.effectiveProject,
              before: locked.task,
              after: updated,
              wasCompleted: locked.task.completedAt !== null,
              isNowCompleted: updated.completedAt !== null,
              nextStatusName: nextStatusRecord?.name ?? null,
              actor,
              sourceEventId: startOutboxEvent.eventId,
              nowIso,
              entryPoint: "api",
              appendOutbox,
            });

            return {
              ok: true,
              data: {
                contractVersion: CONTRACT_VERSION,
                task: taskDto,
                branchName: taskDto.branchName,
                changed: true,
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

      throw new Error("Task start lock-order retry budget exceeded");
    },
  };
}
