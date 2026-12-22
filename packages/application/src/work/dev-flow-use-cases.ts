import {
  CONTRACT_VERSION,
  type CompleteProjectCycleRequest,
  type CompleteProjectCycleResponse,
  type CreateProjectCycleRequest,
  type DecideTriageRequest,
  type DecideTriageResponse,
  type DeleteProjectCycleResponse,
  type DeleteProjectGithubWebhookResponse,
  type FindSimilarTasksRequest,
  type GithubWebhookDeliveryDto,
  type GithubWebhookDeliveryListResponse,
  type GithubWebhookReceiveResponse,
  type ProjectCycleDto,
  type ProjectCycleListResponse,
  type ProjectCycleResponse,
  type ProjectGithubWebhookDto,
  type ProjectGithubWebhookResponse,
  type SimilarTaskItemDto,
  type SimilarTasksResponse,
  type TaskDto,
  type TaskGithubLinkDto,
  type TaskGithubLinkListResponse,
  type TriageListResponse,
  type UpdateProjectCycleRequest,
  type UpsertProjectGithubWebhookRequest,
} from "@prood/contracts";
import {
  buildGithubSecretHint,
  canManageProject,
  canReadProject,
  canWriteProjectTasks,
  computeCycleProgress,
  computeSha256Hex,
  DEFAULT_WORKSPACE_TIMEZONE,
  extractIssueKeyCandidates,
  formatDateInTimezone,
  formatIssueKey,
  GITHUB_DELIVERY_ID_PATTERN,
  isSafeHttpsUrl,
  isTriageDecision,
  isTaskCompleted,
  isValidEntityId,
  isValidIsoDate,
  MAX_CYCLE_DESCRIPTION_LENGTH,
  MAX_CYCLES_PER_PROJECT,
  MAX_GITHUB_WEBHOOK_BODY_BYTES,
  MAX_GITHUB_WEBHOOK_MATCHED_TASKS,
  MAX_GITHUB_WEBHOOK_SECRET_LENGTH,
  MIN_GITHUB_WEBHOOK_SECRET_LENGTH,
  normalizeGithubRepository,
  resolveEffectiveProjectRole,
  scoreSimilarTask,
  SIMILAR_TASKS_CANDIDATE_CAP,
  SIMILAR_TASKS_DEFAULT_LIMIT,
  SIMILAR_TASKS_DEFAULT_MIN_SCORE,
  SIMILAR_TASKS_MAX_LIMIT,
  validateCycleDateRange,
  validateCycleDescription,
  validateCycleName,
  verifyGithubWebhookSignature,
  type AuditActorContext,
  type CycleId,
  type GithubLinkKind,
  type GithubLinkState,
  type GithubWebhookId,
  type ProjectId,
  type SectionId,
  type StatusId,
  type TaskPublicId,
  type TaskTriageState,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type {
  CycleTaskStatsRow,
  GithubWebhookDeliveryRecord,
  ProjectCycleRecord,
  ProjectGithubWebhookRecord,
  ProjectRecord,
  ProjectStatusRecord,
  TaskGithubLinkRecord,
  TaskRecord,
  TransactionRepositories,
} from "../persistence.js";
import {
  hydrateTasksCustomFieldsInTx,
  resolveActorProjectRole,
  resolveAssigneeDisplayNames,
  resolveTaskEffectiveProject,
  toTaskDto,
} from "../work-helpers.js";
import type { IssueKeyHelpers } from "./issue-keys-use-cases.js";
import { notifyTaskTransitionInTx } from "./task-followers-use-cases.js";
import type { TriggerTaskRecurrenceOnCompleteFn } from "./recurrence-use-cases.js";
import {
  fail,
  isPlainObject,
  MAX_START_LOCK_RETRIES,
  RebalanceRequiredRetryError,
  RollbackWorkResultError,
  runWorkTx,
  StartLockOrderRetryError,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";

function githubWebhookSecretAad(
  workspaceId: WorkspaceId,
  projectId: ProjectId,
): string {
  return `prood:github-webhook:v1:${workspaceId}:${projectId}`;
}

function generateWebhookSecret(): string {
  const bytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(bytes);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return `whsec_${hex}`;
}

function toProjectCycleDto(
  record: ProjectCycleRecord,
  stats?: CycleTaskStatsRow,
): ProjectCycleDto {
  const progress = computeCycleProgress(
    stats?.totalTasks ?? 0,
    stats?.completedTasks ?? 0,
  );
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    number: record.number,
    name: record.name,
    description: record.description,
    startsOn: record.startsOn,
    endsOn: record.endsOn,
    status: record.status,
    completedAt: record.completedAt,
    version: record.version,
    totalTasks: progress.totalTasks,
    completedTasks: progress.completedTasks,
    incompleteTasks: progress.incompleteTasks,
    completionPercent: progress.completionPercent,
    createdBy: record.createdBy,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function toProjectGithubWebhookDto(
  record: ProjectGithubWebhookRecord,
): ProjectGithubWebhookDto {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    repositoryFullName: record.repositoryFullName,
    secretHint: record.secretHint,
    enabled: record.enabled,
    prOpenedStatusId: record.prOpenedStatusId,
    prMergedStatusId: record.prMergedStatusId,
    issueClosedStatusId: record.issueClosedStatusId,
    triageNewIssues: record.triageNewIssues,
    webhookPath: `/api/webhooks/github/${record.id}`,
    version: record.version,
    createdBy: record.createdBy,
    updatedBy: record.updatedBy,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function toGithubWebhookDeliveryDto(
  record: GithubWebhookDeliveryRecord,
): GithubWebhookDeliveryDto {
  return {
    id: record.id,
    webhookId: record.webhookId,
    projectId: record.projectId,
    deliveryId: record.deliveryId,
    eventName: record.eventName,
    action: record.action,
    repositoryFullName: record.repositoryFullName,
    outcome: record.outcome,
    matchedTaskIds: [...record.matchedTaskIds],
    transitionedTaskIds: [...record.transitionedTaskIds],
    createdTaskId: record.createdTaskId,
    summary: record.summary,
    receivedAt: record.receivedAt,
    processedAt: record.processedAt,
  };
}

function toTaskGithubLinkDto(record: TaskGithubLinkRecord): TaskGithubLinkDto {
  return {
    id: record.id,
    taskId: record.taskId,
    projectId: record.projectId,
    kind: record.kind,
    repositoryFullName: record.repositoryFullName,
    number: record.number,
    title: record.title,
    state: record.state,
    url: record.url,
    branchName: record.branchName,
    lastEventAt: record.lastEventAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function isValidTriageListState(
  value: unknown,
): value is "pending" | "snoozed" | "accepted" | "declined" | "merged" | "all" {
  return (
    value === "pending" ||
    value === "snoozed" ||
    value === "accepted" ||
    value === "declined" ||
    value === "merged" ||
    value === "all"
  );
}

/**
 * Builds Stage 5B PR 40 Dev Flow use cases:
 * - Project Cycles (`project_cycles`) + Carry-over on completion
 * - Triage Queue (`tasks.triage_state`) + Draflow transition integration
 * - Similar Issues deterministic lexical search with `SEC-06` SQL pre-filter
 * - GitHub Webhook HMAC-SHA256 receiver, replay idempotency, auto-transitions, & PR/Issue links
 */
export function createDevFlowUseCases(
  runtime: WorkRuntime,
  issueKeyHelpers: IssueKeyHelpers,
  onTaskCompletedInTx?: TriggerTaskRecurrenceOnCompleteFn,
) {
  const {
    deps,
    trackedUow,
    appendOutbox,
    rebalanceSiblingsInOwnTx,
    collectSameProjectDescendantsInTx,
    propagateSectionToLockedSameProjectDescendantsInTx,
    evaluateProjectAuthz,
    resolveReadableProjectRefInTx,
    resolveTaskRefInTx,
    loadTaskContextInTx,
    checkAuditBackpressure,
  } = runtime;

  function runRead<T>(
    fn: (repos: TransactionRepositories) => Promise<T>,
  ): Promise<T> {
    return deps.uow.runReadOnly ? deps.uow.runReadOnly(fn) : deps.uow.run(fn);
  }

  async function resolveSimilarTasksAllowedProjectsInTx(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    workspaceId: WorkspaceId,
    candidateProjects: readonly ProjectRecord[],
  ): Promise<Map<ProjectId, ProjectRecord>> {
    const [actorUser, wsMembership, projectMembershipsMap] = await Promise.all([
      actor.userId ? repos.users.findById(actor.userId) : Promise.resolve(null),
      actor.userId
        ? repos.memberships.findByWorkspaceAndUser(workspaceId, actor.userId)
        : Promise.resolve(null),
      actor.userId && repos.projects.listMembershipsForUserInWorkspace
        ? repos.projects.listMembershipsForUserInWorkspace(
            workspaceId,
            actor.userId,
          )
        : Promise.resolve(null),
    ]);
    const actorActive = Boolean(actorUser && actorUser.disabledAt == null);
    const workspaceRole = actorActive ? (wsMembership?.role ?? null) : null;
    const allowedProjects = new Map<ProjectId, ProjectRecord>();
    for (const project of candidateProjects) {
      if (project.deletedAt !== null) continue;
      const pm =
        actorActive && actor.userId
          ? projectMembershipsMap
            ? (projectMembershipsMap.get(project.id) ?? null)
            : await repos.projects.findMembership(project.id, actor.userId)
          : null;
      const projectMembershipRole = pm?.role ?? null;
      const projRole = actorActive
        ? resolveEffectiveProjectRole({
            workspaceRole,
            projectVisibility: project.visibility,
            projectMembershipRole,
          })
        : null;
      const preloadedContext = {
        actorActive,
        workspaceRole,
        projectMembershipRole,
      };
      const pAuthz = await evaluateProjectAuthz(repos, actor, project, {
        resourceType: "project",
        resourceId: project.id,
        resourceVersion: project.version,
        action: "search",
        legacyAllowed: canReadProject(projRole),
        entryPoint: "search",
        preloadedContext,
      });
      if (!pAuthz.allowed) continue;
      const tAuthz = await evaluateProjectAuthz(repos, actor, project, {
        resourceType: "task",
        resourceId: project.id,
        resourceVersion: project.version,
        action: "search",
        legacyAllowed: canReadProject(projRole),
        entryPoint: "search",
        preloadedContext,
      });
      if (tAuthz.allowed) {
        allowedProjects.set(project.id, project);
      }
    }
    return allowedProjects;
  }

  async function hydrateTaskDtosInTx(
    repos: TransactionRepositories,
    entries: ReadonlyArray<{
      readonly task: TaskRecord;
      readonly project: ProjectRecord;
    }>,
  ): Promise<TaskDto[]> {
    if (entries.length === 0) {
      return [];
    }
    const taskIds = entries.map((e) => e.task.id);
    const projectIds = Array.from(new Set(entries.map((e) => e.project.id)));
    const workspaceId = entries[0]!.task.workspaceId;

    const [
      issueKeysMap,
      namespaces,
      assigneeNames,
      approvalStatuses,
      customFieldsMap,
    ] = await Promise.all([
      repos.issueKeys.findByTaskIds(taskIds),
      repos.issueKeys.findNamespacesByProjectIds(projectIds),
      resolveAssigneeDisplayNames(
        repos,
        entries.map((e) => e.task),
      ),
      repos.taskApprovals.latestStatusByTaskIds(workspaceId, taskIds),
      hydrateTasksCustomFieldsInTx(
        repos,
        entries.map((e) => ({
          id: e.task.id,
          effectiveProjectId: e.project.id,
        })),
      ),
    ]);
    const nsByProject = new Set(namespaces.map((n) => n.projectId));

    return entries.map(({ task, project }) => {
      const showKey =
        project.kind === "development" && nsByProject.has(project.id);
      return toTaskDto(
        task,
        project.id,
        issueKeysMap.get(task.id) ?? null,
        showKey,
        task.assigneeId ? (assigneeNames.get(task.assigneeId) ?? null) : undefined,
        approvalStatuses.get(task.id) ?? null,
        customFieldsMap.get(task.id),
      );
    });
  }

  async function resolveWritableProjectInTx<T>(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    projectIdRaw: string,
    opts?: { requireAdmin?: boolean; auditAction?: string },
  ): Promise<
    | { ok: true; project: ProjectRecord }
    | { ok: false; failure: Extract<WorkUseCaseResult<T>, { ok: false }> }
  > {
    if (!isValidEntityId("prj", projectIdRaw)) {
      return { ok: false, failure: fail(404, "NOT_FOUND", "error.notFound") };
    }
    const project = await repos.projects.findById(projectIdRaw as ProjectId);
    if (!project) {
      return { ok: false, failure: fail(404, "NOT_FOUND", "error.notFound") };
    }
    const role = await resolveActorProjectRole(repos, actor.userId, project);
    const readAuthz = await evaluateProjectAuthz(repos, actor, project, {
      resourceType: "project",
      resourceId: project.id,
      resourceVersion: project.version,
      action: "read",
      legacyAllowed: canReadProject(role),
    });
    if (!readAuthz.allowed) {
      return { ok: false, failure: fail(404, "NOT_FOUND", "error.notFound") };
    }
    const writeAllowed = opts?.requireAdmin
      ? canManageProject(role)
      : canWriteProjectTasks(role);
    const writeAuthz = await evaluateProjectAuthz(repos, actor, project, {
      resourceType: opts?.requireAdmin ? "project" : "task",
      resourceId: project.id,
      resourceVersion: project.version,
      action: opts?.requireAdmin ? "admin" : "write",
      legacyAllowed: writeAllowed,
    });
    if (!writeAuthz.allowed) {
      await appendOutbox(repos, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        eventType: opts?.auditAction ? `${opts.auditAction}.denied` : "project.write.denied",
        action: opts?.auditAction ?? "project.write",
        outcome: "denied",
        actor,
        targetType: "project",
        targetId: project.id,
        reasonCode: writeAuthz.deniedByDualEnforcement
          ? "ACCESSKIT_DUAL_DENY"
          : "FORBIDDEN",
        payload: {
          projectId: project.id,
          ...(writeAuthz.deniedByDualEnforcement
            ? {
                accessKitReasonCode: writeAuthz.reasonCode,
                policyRevision: writeAuthz.policyRevision,
              }
            : {}),
        },
      });
      return { ok: false, failure: fail(403, "FORBIDDEN", "error.forbidden") };
    }
    if (project.archivedAt !== null) {
      return {
        ok: false,
        failure: fail(409, "CONFLICT", "error.projectArchived"),
      };
    }
    return { ok: true, project };
  }

  return {
    async listProjectCycles(
      actor: AuditActorContext,
      projectIdRaw: string,
    ): Promise<WorkUseCaseResult<ProjectCycleListResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("prj", projectIdRaw)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      return runRead(async (repos) => {
        const resolved =
          await resolveReadableProjectRefInTx<ProjectCycleListResponse>(
            repos,
            actor,
            projectIdRaw,
          );
        if (!resolved.found) {
          return resolved.failure;
        }
        const cycles = await repos.devFlow.listCyclesByProject(
          resolved.project.id,
        );
        const statsMap = await repos.devFlow.countCycleTaskStats(
          resolved.project.id,
          cycles.map((c) => c.id),
        );
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            projectId: resolved.project.id,
            cycles: cycles.map((c) => toProjectCycleDto(c, statsMap.get(c.id))),
          },
        };
      });
    },

    async createProjectCycle(
      actor: AuditActorContext,
      projectIdRaw: string,
      input: CreateProjectCycleRequest & Record<string, unknown>,
    ): Promise<WorkUseCaseResult<ProjectCycleResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const validName = validateCycleName(input.name);
      if (!validName.ok) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const validDesc = validateCycleDescription(input.description);
      if (!validDesc.ok) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const validDates = validateCycleDateRange(input.startsOn, input.endsOn);
      if (!validDates.ok) {
        return fail(400, "VALIDATION_ERROR", "error.invalidDateRange");
      }
      const status = input.status ?? "upcoming";
      if (status !== "upcoming" && status !== "active") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      return trackedUow.run(async (repos) => {
        const writable = await resolveWritableProjectInTx<ProjectCycleResponse>(
          repos,
          actor,
          projectIdRaw,
          { auditAction: "project.cycle.create" },
        );
        if (!writable.ok) {
          return writable.failure;
        }
        const project = writable.project;
        const lockedProject = await repos.projects.findByIdForUpdate(project.id);
        if (!lockedProject) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const activeCount = await repos.devFlow.countActiveCyclesByProject(
          project.id,
        );
        if (activeCount >= MAX_CYCLES_PER_PROJECT) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (status === "active") {
          const existingActive = await repos.devFlow.findActiveCycleByProject(
            project.id,
          );
          if (existingActive) {
            return fail(409, "CONFLICT", "error.activeCycleExists");
          }
        }

        const number = await repos.devFlow.allocateNextCycleNumber(project.id);
        const nowIso = deps.clock.now().toISOString();
        const created = await repos.devFlow.createCycle({
          id: deps.idGenerator.next("cyc"),
          workspaceId: project.workspaceId,
          projectId: project.id,
          number,
          name: validName.value,
          description: validDesc.value,
          startsOn: validDates.startsOn,
          endsOn: validDates.endsOn,
          status,
          completedAt: null,
          version: 1,
          createdBy: actor.userId,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        if (created === "active_cycle_conflict") {
          return fail(409, "CONFLICT", "error.activeCycleExists");
        }

        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.cycle.created",
          action: "project.cycle.create",
          outcome: "succeeded",
          actor,
          targetType: "project_cycle",
          targetId: created.id,
          reasonCode: null,
          payload: {
            projectId: project.id,
            cycleId: created.id,
            number: created.number,
            name: created.name,
            status: created.status,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            cycle: toProjectCycleDto(created),
          },
        };
      });
    },

    async updateProjectCycle(
      actor: AuditActorContext,
      projectIdRaw: string,
      cycleIdRaw: string,
      input: UpdateProjectCycleRequest & Record<string, unknown>,
    ): Promise<WorkUseCaseResult<ProjectCycleResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (
        !isValidEntityId("prj", projectIdRaw) ||
        !isValidEntityId("cyc", cycleIdRaw)
      ) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        !isPlainObject(input) ||
        typeof input.expectedVersion !== "number" ||
        !Number.isSafeInteger(input.expectedVersion) ||
        input.expectedVersion < 1
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      let nextName: string | undefined;
      if (input.name !== undefined) {
        const res = validateCycleName(input.name);
        if (!res.ok) return fail(400, "VALIDATION_ERROR", "error.validation");
        nextName = res.value;
      }
      let nextDesc: string | undefined;
      if (input.description !== undefined) {
        if (typeof input.description !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const trimmed = input.description.trim();
        if (trimmed.length > MAX_CYCLE_DESCRIPTION_LENGTH) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        nextDesc = trimmed;
      }
      if (
        input.startsOn !== undefined &&
        (typeof input.startsOn !== "string" || !isValidIsoDate(input.startsOn))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.invalidDateRange");
      }
      if (
        input.endsOn !== undefined &&
        (typeof input.endsOn !== "string" || !isValidIsoDate(input.endsOn))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.invalidDateRange");
      }
      if (
        input.status !== undefined &&
        input.status !== "upcoming" &&
        input.status !== "active"
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      return trackedUow.run(async (repos) => {
        const writable = await resolveWritableProjectInTx<ProjectCycleResponse>(
          repos,
          actor,
          projectIdRaw,
          { auditAction: "project.cycle.update" },
        );
        if (!writable.ok) {
          return writable.failure;
        }
        const project = writable.project;
        const lockedProject = await repos.projects.findByIdForUpdate(project.id);
        if (!lockedProject) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const existing = await repos.devFlow.findCycleById(
          cycleIdRaw as CycleId,
          { forUpdate: true },
        );
        if (!existing || existing.projectId !== project.id) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (existing.version !== input.expectedVersion) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
            currentVersion: existing.version,
          });
        }
        if (existing.status === "completed") {
          return fail(409, "CONFLICT", "error.cycleAlreadyCompleted");
        }

        const effectiveStart = input.startsOn ?? existing.startsOn;
        const effectiveEnd = input.endsOn ?? existing.endsOn;
        if (!validateCycleDateRange(effectiveStart, effectiveEnd).ok) {
          return fail(400, "VALIDATION_ERROR", "error.invalidDateRange");
        }

        if (input.status === "active" && existing.status !== "active") {
          const activeOther = await repos.devFlow.findActiveCycleByProject(
            project.id,
          );
          if (activeOther && activeOther.id !== existing.id) {
            return fail(409, "CONFLICT", "error.activeCycleExists");
          }
        }

        const nowIso = deps.clock.now().toISOString();
        const result = await repos.devFlow.updateCycle(existing.id, {
          expectedVersion: input.expectedVersion,
          ...(nextName !== undefined ? { name: nextName } : {}),
          ...(nextDesc !== undefined ? { description: nextDesc } : {}),
          ...(input.startsOn !== undefined ? { startsOn: input.startsOn } : {}),
          ...(input.endsOn !== undefined ? { endsOn: input.endsOn } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          updatedAt: nowIso,
        });
        if (result.kind === "not_found") {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (result.kind === "version_conflict") {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict");
        }
        if (result.kind === "active_cycle_conflict") {
          return fail(409, "CONFLICT", "error.activeCycleExists");
        }

        const statsMap = await repos.devFlow.countCycleTaskStats(project.id, [
          result.cycle.id,
        ]);
        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.cycle.updated",
          action: "project.cycle.update",
          outcome: "succeeded",
          actor,
          targetType: "project_cycle",
          targetId: result.cycle.id,
          reasonCode: null,
          payload: {
            projectId: project.id,
            cycleId: result.cycle.id,
            status: result.cycle.status,
            version: result.cycle.version,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            cycle: toProjectCycleDto(
              result.cycle,
              statsMap.get(result.cycle.id),
            ),
          },
        };
      });
    },

    async completeProjectCycle(
      actor: AuditActorContext,
      projectIdRaw: string,
      cycleIdRaw: string,
      input: CompleteProjectCycleRequest & Record<string, unknown>,
    ): Promise<WorkUseCaseResult<CompleteProjectCycleResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (
        !isValidEntityId("prj", projectIdRaw) ||
        !isValidEntityId("cyc", cycleIdRaw)
      ) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        !isPlainObject(input) ||
        typeof input.expectedVersion !== "number" ||
        !Number.isSafeInteger(input.expectedVersion) ||
        input.expectedVersion < 1
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.carryOverCycleId !== undefined &&
        input.carryOverCycleId !== null &&
        (typeof input.carryOverCycleId !== "string" ||
          !isValidEntityId("cyc", input.carryOverCycleId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      return runWorkTx(trackedUow, async (repos) => {
        const writable =
          await resolveWritableProjectInTx<CompleteProjectCycleResponse>(
            repos,
            actor,
            projectIdRaw,
            { auditAction: "project.cycle.complete" },
          );
        if (!writable.ok) {
          return writable.failure;
        }
        const project = writable.project;
        const lockedProject = await repos.projects.findByIdForUpdate(project.id);
        if (!lockedProject) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const existing = await repos.devFlow.findCycleById(
          cycleIdRaw as CycleId,
          { forUpdate: true },
        );
        if (!existing || existing.projectId !== project.id) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (existing.version !== input.expectedVersion) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
            currentVersion: existing.version,
          });
        }
        if (existing.status === "completed") {
          return fail(409, "CONFLICT", "error.cycleAlreadyCompleted");
        }

        let targetCycle: ProjectCycleRecord | null = null;
        if (input.carryOverCycleId) {
          if (input.carryOverCycleId === existing.id) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          targetCycle = await repos.devFlow.findCycleById(
            input.carryOverCycleId,
            { forUpdate: true },
          );
          if (
            !targetCycle ||
            targetCycle.projectId !== project.id ||
            targetCycle.status === "completed"
          ) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
        }

        const nowIso = deps.clock.now().toISOString();
        let carriedOverTaskIds: TaskPublicId[] = [];
        if (targetCycle) {
          const incomplete = await repos.devFlow.listIncompleteTasksInCycle(
            project.id,
            existing.id,
          );
          if (incomplete.length > 0) {
            const [lockedTasks, statuses] = await Promise.all([
              repos.tasks.lockByIdsForUpdate(incomplete.map((t) => t.id)),
              repos.statuses.listByProject(project.id),
            ]);
            const statusCategoryById = new Map(
              statuses.map((s) => [s.id, s.category] as const),
            );
            const verifiedCarryOverIds = lockedTasks
              .filter(
                (t) =>
                  t.deletedAt === null &&
                  t.cycleId === existing.id &&
                  !isTaskCompleted(
                    t,
                    t.statusId
                      ? (statusCategoryById.get(t.statusId) ?? null)
                      : null,
                  ),
              )
              .map((t) => t.id);
            if (verifiedCarryOverIds.length > 0) {
              if (repos.devFlow.moveTasksToCycleWithIds) {
                carriedOverTaskIds = await repos.devFlow.moveTasksToCycleWithIds({
                  taskIds: verifiedCarryOverIds,
                  fromCycleId: existing.id,
                  toCycleId: targetCycle.id,
                  updatedAt: nowIso,
                });
              } else {
                carriedOverTaskIds = verifiedCarryOverIds;
                await repos.devFlow.moveTasksToCycle(
                  carriedOverTaskIds,
                  targetCycle.id,
                  nowIso,
                );
              }
            }
          }
        }

        const updated = await repos.devFlow.updateCycle(existing.id, {
          expectedVersion: input.expectedVersion,
          status: "completed",
          completedAt: nowIso,
          updatedAt: nowIso,
        });
        if (updated.kind !== "updated") {
          throw new RollbackWorkResultError(
            fail(409, "VERSION_CONFLICT", "error.versionConflict"),
          );
        }

        const statsMap = await repos.devFlow.countCycleTaskStats(project.id, [
          updated.cycle.id,
        ]);
        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.cycle.completed",
          action: "project.cycle.complete",
          outcome: "succeeded",
          actor,
          targetType: "project_cycle",
          targetId: updated.cycle.id,
          reasonCode: null,
          payload: {
            projectId: project.id,
            cycleId: updated.cycle.id,
            carryOverCycleId: targetCycle?.id ?? null,
            carriedOverCount: carriedOverTaskIds.length,
            carriedOverTaskIds,
          },
        });
        if (carriedOverTaskIds.length > 0) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "task.bulk_updated",
            action: "project.cycle.carry_over",
            outcome: "succeeded",
            actor,
            targetType: "project_cycle",
            targetId: updated.cycle.id,
            reasonCode: null,
            payload: {
              projectId: project.id,
              cycleId: updated.cycle.id,
              taskIds: carriedOverTaskIds,
            },
          });
        }

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            cycle: toProjectCycleDto(
              updated.cycle,
              statsMap.get(updated.cycle.id),
            ),
            carriedOverCount: carriedOverTaskIds.length,
            carriedOverTaskIds,
          },
        };
      });
    },

    async deleteProjectCycle(
      actor: AuditActorContext,
      projectIdRaw: string,
      cycleIdRaw: string,
      expectedVersionRaw: number,
    ): Promise<WorkUseCaseResult<DeleteProjectCycleResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (
        !isValidEntityId("prj", projectIdRaw) ||
        !isValidEntityId("cyc", cycleIdRaw)
      ) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        typeof expectedVersionRaw !== "number" ||
        !Number.isSafeInteger(expectedVersionRaw) ||
        expectedVersionRaw < 1
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      return runWorkTx(trackedUow, async (repos) => {
        const writable =
          await resolveWritableProjectInTx<DeleteProjectCycleResponse>(
            repos,
            actor,
            projectIdRaw,
            { auditAction: "project.cycle.delete" },
          );
        if (!writable.ok) {
          return writable.failure;
        }
        const project = writable.project;
        const lockedProject = await repos.projects.findByIdForUpdate(project.id);
        if (!lockedProject) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const existing = await repos.devFlow.findCycleById(
          cycleIdRaw as CycleId,
          { forUpdate: true },
        );
        if (!existing || existing.projectId !== project.id) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (existing.version !== expectedVersionRaw) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
            currentVersion: existing.version,
          });
        }

        const nowIso = deps.clock.now().toISOString();
        const cleared = repos.devFlow.clearCycleOnTasksWithIds
          ? await repos.devFlow.clearCycleOnTasksWithIds(existing.id, nowIso)
          : {
              clearedCount: await repos.devFlow.clearCycleOnTasks(
                existing.id,
                nowIso,
              ),
              activeTaskIds: [] as TaskPublicId[],
            };
        const clearedCount = cleared.clearedCount;
        const deleted = await repos.devFlow.softDeleteCycle(
          existing.id,
          expectedVersionRaw,
          nowIso,
        );
        if (deleted.kind !== "updated") {
          throw new RollbackWorkResultError(
            fail(409, "VERSION_CONFLICT", "error.versionConflict"),
          );
        }

        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.cycle.deleted",
          action: "project.cycle.delete",
          outcome: "succeeded",
          actor,
          targetType: "project_cycle",
          targetId: existing.id,
          reasonCode: null,
          payload: {
            projectId: project.id,
            cycleId: existing.id,
            clearedTaskCount: clearedCount,
          },
        });
        if (cleared.activeTaskIds.length > 0) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "task.bulk_updated",
            action: "project.cycle.delete_clear",
            outcome: "succeeded",
            actor,
            targetType: "project_cycle",
            targetId: existing.id,
            reasonCode: null,
            payload: {
              projectId: project.id,
              cycleId: existing.id,
              taskIds: cleared.activeTaskIds,
            },
          });
        }

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            deletedCycleId: existing.id,
          },
        };
      });
    },

    async listProjectTriageTasks(
      actor: AuditActorContext,
      projectIdRaw: string,
      input?: { state?: string; limit?: number },
    ): Promise<WorkUseCaseResult<TriageListResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("prj", projectIdRaw)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const stateRaw = input?.state ?? "pending";
      if (!isValidTriageListState(stateRaw)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const limitRaw =
        typeof input?.limit === "number" && Number.isFinite(input.limit)
          ? Math.trunc(input.limit)
          : 50;
      const limit = Math.min(Math.max(limitRaw, 1), 200);

      return trackedUow.run(async (repos) => {
        const resolved =
          await resolveReadableProjectRefInTx<TriageListResponse>(
            repos,
            actor,
            projectIdRaw,
            { action: "list", entryPoint: "list", resourceType: "task" },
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
              payload: { projectId: resolved.deniedProject.id, triage: true },
            });
          }
          return resolved.failure;
        }
        const project = resolved.project;
        const wsSettings = await repos.workspaceSettings.findByWorkspaceId(
          project.workspaceId,
        );
        const todayIso = formatDateInTimezone(
          deps.clock.now(),
          wsSettings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE,
        );
        const [tasks, counts] = await Promise.all([
          repos.devFlow.listTriageTasks({
            projectId: project.id,
            state: stateRaw,
            todayIso,
            limit,
          }),
          repos.devFlow.countTriageQueue(project.id, todayIso),
        ]);
        const dtos = await hydrateTaskDtosInTx(
          repos,
          tasks.map((task) => ({ task, project })),
        );
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            projectId: project.id,
            tasks: dtos,
            counts,
          },
        };
      });
    },

    async decideTriageTask(
      actor: AuditActorContext,
      projectIdRaw: string,
      taskIdRaw: string,
      input: DecideTriageRequest & Record<string, unknown>,
    ): Promise<WorkUseCaseResult<DecideTriageResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (
        !isValidEntityId("prj", projectIdRaw) ||
        !isValidEntityId("tsk", taskIdRaw)
      ) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        !isPlainObject(input) ||
        typeof input.expectedVersion !== "number" ||
        !Number.isSafeInteger(input.expectedVersion) ||
        input.expectedVersion < 1 ||
        !isTriageDecision(input.decision)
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
      if (
        input.assigneeId !== undefined &&
        input.assigneeId !== null &&
        (typeof input.assigneeId !== "string" ||
          !isValidEntityId("usr", input.assigneeId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.cycleId !== undefined &&
        input.cycleId !== null &&
        (typeof input.cycleId !== "string" ||
          !isValidEntityId("cyc", input.cycleId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.dueOn !== undefined &&
        input.dueOn !== null &&
        (typeof input.dueOn !== "string" || !isValidIsoDate(input.dueOn))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (input.decision === "snooze") {
        if (
          typeof input.snoozedUntil !== "string" ||
          !isValidIsoDate(input.snoozedUntil)
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }
      if (input.decision === "merge") {
        if (
          typeof input.duplicateOfTaskId !== "string" ||
          !isValidEntityId("tsk", input.duplicateOfTaskId) ||
          input.duplicateOfTaskId === taskIdRaw
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }

      let didRebalance = false;
      for (let attempt = 0; attempt < MAX_START_LOCK_RETRIES + 2; attempt += 1) {
        try {
          return await trackedUow.run(async (repos) => {
            const writable =
              await resolveWritableProjectInTx<DecideTriageResponse>(
                repos,
                actor,
                projectIdRaw,
                { auditAction: "task.triage.decide" },
              );
            if (!writable.ok) {
              return writable.failure;
            }
            const project = writable.project;
            const projectLocked = await repos.projects.lockForTaskWrite(
              project.id,
            );
            if (!projectLocked) {
              return fail(409, "CONFLICT", "error.projectArchived");
            }

            const extraLockSet = new Set<TaskPublicId>();
            if (input.decision === "merge" && input.duplicateOfTaskId) {
              // Validate same-workspace & same-project membership BEFORE locking
              // so callers cannot acquire row locks across tenants or private projects.
              const preTarget = await repos.tasks.findById(
                input.duplicateOfTaskId as TaskPublicId,
                true,
              );
              if (preTarget && preTarget.workspaceId === project.workspaceId) {
                const preEff = await resolveTaskEffectiveProject(
                  repos,
                  preTarget,
                );
                if (preEff?.project.id === project.id) {
                  extraLockSet.add(preTarget.id);
                }
              }
            }
            if (input.sectionId !== undefined) {
              const descendants = await collectSameProjectDescendantsInTx(
                repos,
                [taskIdRaw as TaskPublicId],
                project.id,
              );
              for (const d of descendants) {
                extraLockSet.add(d.id);
              }
            }
            const extraLockIds =
              extraLockSet.size > 0 ? Array.from(extraLockSet) : undefined;
            const ctx = await loadTaskContextInTx(
              repos,
              actor,
              taskIdRaw as TaskPublicId,
              project.workspaceId,
              { lockForWrite: true, extraLockIds },
            );
            if (!ctx || ctx.effectiveProject.id !== project.id) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            const existing = ctx.task;
            const taskReadAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              ctx.effectiveProject,
              {
                resourceType: "task",
                resourceId: existing.id,
                resourceVersion: existing.version,
                action: "read",
                legacyAllowed: canReadProject(ctx.role),
              },
            );
            if (!taskReadAuthz.allowed) {
              await appendOutbox(repos, {
                workspaceId: project.workspaceId,
                projectId: project.id,
                eventType: "task.triage.decide.denied",
                action: "task.triage.decide",
                outcome: "denied",
                actor,
                targetType: "task",
                targetId: existing.id,
                reasonCode: taskReadAuthz.deniedByDualEnforcement
                  ? "ACCESSKIT_DUAL_DENY"
                  : "FORBIDDEN",
                payload: {
                  taskId: existing.id,
                  projectId: project.id,
                  ...(taskReadAuthz.deniedByDualEnforcement
                    ? {
                        accessKitReasonCode: taskReadAuthz.reasonCode,
                        policyRevision: taskReadAuthz.policyRevision,
                      }
                    : {}),
                },
              });
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            const taskWriteAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              ctx.effectiveProject,
              {
                resourceType: "task",
                resourceId: existing.id,
                resourceVersion: existing.version,
                action: "write",
                legacyAllowed: canWriteProjectTasks(ctx.role),
              },
            );
            if (!taskWriteAuthz.allowed) {
              await appendOutbox(repos, {
                workspaceId: project.workspaceId,
                projectId: project.id,
                eventType: "task.triage.decide.denied",
                action: "task.triage.decide",
                outcome: "denied",
                actor,
                targetType: "task",
                targetId: existing.id,
                reasonCode: taskWriteAuthz.deniedByDualEnforcement
                  ? "ACCESSKIT_DUAL_DENY"
                  : "FORBIDDEN",
                payload: {
                  taskId: existing.id,
                  projectId: project.id,
                  ...(taskWriteAuthz.deniedByDualEnforcement
                    ? {
                        accessKitReasonCode: taskWriteAuthz.reasonCode,
                        policyRevision: taskWriteAuthz.policyRevision,
                      }
                    : {}),
                },
              });
              return fail(403, "FORBIDDEN", "error.forbidden");
            }
            if (existing.version !== input.expectedVersion) {
              return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
                currentVersion: existing.version,
              });
            }

            const nowIso = deps.clock.now().toISOString();
            const wsSettings = await repos.workspaceSettings.findByWorkspaceId(
              project.workspaceId,
            );
            const todayIso = formatDateInTimezone(
              deps.clock.now(),
              wsSettings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE,
            );

            if (input.decision === "snooze" && input.snoozedUntil! < todayIso) {
              return fail(400, "VALIDATION_ERROR", "error.validation");
            }

            let resolvedStatusId = existing.statusId;
            let resolvedSectionId = existing.sectionId;
            let resolvedAssigneeId = existing.assigneeId;
            let resolvedCycleId = existing.cycleId;
            let resolvedDueOn = existing.dueOn;
            let nextCompletedAt = existing.completedAt;
            let nextTriageState: TaskTriageState;
            let nextSnoozedUntil: string | null = null;
            let nextMergedInto: TaskPublicId | null = null;

            const statuses = await repos.statuses.listByProject(project.id);
            const statusById = new Map<StatusId, ProjectStatusRecord>(
              statuses.map((s) => [s.id, s]),
            );

            if (input.statusId !== undefined) {
              if (input.statusId !== null && !statusById.has(input.statusId)) {
                return fail(400, "VALIDATION_ERROR", "error.validation");
              }
              resolvedStatusId = input.statusId;
            }
            if (input.sectionId !== undefined) {
              if (input.sectionId !== null) {
                const sec = await repos.sections.findById(input.sectionId);
                if (!sec || sec.projectId !== project.id) {
                  return fail(400, "VALIDATION_ERROR", "error.validation");
                }
              }
              resolvedSectionId = input.sectionId;
            }
            if (input.assigneeId !== undefined) {
              if (input.assigneeId !== null) {
                const [member, assigneeUser] = await Promise.all([
                  repos.memberships.findByWorkspaceAndUser(
                    project.workspaceId,
                    input.assigneeId,
                  ),
                  repos.users.findById(input.assigneeId),
                ]);
                if (!member || !assigneeUser || assigneeUser.disabledAt !== null) {
                  return fail(400, "VALIDATION_ERROR", "error.validation");
                }
              }
              resolvedAssigneeId = input.assigneeId;
            }
            if (input.cycleId !== undefined) {
              if (input.cycleId !== null) {
                const cycle = await repos.devFlow.findCycleById(input.cycleId, {
                  forUpdate: true,
                });
                if (
                  !cycle ||
                  cycle.projectId !== project.id ||
                  cycle.status === "completed"
                ) {
                  return fail(400, "VALIDATION_ERROR", "error.validation");
                }
              }
              resolvedCycleId = input.cycleId;
            }
            if (input.dueOn !== undefined) {
              if (
                existing.startOn !== null &&
                input.dueOn !== null &&
                input.dueOn < existing.startOn
              ) {
                return fail(400, "VALIDATION_ERROR", "error.invalidDateRange");
              }
              resolvedDueOn = input.dueOn;
            }

            switch (input.decision) {
              case "accept":
                nextTriageState = "accepted";
                break;
              case "decline":
                nextTriageState = "declined";
                break;
              case "snooze":
                nextTriageState = "snoozed";
                nextSnoozedUntil = input.snoozedUntil!;
                break;
              case "merge": {
                const targetId = input.duplicateOfTaskId as TaskPublicId;
                const targetTask =
                  ctx.lockedById?.get(targetId) ??
                  (await repos.tasks.findById(targetId, true));
                if (!targetTask || targetTask.workspaceId !== project.workspaceId) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                const targetEff = await resolveTaskEffectiveProject(
                  repos,
                  targetTask,
                );
                if (!targetEff || targetEff.project.id !== project.id) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                const targetRole = await resolveActorProjectRole(
                  repos,
                  actor.userId,
                  targetEff.project,
                );
                const targetReadAuthz = await evaluateProjectAuthz(
                  repos,
                  actor,
                  targetEff.project,
                  {
                    resourceType: "task",
                    resourceId: targetTask.id,
                    resourceVersion: targetTask.version,
                    action: "read",
                    legacyAllowed: canReadProject(targetRole),
                  },
                );
                if (!targetReadAuthz.allowed) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                if (targetTask.triageState === "merged") {
                  return fail(400, "VALIDATION_ERROR", "error.validation");
                }
                nextTriageState = "merged";
                nextMergedInto = targetTask.id;
                if (input.markCompleted === true && nextCompletedAt === null) {
                  nextCompletedAt = nowIso;
                }
                break;
              }
              case "reopen":
                nextTriageState = "pending";
                break;
            }

            const prevCategory = existing.statusId
              ? (statusById.get(existing.statusId)?.category ?? null)
              : null;
            const nextCategory = resolvedStatusId
              ? (statusById.get(resolvedStatusId)?.category ?? null)
              : null;
            if (
              input.statusId !== undefined &&
              nextCategory === "done" &&
              nextCompletedAt === null
            ) {
              nextCompletedAt = nowIso;
            } else if (
              input.statusId !== undefined &&
              prevCategory === "done" &&
              nextCategory !== "done" &&
              !(input.decision === "merge" && input.markCompleted === true)
            ) {
              nextCompletedAt = null;
            }

            const updated = await repos.tasks.update(existing.id, {
              ...(resolvedStatusId !== existing.statusId
                ? { statusId: resolvedStatusId }
                : {}),
              ...(resolvedSectionId !== existing.sectionId
                ? { sectionId: resolvedSectionId }
                : {}),
              ...(resolvedAssigneeId !== existing.assigneeId
                ? { assigneeId: resolvedAssigneeId }
                : {}),
              ...(resolvedCycleId !== existing.cycleId
                ? { cycleId: resolvedCycleId }
                : {}),
              ...(resolvedDueOn !== existing.dueOn
                ? { dueOn: resolvedDueOn }
                : {}),
              ...(nextCompletedAt !== existing.completedAt
                ? { completedAt: nextCompletedAt }
                : {}),
              triageState: nextTriageState,
              triageSnoozedUntil: nextSnoozedUntil,
              triageMergedIntoTaskId: nextMergedInto,
              triageDecidedBy: actor.userId,
              triageDecidedAt: nowIso,
              updatedAt: nowIso,
            });
            if (!updated) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            if (input.decision === "merge" && nextMergedInto) {
              const repointed =
                (await repos.tasks.repointTriageMergedInto?.(
                  updated.id,
                  nextMergedInto,
                  nowIso,
                )) ?? [];
              for (const item of repointed) {
                const effProjectId = item.projectId ?? project.id;
                await appendOutbox(repos, {
                  workspaceId: project.workspaceId,
                  projectId: effProjectId,
                  eventType: "task.updated",
                  action: "task.triage.update",
                  outcome: "succeeded",
                  actor,
                  targetType: "task",
                  targetId: item.id,
                  reasonCode: null,
                  payload: {
                    taskId: item.id,
                    taskVersion: item.version,
                    projectId: effProjectId,
                    source: "triage",
                    changes: { triageMergedIntoTaskId: nextMergedInto },
                  },
                });
              }
            }

            if (
              input.sectionId !== undefined &&
              updated.sectionId !== existing.sectionId
            ) {
              const propagated =
                await propagateSectionToLockedSameProjectDescendantsInTx(
                  repos,
                  [updated.id],
                  project.id,
                  updated.sectionId,
                  nowIso,
                  ctx.lockedById!,
                );
              for (const item of propagated) {
                await appendOutbox(repos, {
                  workspaceId: project.workspaceId,
                  projectId: project.id,
                  eventType: "task.updated",
                  action: "task.triage.update",
                  outcome: "succeeded",
                  actor,
                  targetType: "task",
                  targetId: item.taskId,
                  reasonCode: null,
                  payload: {
                    taskId: item.taskId,
                    taskVersion: item.taskVersion,
                    projectId: project.id,
                    source: "triage",
                    changes: { sectionId: updated.sectionId },
                  },
                });
              }
            }

            const wasCompleted = isTaskCompleted(existing, prevCategory);
            const isNowCompleted = isTaskCompleted(updated, nextCategory);
            if (!wasCompleted && isNowCompleted && onTaskCompletedInTx) {
              await onTaskCompletedInTx(
                repos,
                actor,
                project,
                updated,
                nextCompletedAt ?? nowIso,
                didRebalance,
              );
            }

            const updateOutboxEvent = await appendOutbox(repos, {
              workspaceId: project.workspaceId,
              projectId: project.id,
              eventType: "task.updated",
              action: "task.triage.update",
              outcome: "succeeded",
              actor,
              targetType: "task",
              targetId: updated.id,
              reasonCode: null,
              payload: {
                taskId: updated.id,
                projectId: project.id,
                taskVersion: updated.version,
                source: "triage",
                before: {
                  statusId: existing.statusId,
                  assigneeId: existing.assigneeId,
                  cycleId: existing.cycleId,
                  triageState: existing.triageState,
                },
                after: {
                  statusId: updated.statusId,
                  assigneeId: updated.assigneeId,
                  cycleId: updated.cycleId,
                  triageState: updated.triageState,
                },
              },
            });
            const triageNextStatusName =
              (!wasCompleted && isNowCompleted) || updated.statusId !== existing.statusId
                ? updated.statusId
                  ? ((await repos.statuses.findById(updated.statusId))?.name ?? null)
                  : null
                : null;
            await notifyTaskTransitionInTx(repos, deps, {
              workspaceId: project.workspaceId,
              project,
              before: existing,
              after: updated,
              wasCompleted,
              isNowCompleted,
              nextStatusName: triageNextStatusName,
              actor,
              sourceEventId: updateOutboxEvent.eventId,
              nowIso,
              entryPoint: "api",
              appendOutbox,
            });

            await appendOutbox(repos, {
              workspaceId: project.workspaceId,
              projectId: project.id,
              eventType: "task.triage.decided",
              action: "task.triage.decide",
              outcome: "succeeded",
              actor,
              targetType: "task",
              targetId: updated.id,
              reasonCode: null,
              payload: {
                projectId: project.id,
                taskId: updated.id,
                decision: input.decision,
                triageState: updated.triageState,
                snoozedUntil: updated.triageSnoozedUntil,
                mergedIntoTaskId: updated.triageMergedIntoTaskId,
                cycleId: updated.cycleId,
              },
            });

            const [dto] = await hydrateTaskDtosInTx(repos, [
              { task: updated, project },
            ]);
            return {
              ok: true,
              data: {
                contractVersion: CONTRACT_VERSION,
                task: dto!,
              },
            };
          });
        } catch (err) {
          if (err instanceof StartLockOrderRetryError) {
            continue;
          }
          if (err instanceof RebalanceRequiredRetryError) {
            didRebalance = true;
            await rebalanceSiblingsInOwnTx(err.projectId, err.parentTaskId);
            continue;
          }
          throw err;
        }
      }
      return fail(409, "CONFLICT", "error.conflict");
    },

    async findSimilarTasksForTask(
      actor: AuditActorContext,
      taskRef: string,
      options?: { limit?: number; scope?: string },
    ): Promise<WorkUseCaseResult<SimilarTasksResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      const scope =
        options?.scope === "workspace" ? "workspace" : "project";
      const limitRaw =
        typeof options?.limit === "number" && Number.isFinite(options.limit)
          ? Math.trunc(options.limit)
          : SIMILAR_TASKS_DEFAULT_LIMIT;
      const limit = Math.min(Math.max(limitRaw, 1), SIMILAR_TASKS_MAX_LIMIT);

      return runRead(async (repos) => {
        const resolved = await resolveTaskRefInTx<SimilarTasksResponse>(
          repos,
          actor,
          taskRef,
          { lockForWrite: false },
        );
        if (!resolved.found) {
          return resolved.failure;
        }
        const { task: sourceTask, effectiveProject: sourceProject, role } =
          resolved.ctx;
        const readAuthz = await evaluateProjectAuthz(
          repos,
          actor,
          sourceProject,
          {
            resourceType: "task",
            resourceId: sourceTask.id,
            resourceVersion: sourceTask.version,
            action: "read",
            legacyAllowed: canReadProject(role),
          },
        );
        if (!readAuthz.allowed) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const candidateProjects =
          scope === "workspace"
            ? await repos.projects.listByWorkspace(sourceProject.workspaceId)
            : [sourceProject];
        const allowedProjects = await resolveSimilarTasksAllowedProjectsInTx(
          repos,
          actor,
          sourceProject.workspaceId,
          candidateProjects,
        );
        if (allowedProjects.size === 0) {
          return {
            ok: true,
            data: { contractVersion: CONTRACT_VERSION, items: [] },
          };
        }

        const candidates = await repos.tasks.listSimilarTaskCandidates({
          workspaceId: sourceProject.workspaceId,
          allowedProjectIds: Array.from(allowedProjects.keys()),
          limit: SIMILAR_TASKS_CANDIDATE_CAP,
          excludeTaskId: sourceTask.id,
        });
        const scored: Array<{
          task: TaskRecord;
          project: ProjectRecord;
          score: number;
          matchedTerms: string[];
        }> = [];
        for (const candidate of candidates) {
          if (candidate.triageState === "merged") continue;
          let effProject: ProjectRecord | undefined;
          if (candidate.projectId !== null) {
            effProject = allowedProjects.get(candidate.projectId);
          } else {
            const eff = await resolveTaskEffectiveProject(repos, candidate);
            if (eff && allowedProjects.has(eff.project.id)) {
              effProject = eff.project;
            }
          }
          if (!effProject) continue;
          const sim = scoreSimilarTask(
            { title: sourceTask.title, description: sourceTask.description },
            { title: candidate.title, description: candidate.description },
          );
          if (sim.score < SIMILAR_TASKS_DEFAULT_MIN_SCORE) continue;
          scored.push({
            task: candidate,
            project: effProject,
            score: sim.score,
            matchedTerms: sim.matchedTerms,
          });
        }
        scored.sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          if (b.task.updatedAt !== a.task.updatedAt) {
            return b.task.updatedAt > a.task.updatedAt ? 1 : -1;
          }
          return b.task.id > a.task.id ? 1 : -1;
        });
        const top = scored.slice(0, limit);
        const dtos = await hydrateTaskDtosInTx(
          repos,
          top.map((item) => ({ task: item.task, project: item.project })),
        );
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            items: top.map((item, idx) => ({
              task: dtos[idx]!,
              score: item.score,
              matchedTerms: item.matchedTerms,
            })),
          },
        };
      });
    },

    async findSimilarTasksForDraft(
      actor: AuditActorContext,
      projectIdRaw: string,
      input: FindSimilarTasksRequest & Record<string, unknown>,
    ): Promise<WorkUseCaseResult<SimilarTasksResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("prj", projectIdRaw)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (!isPlainObject(input) || typeof input.title !== "string") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const trimmedTitle = input.title.trim();
      const description =
        typeof input.description === "string" ? input.description : "";
      if (
        input.excludeTaskId !== undefined &&
        (typeof input.excludeTaskId !== "string" ||
          !isValidEntityId("tsk", input.excludeTaskId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const scope =
        input.scope === "workspace" ? "workspace" : "project";
      const limitRaw =
        typeof input.limit === "number" && Number.isFinite(input.limit)
          ? Math.trunc(input.limit)
          : SIMILAR_TASKS_DEFAULT_LIMIT;
      const limit = Math.min(Math.max(limitRaw, 1), SIMILAR_TASKS_MAX_LIMIT);

      return runRead(async (repos) => {
        const resolved =
          await resolveReadableProjectRefInTx<SimilarTasksResponse>(
            repos,
            actor,
            projectIdRaw,
          );
        if (!resolved.found) {
          return resolved.failure;
        }
        if (trimmedTitle.length === 0) {
          return {
            ok: true,
            data: { contractVersion: CONTRACT_VERSION, items: [] },
          };
        }
        const sourceProject = resolved.project;
        const candidateProjects =
          scope === "workspace"
            ? await repos.projects.listByWorkspace(sourceProject.workspaceId)
            : [sourceProject];
        const allowedProjects = await resolveSimilarTasksAllowedProjectsInTx(
          repos,
          actor,
          sourceProject.workspaceId,
          candidateProjects,
        );
        if (allowedProjects.size === 0) {
          return {
            ok: true,
            data: { contractVersion: CONTRACT_VERSION, items: [] },
          };
        }

        const candidates = await repos.tasks.listSimilarTaskCandidates({
          workspaceId: sourceProject.workspaceId,
          allowedProjectIds: Array.from(allowedProjects.keys()),
          limit: SIMILAR_TASKS_CANDIDATE_CAP,
          ...(input.excludeTaskId
            ? { excludeTaskId: input.excludeTaskId as TaskPublicId }
            : {}),
        });
        const scored: Array<{
          task: TaskRecord;
          project: ProjectRecord;
          score: number;
          matchedTerms: string[];
        }> = [];
        for (const candidate of candidates) {
          if (candidate.triageState === "merged") continue;
          let effProject: ProjectRecord | undefined;
          if (candidate.projectId !== null) {
            effProject = allowedProjects.get(candidate.projectId);
          } else {
            const eff = await resolveTaskEffectiveProject(repos, candidate);
            if (eff && allowedProjects.has(eff.project.id)) {
              effProject = eff.project;
            }
          }
          if (!effProject) continue;
          const sim = scoreSimilarTask(
            { title: trimmedTitle, description },
            { title: candidate.title, description: candidate.description },
          );
          if (sim.score < SIMILAR_TASKS_DEFAULT_MIN_SCORE) continue;
          scored.push({
            task: candidate,
            project: effProject,
            score: sim.score,
            matchedTerms: sim.matchedTerms,
          });
        }
        scored.sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          if (b.task.updatedAt !== a.task.updatedAt) {
            return b.task.updatedAt > a.task.updatedAt ? 1 : -1;
          }
          return b.task.id > a.task.id ? 1 : -1;
        });
        const top = scored.slice(0, limit);
        const dtos = await hydrateTaskDtosInTx(
          repos,
          top.map((item) => ({ task: item.task, project: item.project })),
        );
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            items: top.map((item, idx) => ({
              task: dtos[idx]!,
              score: item.score,
              matchedTerms: item.matchedTerms,
            })),
          },
        };
      });
    },

    async getProjectGithubWebhook(
      actor: AuditActorContext,
      projectIdRaw: string,
    ): Promise<WorkUseCaseResult<ProjectGithubWebhookResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("prj", projectIdRaw)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      return runRead(async (repos) => {
        const resolved =
          await resolveReadableProjectRefInTx<ProjectGithubWebhookResponse>(
            repos,
            actor,
            projectIdRaw,
          );
        if (!resolved.found) {
          return resolved.failure;
        }
        const webhook = await repos.devFlow.findWebhookByProject(
          resolved.project.id,
        );
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            webhook: webhook ? toProjectGithubWebhookDto(webhook) : null,
          },
        };
      });
    },

    async upsertProjectGithubWebhook(
      actor: AuditActorContext,
      projectIdRaw: string,
      input: UpsertProjectGithubWebhookRequest & Record<string, unknown>,
    ): Promise<WorkUseCaseResult<ProjectGithubWebhookResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!deps.secretCipher) {
        return fail(503, "SERVICE_UNAVAILABLE", "error.serviceUnavailable");
      }
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const normalizedRepo = normalizeGithubRepository(
        input.repositoryFullName,
      );
      if (!normalizedRepo) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.expectedVersion !== undefined &&
        (typeof input.expectedVersion !== "number" ||
          !Number.isSafeInteger(input.expectedVersion) ||
          input.expectedVersion < 1)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (input.secret !== undefined) {
        if (
          typeof input.secret !== "string" ||
          input.secret.trim().length < MIN_GITHUB_WEBHOOK_SECRET_LENGTH ||
          input.secret.trim().length > MAX_GITHUB_WEBHOOK_SECRET_LENGTH
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }
      for (const statusField of [
        input.prOpenedStatusId,
        input.prMergedStatusId,
        input.issueClosedStatusId,
      ]) {
        if (
          statusField !== undefined &&
          statusField !== null &&
          (typeof statusField !== "string" || !isValidEntityId("sts", statusField))
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }
      const blocked = await checkAuditBackpressure<ProjectGithubWebhookResponse>(
        "project.github_webhook.upsert",
      );
      if (blocked) return blocked;

      return runWorkTx(trackedUow, async (repos) => {
        const writable =
          await resolveWritableProjectInTx<ProjectGithubWebhookResponse>(
            repos,
            actor,
            projectIdRaw,
            { requireAdmin: true, auditAction: "project.github_webhook.update" },
          );
        if (!writable.ok) {
          return writable.failure;
        }
        const project = writable.project;
        const lockedProject = await repos.projects.findByIdForUpdate(project.id);
        if (!lockedProject) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const statuses = await repos.statuses.listByProject(project.id);
        const statusSet = new Set(statuses.map((s) => s.id));
        const prOpenedStatusId = input.prOpenedStatusId ?? null;
        const prMergedStatusId = input.prMergedStatusId ?? null;
        const issueClosedStatusId = input.issueClosedStatusId ?? null;
        for (const sid of [
          prOpenedStatusId,
          prMergedStatusId,
          issueClosedStatusId,
        ]) {
          if (sid !== null && !statusSet.has(sid)) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
        }

        const existingInTx = await repos.devFlow.findWebhookByProject(
          project.id,
          { forUpdate: true },
        );
        let rawPlainSecretToReturn: string | undefined;
        let secretEncrypted: string | undefined;
        let secretHint: string | undefined;
        const aad = githubWebhookSecretAad(project.workspaceId, project.id);

        if (typeof input.secret === "string") {
          const cleaned = input.secret.trim();
          secretEncrypted = await deps.secretCipher!.encrypt(cleaned, aad);
          secretHint = buildGithubSecretHint(cleaned);
        } else if (!existingInTx || input.rotateSecret === true) {
          rawPlainSecretToReturn = generateWebhookSecret();
          secretEncrypted = await deps.secretCipher!.encrypt(
            rawPlainSecretToReturn,
            aad,
          );
          secretHint = buildGithubSecretHint(rawPlainSecretToReturn);
        }

        const nowIso = deps.clock.now().toISOString();
        const res = await repos.devFlow.upsertWebhook({
          id: existingInTx?.id ?? deps.idGenerator.next("ghw"),
          workspaceId: project.workspaceId,
          projectId: project.id,
          repositoryFullName: normalizedRepo,
          ...(secretEncrypted !== undefined ? { secretEncrypted } : {}),
          ...(secretHint !== undefined ? { secretHint } : {}),
          enabled: input.enabled ?? existingInTx?.enabled ?? true,
          prOpenedStatusId:
            input.prOpenedStatusId !== undefined
              ? prOpenedStatusId
              : (existingInTx?.prOpenedStatusId ?? null),
          prMergedStatusId:
            input.prMergedStatusId !== undefined
              ? prMergedStatusId
              : (existingInTx?.prMergedStatusId ?? null),
          issueClosedStatusId:
            input.issueClosedStatusId !== undefined
              ? issueClosedStatusId
              : (existingInTx?.issueClosedStatusId ?? null),
          triageNewIssues:
            input.triageNewIssues ?? existingInTx?.triageNewIssues ?? false,
          ...(input.expectedVersion !== undefined
            ? { expectedVersion: input.expectedVersion }
            : {}),
          actorUserId: actor.userId!,
          nowIso,
        });
        if (res.kind === "version_conflict") {
          throw new RollbackWorkResultError(
            fail(409, "VERSION_CONFLICT", "error.versionConflict", {
              currentVersion: existingInTx?.version,
            }),
          );
        }
        if (res.kind === "secret_required") {
          throw new RollbackWorkResultError(
            fail(400, "VALIDATION_ERROR", "error.validation"),
          );
        }

        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.github_webhook.updated",
          action: "project.github_webhook.update",
          outcome: "succeeded",
          actor,
          targetType: "github_webhook",
          targetId: res.webhook.id,
          reasonCode: null,
          payload: {
            projectId: project.id,
            webhookId: res.webhook.id,
            repositoryFullName: res.webhook.repositoryFullName,
            enabled: res.webhook.enabled,
            secretRotated: Boolean(secretEncrypted),
            version: res.webhook.version,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            webhook: toProjectGithubWebhookDto(res.webhook),
            ...(rawPlainSecretToReturn
              ? { generatedSecret: rawPlainSecretToReturn }
              : {}),
          },
        };
      });
    },

    async deleteProjectGithubWebhook(
      actor: AuditActorContext,
      projectIdRaw: string,
      expectedVersionRaw: number,
    ): Promise<WorkUseCaseResult<DeleteProjectGithubWebhookResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("prj", projectIdRaw)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        typeof expectedVersionRaw !== "number" ||
        !Number.isSafeInteger(expectedVersionRaw) ||
        expectedVersionRaw < 1
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const blocked =
        await checkAuditBackpressure<DeleteProjectGithubWebhookResponse>(
          "project.github_webhook.delete",
        );
      if (blocked) return blocked;

      return trackedUow.run(async (repos) => {
        const writable =
          await resolveWritableProjectInTx<DeleteProjectGithubWebhookResponse>(
            repos,
            actor,
            projectIdRaw,
            { requireAdmin: true, auditAction: "project.github_webhook.delete" },
          );
        if (!writable.ok) {
          return writable.failure;
        }
        const project = writable.project;
        const lockedProject = await repos.projects.findByIdForUpdate(project.id);
        if (!lockedProject) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const existing = await repos.devFlow.findWebhookByProject(project.id, {
          forUpdate: true,
        });
        if (!existing) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const deleted = await repos.devFlow.deleteWebhook(
          project.id,
          expectedVersionRaw,
        );
        if (deleted === "not_found") {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (deleted === "version_conflict") {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
            currentVersion: existing.version,
          });
        }

        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.github_webhook.deleted",
          action: "project.github_webhook.delete",
          outcome: "succeeded",
          actor,
          targetType: "github_webhook",
          targetId: existing.id,
          reasonCode: null,
          payload: {
            projectId: project.id,
            webhookId: existing.id,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            deletedWebhookId: existing.id,
          },
        };
      });
    },

    async listProjectGithubWebhookDeliveries(
      actor: AuditActorContext,
      projectIdRaw: string,
      limitRaw?: number,
    ): Promise<WorkUseCaseResult<GithubWebhookDeliveryListResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("prj", projectIdRaw)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const limit = Math.min(
        Math.max(
          typeof limitRaw === "number" && Number.isFinite(limitRaw)
            ? Math.trunc(limitRaw)
            : 25,
          1,
        ),
        100,
      );

      return runRead(async (repos) => {
        const resolved =
          await resolveReadableProjectRefInTx<GithubWebhookDeliveryListResponse>(
            repos,
            actor,
            projectIdRaw,
          );
        if (!resolved.found) {
          return resolved.failure;
        }
        const deliveries = await repos.devFlow.listDeliveriesByProject(
          resolved.project.id,
          limit,
        );
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            projectId: resolved.project.id,
            deliveries: deliveries.map(toGithubWebhookDeliveryDto),
          },
        };
      });
    },

    async listTaskGithubLinks(
      actor: AuditActorContext,
      taskRef: string,
    ): Promise<WorkUseCaseResult<TaskGithubLinkListResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      return runRead(async (repos) => {
        const resolved = await resolveTaskRefInTx<TaskGithubLinkListResponse>(
          repos,
          actor,
          taskRef,
          { lockForWrite: false },
        );
        if (!resolved.found) {
          return resolved.failure;
        }
        const readAuthz = await evaluateProjectAuthz(
          repos,
          actor,
          resolved.ctx.effectiveProject,
          {
            resourceType: "task",
            resourceId: resolved.ctx.task.id,
            resourceVersion: resolved.ctx.task.version,
            action: "read",
            legacyAllowed: canReadProject(resolved.ctx.role),
          },
        );
        if (!readAuthz.allowed) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const links = await repos.devFlow.listTaskGithubLinks(
          resolved.ctx.task.id,
        );
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            taskId: resolved.ctx.task.id,
            links: links.map(toTaskGithubLinkDto),
          },
        };
      });
    },

    async receiveGithubWebhook(input: {
      webhookId: string;
      deliveryId: string | undefined;
      eventName: string | undefined;
      signature256: string | undefined;
      rawBodyBytes: Uint8Array;
    }): Promise<WorkUseCaseResult<GithubWebhookReceiveResponse>> {
      if (!deps.secretCipher) {
        return fail(503, "SERVICE_UNAVAILABLE", "error.serviceUnavailable");
      }
      if (!isValidEntityId("ghw", input.webhookId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        !input.deliveryId ||
        !GITHUB_DELIVERY_ID_PATTERN.test(input.deliveryId)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const eventName =
        typeof input.eventName === "string"
          ? input.eventName.trim().toLowerCase()
          : "";
      if (!eventName || eventName.length > 64) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (input.rawBodyBytes.byteLength > MAX_GITHUB_WEBHOOK_BODY_BYTES) {
        return fail(413, "PAYLOAD_TOO_LARGE", "error.payloadTooLarge");
      }

      const preloaded = await runRead(async (repos) => {
        const webhook = await repos.devFlow.findWebhookById(
          input.webhookId as GithubWebhookId,
        );
        if (!webhook || !webhook.enabled) return null;
        const project = await repos.projects.findById(webhook.projectId);
        if (!project || project.deletedAt !== null || project.archivedAt !== null) {
          return null;
        }
        return { webhook, project };
      });
      if (!preloaded) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }

      let plainSecret: string;
      try {
        plainSecret = await deps.secretCipher.decrypt(
          preloaded.webhook.secretEncrypted,
          githubWebhookSecretAad(
            preloaded.webhook.workspaceId,
            preloaded.webhook.projectId,
          ),
        );
      } catch {
        return fail(503, "SERVICE_UNAVAILABLE", "error.serviceUnavailable");
      }

      const sigValid = await verifyGithubWebhookSignature(
        plainSecret,
        input.rawBodyBytes,
        input.signature256,
      );
      if (!sigValid) {
        await trackedUow.run(async (repos) => {
          await appendOutbox(repos, {
            workspaceId: preloaded.project.workspaceId,
            projectId: preloaded.project.id,
            eventType: "github.webhook.signature_invalid",
            action: "github.webhook.verify",
            outcome: "denied",
            actor: {
              userId: null,
              actorType: "system",
              channel: "api",
              clientId: `github-webhook:${preloaded.webhook.id}`,
            },
            targetType: "github_webhook",
            targetId: preloaded.webhook.id,
            reasonCode: "INVALID_SIGNATURE",
            payload: {
              projectId: preloaded.project.id,
              webhookId: preloaded.webhook.id,
              deliveryId: input.deliveryId,
              eventName,
            },
          });
        });
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }

      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(new TextDecoder().decode(input.rawBodyBytes));
      } catch {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (!isPlainObject(parsedBody)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      const payloadSha256 = await computeSha256Hex(input.rawBodyBytes);
      const bodyAction =
        typeof parsedBody.action === "string" ? parsedBody.action : null;
      const bodyRepoObj = isPlainObject(parsedBody.repository)
        ? parsedBody.repository
        : null;
      const payloadRepoNormalized = normalizeGithubRepository(
        bodyRepoObj?.full_name,
      );
      const webhookActor: AuditActorContext = {
        userId: null,
        actorType: "system",
        channel: "api",
        clientId: `github-webhook:${preloaded.webhook.id}`,
      };

      let didRebalance = false;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          return await runWorkTx<GithubWebhookReceiveResponse>(
            trackedUow,
            async (repos) => {
        // Strict lock order: `projects` BEFORE `project_github_webhooks`
        // (matches upsert/deleteProjectGithubWebhook and deleteProjectStatus).
        const project = await repos.projects.findByIdForUpdate(
          preloaded.project.id,
        );
        if (!project || project.deletedAt !== null || project.archivedAt !== null) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const webhook = await repos.devFlow.findWebhookById(
          preloaded.webhook.id,
          { forUpdate: true },
        );
        if (!webhook || !webhook.enabled || webhook.projectId !== project.id) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (webhook.secretEncrypted !== preloaded.webhook.secretEncrypted) {
          return fail(401, "UNAUTHORIZED", "error.unauthorized");
        }

        const prObj =
          eventName === "pull_request" && isPlainObject(parsedBody.pull_request)
            ? parsedBody.pull_request
            : null;
        const issueObj =
          eventName === "issues" && isPlainObject(parsedBody.issue)
            ? parsedBody.issue
            : null;
        const entityObj = prObj ?? issueObj;

        const nowIso = deps.clock.now().toISOString();
        const deliveryRecordId = deps.idGenerator.next("ghd");
        const insertedDelivery = await repos.devFlow.tryInsertDelivery({
          id: deliveryRecordId,
          webhookId: webhook.id,
          workspaceId: project.workspaceId,
          projectId: project.id,
          deliveryId: input.deliveryId!,
          eventName,
          action: bodyAction,
          repositoryFullName: payloadRepoNormalized,
          payloadSha256,
          outcome: "received",
          matchedTaskIds: [],
          transitionedTaskIds: [],
          createdTaskId: null,
          summary: null,
          receivedAt: nowIso,
          processedAt: null,
        });

        if (!insertedDelivery) {
          const existingDelivery =
            await repos.devFlow.findDeliveryByWebhookAndDeliveryId(
              webhook.id,
              input.deliveryId!,
            );
          if (!existingDelivery) {
            return fail(409, "CONFLICT", "error.conflict");
          }
          if (existingDelivery.payloadSha256 !== payloadSha256) {
            return fail(409, "IDEMPOTENCY_CONFLICT", "error.idempotencyConflict");
          }
          if (
            existingDelivery.outcome !== "processed" &&
            existingDelivery.outcome !== "ignored"
          ) {
            return fail(409, "CONFLICT", "error.conflict");
          }
          return {
            ok: true,
            data: {
              contractVersion: CONTRACT_VERSION,
              ok: true,
              deliveryId: existingDelivery.deliveryId,
              outcome:
                existingDelivery.outcome === "ignored"
                  ? "ignored"
                  : "processed",
              replayed: true,
              ...(existingDelivery.summary
                ? { reason: existingDelivery.summary }
                : {}),
              matchedTaskIds: existingDelivery.matchedTaskIds,
              transitionedTaskIds: existingDelivery.transitionedTaskIds,
              createdTaskId: existingDelivery.createdTaskId,
            },
          };
        }

        if (eventName === "ping") {
          await repos.devFlow.updateDeliveryOutcome(insertedDelivery.id, {
            outcome: "processed",
            matchedTaskIds: [],
            transitionedTaskIds: [],
            createdTaskId: null,
            summary: "PING",
            processedAt: nowIso,
          });
          return {
            ok: true,
            data: {
              contractVersion: CONTRACT_VERSION,
              ok: true,
              deliveryId: insertedDelivery.deliveryId,
              outcome: "processed",
              replayed: false,
              matchedTaskIds: [],
              transitionedTaskIds: [],
              createdTaskId: null,
            },
          };
        }

        if (
          !payloadRepoNormalized ||
          payloadRepoNormalized !== webhook.repositoryFullName
        ) {
          await repos.devFlow.updateDeliveryOutcome(insertedDelivery.id, {
            outcome: "ignored",
            matchedTaskIds: [],
            transitionedTaskIds: [],
            createdTaskId: null,
            summary: "REPOSITORY_MISMATCH",
            processedAt: nowIso,
          });
          return {
            ok: true,
            data: {
              contractVersion: CONTRACT_VERSION,
              ok: true,
              deliveryId: insertedDelivery.deliveryId,
              outcome: "ignored",
              replayed: false,
              reason: "REPOSITORY_MISMATCH",
              matchedTaskIds: [],
              transitionedTaskIds: [],
              createdTaskId: null,
            },
          };
        }

        if (eventName !== "pull_request" && eventName !== "issues") {
          await repos.devFlow.updateDeliveryOutcome(insertedDelivery.id, {
            outcome: "ignored",
            matchedTaskIds: [],
            transitionedTaskIds: [],
            createdTaskId: null,
            summary: "UNSUPPORTED_EVENT",
            processedAt: nowIso,
          });
          return {
            ok: true,
            data: {
              contractVersion: CONTRACT_VERSION,
              ok: true,
              deliveryId: insertedDelivery.deliveryId,
              outcome: "ignored",
              replayed: false,
              reason: "UNSUPPORTED_EVENT",
              matchedTaskIds: [],
              transitionedTaskIds: [],
              createdTaskId: null,
            },
          };
        }

        if (
          !entityObj ||
          typeof entityObj.number !== "number" ||
          !Number.isSafeInteger(entityObj.number) ||
          entityObj.number < 1
        ) {
          throw new RollbackWorkResultError(
            fail(400, "VALIDATION_ERROR", "error.validation"),
          );
        }

        const ghNumber = Math.trunc(entityObj.number);
        const ghTitle =
          typeof entityObj.title === "string" ? entityObj.title.trim() : "";
        const ghBody = typeof entityObj.body === "string" ? entityObj.body : "";
        const ghUrl = isSafeHttpsUrl(entityObj.html_url)
          ? entityObj.html_url
          : null;
        const branchName =
          prObj &&
          isPlainObject(prObj.head) &&
          typeof prObj.head.ref === "string"
            ? prObj.head.ref.slice(0, 200)
            : null;

        let linkKind: GithubLinkKind;
        let linkState: GithubLinkState;
        if (eventName === "pull_request" && prObj) {
          linkKind = "pull_request";
          if (prObj.merged === true) {
            linkState = "merged";
          } else if (prObj.state === "closed") {
            linkState = "closed";
          } else if (prObj.draft === true) {
            linkState = "draft";
          } else {
            linkState = "open";
          }
        } else {
          linkKind = "issue";
          linkState = issueObj?.state === "closed" ? "closed" : "open";
        }

        const namespace = await repos.issueKeys.findNamespaceByProjectId(
          project.id,
        );
        const prefixes = namespace
          ? await repos.issueKeys.listPrefixesByNamespace(namespace.id)
          : [];
        const allowedPrefixes = new Set(prefixes.map((p) => p.prefix));
        if (namespace) {
          allowedPrefixes.add(namespace.currentPrefix);
        }

        const candidates = extractIssueKeyCandidates(
          [ghTitle, branchName, ghBody],
          { allowedPrefixes },
        );
        const matchedIdSet = new Set<TaskPublicId>();
        for (const cand of candidates) {
          const resolvedTaskId =
            await repos.issueKeys.findTaskIdByWorkspaceKey(
              project.workspaceId,
              cand.prefix,
              cand.number,
            );
          if (resolvedTaskId) {
            matchedIdSet.add(resolvedTaskId);
          }
          if (matchedIdSet.size >= MAX_GITHUB_WEBHOOK_MATCHED_TASKS) {
            break;
          }
        }

        if (eventName === "issues" || eventName === "pull_request") {
          const existingLinkedIds =
            await repos.devFlow.findLinkedTaskIdsByGithubRef(
              project.id,
              linkKind,
              webhook.repositoryFullName,
              ghNumber,
            );
          for (const lid of existingLinkedIds) {
            matchedIdSet.add(lid);
            if (matchedIdSet.size >= MAX_GITHUB_WEBHOOK_MATCHED_TASKS) {
              break;
            }
          }
        }

        if (matchedIdSet.size > 0) {
          const preLocked = await repos.tasks.findByIds(Array.from(matchedIdSet));
          for (const t of preLocked) {
            if (
              t.triageState === "merged" &&
              t.triageMergedIntoTaskId !== null &&
              matchedIdSet.size < MAX_GITHUB_WEBHOOK_MATCHED_TASKS
            ) {
              matchedIdSet.add(t.triageMergedIntoTaskId);
            }
          }
        }

        const lockedTasks =
          matchedIdSet.size > 0
            ? await repos.tasks.lockByIdsForUpdate(Array.from(matchedIdSet))
            : [];
        const matchedTasks: TaskRecord[] = [];
        for (const t of lockedTasks) {
          const eff = await resolveTaskEffectiveProject(repos, t);
          if (eff && eff.project.id === project.id) {
            matchedTasks.push(t);
          }
        }

        const statuses = await repos.statuses.listByProject(project.id);
        const statusById = new Map<StatusId, ProjectStatusRecord>(
          statuses.map((s) => [s.id, s]),
        );

        let targetStatusId: StatusId | null = null;
        let requireTodoOrNull = false;
        if (
          eventName === "pull_request" &&
          (bodyAction === "opened" ||
            bodyAction === "reopened" ||
            bodyAction === "ready_for_review") &&
          linkState === "open"
        ) {
          targetStatusId = webhook.prOpenedStatusId;
          requireTodoOrNull = true;
        } else if (
          eventName === "pull_request" &&
          bodyAction === "closed" &&
          linkState === "merged"
        ) {
          targetStatusId = webhook.prMergedStatusId;
        } else if (eventName === "issues" && bodyAction === "closed") {
          targetStatusId = webhook.issueClosedStatusId;
        }

        const targetStatus = targetStatusId
          ? statusById.get(targetStatusId) ?? null
          : null;

        const matchedTaskIds: TaskPublicId[] = [];
        const transitionedTaskIds: TaskPublicId[] = [];
        let createdTaskId: TaskPublicId | null = null;

        for (const task of matchedTasks) {
          matchedTaskIds.push(task.id);
          await repos.devFlow.upsertTaskGithubLink({
            id: deps.idGenerator.next("ghl"),
            workspaceId: project.workspaceId,
            projectId: project.id,
            taskId: task.id,
            kind: linkKind,
            repositoryFullName: webhook.repositoryFullName,
            number: ghNumber,
            title: ghTitle || `#${ghNumber}`,
            state: linkState,
            url: ghUrl,
            branchName,
            lastEventAt: nowIso,
            createdAt: nowIso,
            updatedAt: nowIso,
          });

          if (!targetStatus || task.triageState === "merged") {
            continue;
          }
          const currentCategory = task.statusId
            ? (statusById.get(task.statusId)?.category ?? null)
            : null;
          if (
            requireTodoOrNull &&
            task.statusId !== null &&
            currentCategory !== "todo"
          ) {
            continue;
          }
          if (task.statusId === targetStatus.id) {
            continue;
          }

          const completedPatch: { completedAt?: string | null } = {};
          if (targetStatus.category === "done") {
            if (task.completedAt === null) {
              completedPatch.completedAt = nowIso;
            }
          } else if (task.completedAt !== null) {
            completedPatch.completedAt = null;
          }
          const updatedTask = await repos.tasks.update(task.id, {
            statusId: targetStatus.id,
            ...completedPatch,
            updatedAt: nowIso,
          });
          if (!updatedTask) {
            continue;
          }
          transitionedTaskIds.push(updatedTask.id);

          const wasCompleted = isTaskCompleted(task, currentCategory);
          const isNowCompleted = isTaskCompleted(
            updatedTask,
            targetStatus.category,
          );
          if (!wasCompleted && isNowCompleted && onTaskCompletedInTx) {
            await onTaskCompletedInTx(
              repos,
              webhookActor,
              project,
              updatedTask,
              updatedTask.completedAt ?? nowIso,
              didRebalance,
              undefined,
              { bypassWriteAuthz: true },
            );
          }

          const ghOutboxEvent = await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "task.updated",
            action: "task.github_transition",
            outcome: "succeeded",
            actor: webhookActor,
            targetType: "task",
            targetId: updatedTask.id,
            reasonCode: null,
            payload: {
              taskId: updatedTask.id,
              projectId: project.id,
              taskVersion: updatedTask.version,
              source: "github_webhook",
              webhookId: webhook.id,
              deliveryId: insertedDelivery.deliveryId,
              githubEvent: eventName,
              githubAction: bodyAction,
              githubUrl: ghUrl,
              before: {
                statusId: task.statusId,
                assigneeId: task.assigneeId,
              },
              after: {
                statusId: updatedTask.statusId,
                assigneeId: updatedTask.assigneeId,
              },
            },
          });
          await notifyTaskTransitionInTx(repos, deps, {
            workspaceId: project.workspaceId,
            project,
            before: task,
            after: updatedTask,
            wasCompleted,
            isNowCompleted,
            nextStatusName: targetStatus.name,
            actor: webhookActor,
            sourceEventId: ghOutboxEvent.eventId,
            nowIso,
            entryPoint: "api",
            appendOutbox,
          });
        }

        if (
          eventName === "issues" &&
          bodyAction === "opened" &&
          matchedTasks.length === 0 &&
          webhook.triageNewIssues
        ) {
          const defaultStatusId = statuses[0]?.id ?? null;
          const rawTitle = `[GH #${ghNumber}] ${ghTitle || "GitHub Issue"}`;
          const taskTitle = rawTitle.slice(0, 200);
          const taskDescription = [ghUrl ? `GitHub Issue: ${ghUrl}` : "", ghBody]
            .filter(Boolean)
            .join("\n\n")
            .slice(0, 10_000);
          const inserted = await issueKeyHelpers.insertTaskAndIssueKeyInTx(
            repos,
            {
              actor: webhookActor,
              effectiveProject: project,
              storedProjectId: project.id,
              parentTaskId: null,
              statusId: defaultStatusId,
              triageState: "pending",
              title: taskTitle,
              description: taskDescription,
              assigneeId: null,
              dueOn: null,
              creationKind: "create",
              extraPayload: {
                source: "github_webhook",
                webhookId: webhook.id,
                deliveryId: insertedDelivery.deliveryId,
                githubIssueNumber: ghNumber,
                triageState: "pending",
              },
            },
          );
          createdTaskId = inserted.task.id;
          matchedTaskIds.push(inserted.task.id);
          await repos.devFlow.upsertTaskGithubLink({
            id: deps.idGenerator.next("ghl"),
            workspaceId: project.workspaceId,
            projectId: project.id,
            taskId: inserted.task.id,
            kind: "issue",
            repositoryFullName: webhook.repositoryFullName,
            number: ghNumber,
            title: ghTitle || `#${ghNumber}`,
            state: linkState,
            url: ghUrl,
            branchName: null,
            lastEventAt: nowIso,
            createdAt: nowIso,
            updatedAt: nowIso,
          });
        }

        const summary = `${eventName}.${bodyAction ?? "event"}`;
        await repos.devFlow.updateDeliveryOutcome(insertedDelivery.id, {
          outcome: "processed",
          matchedTaskIds,
          transitionedTaskIds,
          createdTaskId,
          summary,
          processedAt: nowIso,
        });

        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "github.webhook.processed",
          action: "github.webhook.process",
          outcome: "succeeded",
          actor: webhookActor,
          targetType: "github_webhook",
          targetId: webhook.id,
          reasonCode: null,
          payload: {
            projectId: project.id,
            webhookId: webhook.id,
            deliveryId: insertedDelivery.deliveryId,
            eventName,
            action: bodyAction,
            matchedTaskIds,
            transitionedTaskIds,
            createdTaskId,
          },
        });

            return {
              ok: true,
              data: {
                contractVersion: CONTRACT_VERSION,
                ok: true,
                deliveryId: insertedDelivery.deliveryId,
                outcome: "processed",
                replayed: false,
                matchedTaskIds,
                transitionedTaskIds,
                createdTaskId,
              },
            };
          });
        } catch (err) {
          if (err instanceof RebalanceRequiredRetryError) {
            didRebalance = true;
            await rebalanceSiblingsInOwnTx(err.projectId, err.parentTaskId);
            continue;
          }
          throw err;
        }
      }
      return fail(409, "CONFLICT", "error.conflict");
    },
  };
}
