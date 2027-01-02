import {
  CONTRACT_VERSION,
  type CreateTaskDependencyRequest,
  type DeleteTaskDependencyResponse,
  type ProjectDependenciesResponse,
  type TaskDependenciesResponse,
  type TaskDependencyDto,
  type TaskDependencyResponse,
} from "@prood/contracts";
import {
  canReadProject,
  canWriteProjectTasks,
  canonicalizeIdempotencyPayload,
  formatIssueKey,
  isTaskCompleted,
  isValidEntityId,
  normalizeIdempotencyKey,
  wouldCreateDependencyCycle,
  type AuditActorContext,
  type ProjectId,
  type TaskDependencyId,
  type TaskPublicId,
  type WorkspaceId,
} from "@prood/domain";
import type {
  TaskDependencyRecord,
  TaskRecord,
  TransactionRepositories,
} from "../persistence.js";
import {
  resolveActorProjectRole,
  resolveTaskEffectiveProject,
} from "../work-helpers.js";
import {
  fail,
  IdempotencyRaceRollbackError,
  MAX_IDEMPOTENCY_RACE_RETRIES,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";

const DEPENDENCY_CREATE_OPERATION = "task.dependency.create";
const DEPENDENCY_DELETE_OPERATION = "task.dependency.delete";

export function createTaskDependencyUseCases(runtime: WorkRuntime) {
  const {
    deps,
    trackedUow,
    appendOutbox,
    resolveReadableProjectRefInTx,
    buildProjectTaskListInTx,
    loadTaskContextInTx,
    lockTaskChainInTx,
    resolveTaskRefInTx,
    evaluateProjectAuthz,
  } = runtime;

  async function hydrateDependencyDtosInTx(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    records: readonly TaskDependencyRecord[],
  ): Promise<TaskDependencyDto[]> {
    if (records.length === 0) {
      return [];
    }
    const taskIds = Array.from(
      new Set(records.flatMap((r) => [r.blockerTaskId, r.blockedTaskId])),
    );
    const taskMap = new Map<TaskPublicId, { task: TaskRecord; projectId: ProjectId }>();
    const issueKeys = await repos.issueKeys.findByTaskIds(taskIds);
    const projectNamespaceCache = new Map<ProjectId, boolean>();

    for (const tid of taskIds) {
      const task = await repos.tasks.findById(tid);
      if (!task || task.deletedAt !== null) {
        continue;
      }
      const effective = await resolveTaskEffectiveProject(repos, task);
      if (!effective) {
        continue;
      }
      const role = await resolveActorProjectRole(repos, actor.userId, effective.project);
      const depReadAuthz = await evaluateProjectAuthz(
        repos,
        actor,
        effective.project,
        {
          resourceType: "task",
          resourceId: task.id,
          resourceVersion: task.version,
          action: "read",
          legacyAllowed: canReadProject(role),
          entryPoint: "list",
        },
      );
      if (!depReadAuthz.allowed) {
        continue;
      }
      taskMap.set(tid, { task, projectId: effective.project.id });
    }

    const dtos: TaskDependencyDto[] = [];
    for (const rec of records) {
      const blockerInfo = taskMap.get(rec.blockerTaskId);
      const blockedInfo = taskMap.get(rec.blockedTaskId);
      // Strictly omit edges where either endpoint is deleted or unreadable by actor.
      if (!blockerInfo || !blockedInfo) {
        continue;
      }
      let showBlockerKey = projectNamespaceCache.get(blockerInfo.projectId);
      if (showBlockerKey === undefined) {
        showBlockerKey =
          (await repos.issueKeys.findNamespaceByProjectId(blockerInfo.projectId)) !==
          null;
        projectNamespaceCache.set(blockerInfo.projectId, showBlockerKey);
      }
      let showBlockedKey = projectNamespaceCache.get(blockedInfo.projectId);
      if (showBlockedKey === undefined) {
        showBlockedKey =
          (await repos.issueKeys.findNamespaceByProjectId(blockedInfo.projectId)) !==
          null;
        projectNamespaceCache.set(blockedInfo.projectId, showBlockedKey);
      }
      const blockerKeyView = showBlockerKey
        ? (issueKeys.get(rec.blockerTaskId) ?? null)
        : null;
      const blockedKeyView = showBlockedKey
        ? (issueKeys.get(rec.blockedTaskId) ?? null)
        : null;
      dtos.push({
        id: rec.id,
        workspaceId: rec.workspaceId,
        blockerTaskId: rec.blockerTaskId,
        blockedTaskId: rec.blockedTaskId,
        blockerCompleted: isTaskCompleted(blockerInfo.task),
        blockedCompleted: isTaskCompleted(blockedInfo.task),
        blockerTitle: blockerInfo.task.title,
        blockerIssueKey: blockerKeyView
          ? formatIssueKey(
              blockerKeyView.currentPrefix,
              blockerKeyView.issueNumber,
            )
          : null,
        blockedTitle: blockedInfo.task.title,
        blockedIssueKey: blockedKeyView
          ? formatIssueKey(
              blockedKeyView.currentPrefix,
              blockedKeyView.issueNumber,
            )
          : null,
        createdBy: rec.createdBy,
        createdAt: rec.createdAt,
      });
    }
    return dtos;
  }

  return {
    async listTaskDependencies(
      actor: AuditActorContext,
      taskRef: string,
      options?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<TaskDependenciesResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      const runRead = deps.uow.runReadOnly
        ? deps.uow.runReadOnly.bind(deps.uow)
        : deps.uow.run.bind(deps.uow);
      return runRead(async (repos) => {
        const resolved = await resolveTaskRefInTx<TaskDependenciesResponse>(
          repos,
          actor,
          taskRef,
          options,
        );
        if (!resolved.found) {
          return resolved.failure;
        }
        const { task, effectiveProject, role } = resolved.ctx;
        const taskReadAuthz = await evaluateProjectAuthz(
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
        if (!taskReadAuthz.allowed) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const raw = await repos.taskDependencies.listByTaskIds(task.workspaceId, [
          task.id,
        ]);
        const hydrated = await hydrateDependencyDtosInTx(repos, actor, raw);
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            taskId: task.id,
            blockers: hydrated.filter((d) => d.blockedTaskId === task.id),
            blocking: hydrated.filter((d) => d.blockerTaskId === task.id),
          },
        };
      });
    },

    async listProjectDependencies(
      actor: AuditActorContext,
      projectRef: string,
      options?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<ProjectDependenciesResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      const runRead = deps.uow.runReadOnly
        ? deps.uow.runReadOnly.bind(deps.uow)
        : deps.uow.run.bind(deps.uow);
      return runRead(async (repos) => {
        const resolved = await resolveReadableProjectRefInTx<ProjectDependenciesResponse>(
          repos,
          actor,
          projectRef,
          options,
        );
        if (!resolved.found) {
          return resolved.failure;
        }
        const { project } = resolved;
        const projectTasks = await buildProjectTaskListInTx(repos, project);
        const taskIds = projectTasks.tasks.map((t) => t.id);
        const raw = await repos.taskDependencies.listByTaskIds(
          project.workspaceId,
          taskIds,
        );
        const hydrated = await hydrateDependencyDtosInTx(repos, actor, raw);
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            projectId: project.id,
            dependencies: hydrated,
          },
        };
      });
    },

    async createTaskDependency(
      actor: AuditActorContext,
      taskRef: string,
      input: CreateTaskDependencyRequest,
      options?: { workspaceId?: WorkspaceId; idempotencyKey?: string | null },
    ): Promise<WorkUseCaseResult<TaskDependencyResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (
        !input ||
        typeof input !== "object" ||
        (input.type !== "blocks" && input.type !== "blocked_by") ||
        typeof input.targetTaskId !== "string" ||
        !isValidEntityId("tsk", input.targetTaskId)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.expectedVersion !== undefined &&
        (!Number.isSafeInteger(input.expectedVersion) ||
          input.expectedVersion < 1)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      let idempotencyKey: string | null = null;
      if (
        options?.idempotencyKey !== undefined &&
        options.idempotencyKey !== null &&
        options.idempotencyKey !== ""
      ) {
        idempotencyKey = normalizeIdempotencyKey(options.idempotencyKey);
        if (!idempotencyKey) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }

      for (let attempt = 0; attempt < MAX_IDEMPOTENCY_RACE_RETRIES + 1; attempt += 1) {
        try {
          return await trackedUow.run(async (repos) => {
            const resolvedAnchor = await resolveTaskRefInTx<TaskDependencyResponse>(
              repos,
              actor,
              taskRef,
              options,
            );
            if (!resolvedAnchor.found) {
              return resolvedAnchor.failure;
            }
            const {
              task: anchorTask,
              effectiveProject: anchorProject,
              role: anchorRole,
            } = resolvedAnchor.ctx;

            const anchorReadAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              anchorProject,
              {
                resourceType: "task",
                resourceId: anchorTask.id,
                resourceVersion: anchorTask.version,
                action: "read",
                legacyAllowed: canReadProject(anchorRole),
              },
            );
            if (!anchorReadAuthz.allowed) {
              await appendOutbox(repos, {
                workspaceId: anchorProject.workspaceId, projectId: anchorProject.id,
                eventType: "task.read.denied", action: "task.read", outcome: "denied",
                actor, targetType: "task", targetId: anchorTask.id,
                reasonCode: anchorReadAuthz.deniedByDualEnforcement ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN",
                payload: { projectId: anchorProject.id },
              });
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            const anchorWriteAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              anchorProject,
              {
                resourceType: "task",
                resourceId: anchorTask.id,
                resourceVersion: anchorTask.version,
                action: "write",
                legacyAllowed: canWriteProjectTasks(anchorRole),
              },
            );
            if (!anchorWriteAuthz.allowed) {
              await appendOutbox(repos, {
                workspaceId: anchorProject.workspaceId,
                projectId: anchorProject.id,
                eventType: "task.dependency.create.denied",
                action: "task.dependency.create",
                outcome: "denied",
                actor,
                targetType: "task",
                targetId: anchorTask.id,
                reasonCode: anchorWriteAuthz.deniedByDualEnforcement
                  ? "ACCESSKIT_DUAL_DENY"
                  : "FORBIDDEN",
                payload: {
                  taskId: anchorTask.id,
                  projectId: anchorProject.id,
                  ...(anchorWriteAuthz.deniedByDualEnforcement
                    ? {
                        accessKitReasonCode: anchorWriteAuthz.reasonCode,
                        policyRevision: anchorWriteAuthz.policyRevision,
                      }
                    : {}),
                },
              });
              return fail(403, "FORBIDDEN", "error.forbidden");
            }

            if (anchorTask.id === input.targetTaskId) {
              return fail(400, "VALIDATION_ERROR", "error.selfDependency");
            }

            // Load and authorize target task strictly within the same workspace.
            // Unreadable, deleted, or cross-workspace targets MUST return 404.
            const targetCtx = await loadTaskContextInTx(
              repos,
              actor,
              input.targetTaskId,
            );
            const targetReadAuthz =
              targetCtx && targetCtx.task.workspaceId === anchorTask.workspaceId
                ? await evaluateProjectAuthz(
                    repos,
                    actor,
                    targetCtx.effectiveProject,
                    {
                      resourceType: "task",
                      resourceId: targetCtx.task.id,
                      resourceVersion: targetCtx.task.version,
                      action: "read",
                      legacyAllowed: canReadProject(targetCtx.role),
                    },
                  )
                : null;
            if (!targetCtx || !targetReadAuthz?.allowed) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            // Serialize workspace dependency graph mutations with a transaction-scoped
            // advisory lock on PostgreSQL (compatible with FK KEY SHARE locks on
            // `workspaces`, avoiding deadlocks with concurrent task creation; SQLite
            // already serializes write TXs) so concurrent cycle-forming writes cannot
            // both pass cycle detection.
            await repos.taskDependencies.lockWorkspaceGraph?.(
              anchorProject.workspaceId,
            );

            // Lock both endpoint task chains in deterministic ID order and reauthorize
            // against live effective projects so a concurrent move to a private project
            // cannot bypass access checks on PostgreSQL.
            const [firstId, secondId] =
              anchorTask.id < targetCtx.task.id
                ? [anchorTask.id, targetCtx.task.id]
                : [targetCtx.task.id, anchorTask.id];
            const firstLocked = await lockTaskChainInTx(repos, firstId);
            const secondLocked = await lockTaskChainInTx(repos, secondId);
            const lockedAnchor =
              firstId === anchorTask.id ? firstLocked : secondLocked;
            const lockedTarget =
              firstId === anchorTask.id ? secondLocked : firstLocked;
            if (
              !lockedAnchor ||
              !lockedTarget ||
              lockedAnchor.task.deletedAt !== null ||
              lockedTarget.task.deletedAt !== null ||
              lockedAnchor.task.workspaceId !== anchorProject.workspaceId ||
              lockedTarget.task.workspaceId !== anchorProject.workspaceId
            ) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            const freshAnchor = lockedAnchor.task;
            const liveAnchorProject = lockedAnchor.project;
            const liveTargetProject = lockedTarget.project;

            const freshAnchorRole = await resolveActorProjectRole(
              repos,
              actor.userId,
              liveAnchorProject,
            );
            const freshAnchorReadAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              liveAnchorProject,
              {
                resourceType: "task",
                resourceId: freshAnchor.id,
                resourceVersion: freshAnchor.version,
                action: "read",
                legacyAllowed: canReadProject(freshAnchorRole),
              },
            );
            if (!freshAnchorReadAuthz.allowed) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            const freshAnchorWriteAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              liveAnchorProject,
              {
                resourceType: "task",
                resourceId: freshAnchor.id,
                resourceVersion: freshAnchor.version,
                action: "write",
                legacyAllowed: canWriteProjectTasks(freshAnchorRole),
              },
            );
            if (!freshAnchorWriteAuthz.allowed) {
              await appendOutbox(repos, {
                workspaceId: liveAnchorProject.workspaceId,
                projectId: liveAnchorProject.id,
                eventType: "task.dependency.create.denied",
                action: "task.dependency.create",
                outcome: "denied",
                actor,
                targetType: "task",
                targetId: freshAnchor.id,
                reasonCode: freshAnchorWriteAuthz.deniedByDualEnforcement
                  ? "ACCESSKIT_DUAL_DENY"
                  : "FORBIDDEN",
                payload: {
                  taskId: freshAnchor.id,
                  projectId: liveAnchorProject.id,
                  ...(freshAnchorWriteAuthz.deniedByDualEnforcement
                    ? {
                        accessKitReasonCode: freshAnchorWriteAuthz.reasonCode,
                        policyRevision: freshAnchorWriteAuthz.policyRevision,
                      }
                    : {}),
                },
              });
              return fail(403, "FORBIDDEN", "error.forbidden");
            }

            const freshTargetRole = await resolveActorProjectRole(
              repos,
              actor.userId,
              liveTargetProject,
            );
            const freshTargetReadAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              liveTargetProject,
              {
                resourceType: "task",
                resourceId: lockedTarget.task.id,
                resourceVersion: lockedTarget.task.version,
                action: "read",
                legacyAllowed: canReadProject(freshTargetRole),
              },
            );
            if (!freshTargetReadAuthz.allowed) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            const blockerTaskId =
              input.type === "blocks" ? freshAnchor.id : lockedTarget.task.id;
            const blockedTaskId =
              input.type === "blocks" ? lockedTarget.task.id : freshAnchor.id;

            const fingerprint =
              idempotencyKey !== null
                ? canonicalizeIdempotencyPayload({
                    workspaceId: liveAnchorProject.workspaceId,
                    anchorTaskId: freshAnchor.id,
                    targetTaskId: lockedTarget.task.id,
                    type: input.type,
                  })
                : null;

            if (idempotencyKey !== null && actor.userId !== null) {
              const existingKey = await repos.idempotency.findByKey(
                actor.userId,
                DEPENDENCY_CREATE_OPERATION,
                idempotencyKey,
              );
              if (existingKey) {
                if (existingKey.requestFingerprint !== fingerprint) {
                  return fail(409, "CONFLICT", "error.idempotencyConflict");
                }
                const replayed = await repos.taskDependencies.findById(
                  existingKey.targetId as TaskDependencyId,
                );
                if (!replayed) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                const [dto] = await hydrateDependencyDtosInTx(repos, actor, [
                  replayed,
                ]);
                if (!dto) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                return {
                  ok: true,
                  data: {
                    contractVersion: CONTRACT_VERSION,
                    dependency: dto,
                    idempotentReplay: true,
                  },
                };
              }
            }

            if (input.expectedVersion === undefined) return fail(400, "VALIDATION_ERROR", "error.validation");
            if (freshAnchor.version !== input.expectedVersion) {
              return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
                currentVersion: freshAnchor.version,
              });
            }

            const existingPair = await repos.taskDependencies.findByPair(
              blockerTaskId,
              blockedTaskId,
            );
            if (existingPair) {
              return fail(409, "CONFLICT", "error.dependencyExists");
            }

            const activeEdges = await repos.taskDependencies.listActiveByWorkspace(
              anchorProject.workspaceId,
            );
            if (
              wouldCreateDependencyCycle(activeEdges, blockerTaskId, blockedTaskId)
            ) {
              return fail(409, "CONFLICT", "error.dependencyCycle");
            }

            const nowIso = deps.clock.now().toISOString();
            const depId = deps.idGenerator.next("dep");
            const created = await repos.taskDependencies.create({
              id: depId,
              workspaceId: anchorProject.workspaceId,
              blockerTaskId,
              blockedTaskId,
              createdBy: actor.userId,
              createdAt: nowIso,
            });

            if (
              idempotencyKey !== null &&
              actor.userId !== null &&
              fingerprint !== null
            ) {
              const inserted = await repos.idempotency.createIfAbsent({
                actorUserId: actor.userId,
                operation: DEPENDENCY_CREATE_OPERATION,
                idempotencyKey,
                requestFingerprint: fingerprint,
                workspaceId: liveAnchorProject.workspaceId,
                projectId: liveAnchorProject.id,
                targetType: "task_dependency",
                targetId: created.id,
                responseJson: JSON.stringify({ dependencyId: created.id }),
                createdAt: nowIso,
              });
              if (!inserted) {
                throw new IdempotencyRaceRollbackError();
              }
            }

            await appendOutbox(repos, {
              workspaceId: liveAnchorProject.workspaceId,
              projectId: liveAnchorProject.id,
              eventType: "task.dependency.created",
              action: "task.dependency.create",
              outcome: "succeeded",
              actor,
              targetType: "task_dependency",
              targetId: created.id,
              reasonCode: null,
              payload: {
                dependencyId: created.id,
                blockerTaskId,
                blockedTaskId,
                projectId: liveAnchorProject.id,
                targetProjectId: liveTargetProject.id,
              },
            });

            const [dto] = await hydrateDependencyDtosInTx(repos, actor, [created]);
            return {
              ok: true,
              data: {
                contractVersion: CONTRACT_VERSION,
                dependency: dto ?? {
                  id: created.id,
                  workspaceId: created.workspaceId,
                  blockerTaskId: created.blockerTaskId,
                  blockedTaskId: created.blockedTaskId,
                  createdBy: created.createdBy,
                  createdAt: created.createdAt,
                },
                ...(idempotencyKey !== null ? { idempotentReplay: false } : {}),
              },
            };
          });
        } catch (error) {
          if (
            error instanceof IdempotencyRaceRollbackError &&
            attempt < MAX_IDEMPOTENCY_RACE_RETRIES
          ) {
            continue;
          }
          throw error;
        }
      }

      return fail(409, "CONFLICT", "error.idempotencyConflict");
    },

    async deleteTaskDependency(
      actor: AuditActorContext,
      taskRef: string,
      dependencyIdRaw: string,
      options?: { workspaceId?: WorkspaceId; expectedVersion?: number; idempotencyKey?: string | null },
    ): Promise<WorkUseCaseResult<DeleteTaskDependencyResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("dep", dependencyIdRaw)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const dependencyId = dependencyIdRaw as TaskDependencyId;

      let idempotencyKey: string | null = null;
      if (
        options?.idempotencyKey !== undefined &&
        options.idempotencyKey !== null &&
        options.idempotencyKey !== ""
      ) {
        idempotencyKey = normalizeIdempotencyKey(options.idempotencyKey);
        if (!idempotencyKey) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }

      for (let attempt = 0; attempt < MAX_IDEMPOTENCY_RACE_RETRIES + 1; attempt += 1) {
        try {
          return await trackedUow.run(async (repos) => {
            const resolvedAnchor = await resolveTaskRefInTx<DeleteTaskDependencyResponse>(
              repos,
              actor,
              taskRef,
              options,
            );
            if (!resolvedAnchor.found) {
              return resolvedAnchor.failure;
            }
            const {
              task: anchorTask,
              effectiveProject: anchorProject,
              role: anchorRole,
            } = resolvedAnchor.ctx;

            const delAnchorReadAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              anchorProject,
              {
                resourceType: "task",
                resourceId: anchorTask.id,
                resourceVersion: anchorTask.version,
                action: "read",
                legacyAllowed: canReadProject(anchorRole),
              },
            );
            if (!delAnchorReadAuthz.allowed) {
              await appendOutbox(repos, {
                workspaceId: anchorProject.workspaceId, projectId: anchorProject.id,
                eventType: "task.read.denied", action: "task.read", outcome: "denied",
                actor, targetType: "task", targetId: anchorTask.id,
                reasonCode: delAnchorReadAuthz.deniedByDualEnforcement ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN",
                payload: { projectId: anchorProject.id },
              });
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            const delAnchorWriteAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              anchorProject,
              {
                resourceType: "task",
                resourceId: anchorTask.id,
                resourceVersion: anchorTask.version,
                action: "write",
                legacyAllowed: canWriteProjectTasks(anchorRole),
              },
            );
            if (!delAnchorWriteAuthz.allowed) {
              await appendOutbox(repos, {
                workspaceId: anchorProject.workspaceId,
                projectId: anchorProject.id,
                eventType: "task.dependency.delete.denied",
                action: "task.dependency.delete",
                outcome: "denied",
                actor,
                targetType: "task_dependency",
                targetId: dependencyId,
                reasonCode: delAnchorWriteAuthz.deniedByDualEnforcement
                  ? "ACCESSKIT_DUAL_DENY"
                  : "FORBIDDEN",
                payload: {
                  taskId: anchorTask.id,
                  dependencyId,
                  projectId: anchorProject.id,
                  ...(delAnchorWriteAuthz.deniedByDualEnforcement
                    ? {
                        accessKitReasonCode: delAnchorWriteAuthz.reasonCode,
                        policyRevision: delAnchorWriteAuthz.policyRevision,
                      }
                    : {}),
                },
              });
              return fail(403, "FORBIDDEN", "error.forbidden");
            }

            // Serialize overlapping dependency mutations in the same workspace
            // with a transaction-scoped graph lock (compatible with FK KEY SHARE
            // checks on `workspaces`) before reading idempotency state or mutating
            // task_dependencies.
            await repos.taskDependencies.lockWorkspaceGraph?.(
              anchorProject.workspaceId,
            );

            const version = options?.expectedVersion;
            const validVersion = version !== undefined && Number.isSafeInteger(version) && version > 0;
            const fingerprint =
              idempotencyKey !== null && validVersion
                ? canonicalizeIdempotencyPayload({
                    workspaceId: anchorProject.workspaceId,
                    anchorTaskId: anchorTask.id,
                    dependencyId,
                    expectedVersion: version,
                  })
                : null;

            if (idempotencyKey !== null && actor.userId !== null) {
              const existingKey = await repos.idempotency.findByKey(
                actor.userId,
                DEPENDENCY_DELETE_OPERATION,
                idempotencyKey,
              );
              if (existingKey) {
                if (!validVersion) {
                  return fail(400, "VALIDATION_ERROR", "error.validation");
                }
                if (existingKey.requestFingerprint !== fingerprint) {
                  return fail(409, "CONFLICT", "error.idempotencyConflict");
                }
                return {
                  ok: true,
                  data: {
                    contractVersion: CONTRACT_VERSION,
                    deletedDependencyId: dependencyId,
                    idempotentReplay: true,
                  },
                };
              }
            }

            const existing = await repos.taskDependencies.findById(dependencyId);
            if (
              !existing ||
              existing.workspaceId !== anchorTask.workspaceId ||
              (existing.blockerTaskId !== anchorTask.id &&
                existing.blockedTaskId !== anchorTask.id)
            ) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            // Lock both endpoint task chains in deterministic ID order and reauthorize
            // against live effective projects before deleting.
            const otherTaskId =
              existing.blockerTaskId === anchorTask.id
                ? existing.blockedTaskId
                : existing.blockerTaskId;
            const [firstDelId, secondDelId] =
              anchorTask.id < otherTaskId
                ? [anchorTask.id, otherTaskId]
                : [otherTaskId, anchorTask.id];
            const firstDelLocked = await lockTaskChainInTx(repos, firstDelId);
            const secondDelLocked = await lockTaskChainInTx(repos, secondDelId);
            const lockedDelAnchor =
              firstDelId === anchorTask.id ? firstDelLocked : secondDelLocked;
            const lockedDelOther =
              firstDelId === anchorTask.id ? secondDelLocked : firstDelLocked;
            if (
              !lockedDelAnchor ||
              !lockedDelOther ||
              lockedDelAnchor.task.deletedAt !== null ||
              lockedDelOther.task.deletedAt !== null ||
              lockedDelAnchor.task.workspaceId !== anchorProject.workspaceId ||
              lockedDelOther.task.workspaceId !== anchorProject.workspaceId
            ) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            const freshDelAnchorRole = await resolveActorProjectRole(
              repos,
              actor.userId,
              lockedDelAnchor.project,
            );
            const freshDelAnchorReadAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              lockedDelAnchor.project,
              {
                resourceType: "task",
                resourceId: lockedDelAnchor.task.id,
                resourceVersion: lockedDelAnchor.task.version,
                action: "read",
                legacyAllowed: canReadProject(freshDelAnchorRole),
              },
            );
            if (!freshDelAnchorReadAuthz.allowed) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            const freshDelAnchorWriteAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              lockedDelAnchor.project,
              {
                resourceType: "task",
                resourceId: lockedDelAnchor.task.id,
                resourceVersion: lockedDelAnchor.task.version,
                action: "write",
                legacyAllowed: canWriteProjectTasks(freshDelAnchorRole),
              },
            );
            if (!freshDelAnchorWriteAuthz.allowed) {
              await appendOutbox(repos, {
                workspaceId: lockedDelAnchor.project.workspaceId,
                projectId: lockedDelAnchor.project.id,
                eventType: "task.dependency.delete.denied",
                action: "task.dependency.delete",
                outcome: "denied",
                actor,
                targetType: "task_dependency",
                targetId: dependencyId,
                reasonCode: freshDelAnchorWriteAuthz.deniedByDualEnforcement
                  ? "ACCESSKIT_DUAL_DENY"
                  : "FORBIDDEN",
                payload: {
                  taskId: lockedDelAnchor.task.id,
                  dependencyId,
                  projectId: lockedDelAnchor.project.id,
                  ...(freshDelAnchorWriteAuthz.deniedByDualEnforcement
                    ? {
                        accessKitReasonCode: freshDelAnchorWriteAuthz.reasonCode,
                        policyRevision: freshDelAnchorWriteAuthz.policyRevision,
                      }
                    : {}),
                },
              });
              return fail(403, "FORBIDDEN", "error.forbidden");
            }
            const freshDelOtherRole = await resolveActorProjectRole(
              repos,
              actor.userId,
              lockedDelOther.project,
            );
            const freshDelOtherReadAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              lockedDelOther.project,
              {
                resourceType: "task",
                resourceId: lockedDelOther.task.id,
                resourceVersion: lockedDelOther.task.version,
                action: "read",
                legacyAllowed: canReadProject(freshDelOtherRole),
              },
            );
            if (!freshDelOtherReadAuthz.allowed) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            const liveDelAnchorProject = lockedDelAnchor.project;
            const liveDelOtherProject = lockedDelOther.project;

            // The immutable edge ID distinguishes replacements. Check the task the caller read.
            if (!validVersion) {
              return fail(400, "VALIDATION_ERROR", "error.validation");
            }
            if (lockedDelAnchor.task.version !== version) {
              return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
                currentVersion: lockedDelAnchor.task.version,
              });
            }
            const deleted = await repos.taskDependencies.delete(dependencyId);
            if (!deleted) {
              if (idempotencyKey !== null && actor.userId !== null) {
                const racedKey = await repos.idempotency.findByKey(
                  actor.userId,
                  DEPENDENCY_DELETE_OPERATION,
                  idempotencyKey,
                );
                if (racedKey) {
                  if (racedKey.requestFingerprint !== fingerprint) {
                    return fail(409, "CONFLICT", "error.idempotencyConflict");
                  }
                  return {
                    ok: true,
                    data: {
                      contractVersion: CONTRACT_VERSION,
                      deletedDependencyId: dependencyId,
                      idempotentReplay: true,
                    },
                  };
                }
              }
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            const nowIso = deps.clock.now().toISOString();
            if (
              idempotencyKey !== null &&
              actor.userId !== null &&
              fingerprint !== null
            ) {
              const inserted = await repos.idempotency.createIfAbsent({
                actorUserId: actor.userId,
                operation: DEPENDENCY_DELETE_OPERATION,
                idempotencyKey,
                requestFingerprint: fingerprint,
                workspaceId: liveDelAnchorProject.workspaceId,
                projectId: liveDelAnchorProject.id,
                targetType: "task_dependency",
                targetId: dependencyId,
                responseJson: JSON.stringify({ deletedDependencyId: dependencyId }),
                createdAt: nowIso,
              });
              if (!inserted) {
                throw new IdempotencyRaceRollbackError();
              }
            }

            await appendOutbox(repos, {
              workspaceId: liveDelAnchorProject.workspaceId,
              projectId: liveDelAnchorProject.id,
              eventType: "task.dependency.deleted",
              action: "task.dependency.delete",
              outcome: "succeeded",
              actor,
              targetType: "task_dependency",
              targetId: dependencyId,
              reasonCode: null,
              payload: {
                dependencyId,
                blockerTaskId: existing.blockerTaskId,
                blockedTaskId: existing.blockedTaskId,
                projectId: liveDelAnchorProject.id,
                targetProjectId: liveDelOtherProject.id,
              },
            });

            return {
              ok: true,
              data: {
                contractVersion: CONTRACT_VERSION,
                deletedDependencyId: dependencyId,
                ...(idempotencyKey !== null ? { idempotentReplay: false } : {}),
              },
            };
          });
        } catch (error) {
          if (
            error instanceof IdempotencyRaceRollbackError &&
            attempt < MAX_IDEMPOTENCY_RACE_RETRIES
          ) {
            continue;
          }
          throw error;
        }
      }

      return fail(409, "CONFLICT", "error.idempotencyConflict");
    },
  };
}
