import { nextTimestamp } from "./display-version.js";
import { isCustomFieldOptionColor, MAX_CUSTOM_FIELD_OPTION_LABEL_LENGTH } from "@prood/domain";
import {
  CONTRACT_VERSION,
  type DeleteProjectStatusRequest,
  type DeleteProjectStatusResponse,
  type EnableDevProjectRequest,
  type EnableDevProjectResponse,
  type ProjectDevSettingsResponse,
  type ProjectStatusResponse,
  type UpdateDevProjectSettingsRequest,
  type UpdateProjectStatusRequest,
  type UpdateWorkspaceSettingsRequest,
  type WorkspaceSettingsResponse,
} from "@prood/contracts";
import {
  canManageProject,
  canReadProject,
  computeNextCronFireAt,
  computeNextDigestAt,
  DEFAULT_EMAIL_DIGEST_HOUR,
  DEFAULT_WORKSPACE_TIMEZONE,
  DEV_PROJECT_ENABLE_MAX_TASKS,
  formatIssueKey,
  generateSortOrderBetween,
  isValidEntityId,
  isValidIanaTimezone,
  needsRebalance,
  normalizeDevPrefix,
  type AuditActorContext,
  type CustomFieldValue,
  type CycleId,
  type LocaleCode,
  type ProjectId,
  type SectionId,
  type StatusId,
  type TaskKind,
  type TaskPublicId,
  type TaskTriageState,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type { Delivery } from "../automation.js";
import type {
  IssueKeyNamespaceRecord,
  ProjectRecord,
  ProjectStatusRecord,
  TaskIssueKeyView,
  TaskRecord,
  TransactionRepositories,
} from "../persistence.js";
import { MAX_PARENT_HOPS, movedSubtaskStatusResolver, resolveActorProjectRole } from "../work-helpers.js";
import {
  fail,
  isPlainObject,
  RebalanceRequiredRetryError,
  RollbackWorkResultError,
  runWorkTx,
  toDevProjectSettingsDto,
  toStatusDto,
  toWorkspaceSettingsDto,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";

export function createIssueKeyHelpers(runtime: WorkRuntime) {
  const { deps, appendOutbox, collectDescendantsInTx } = runtime;

  async function partitionMovingSubtreeInTx(
    repos: TransactionRepositories,
    rootTaskId: TaskPublicId,
    targetProjectId: ProjectId,
  ): Promise<{
    movingInheritedDescendants: TaskRecord[];
    detachChildIds: TaskPublicId[];
  }> {
    const moving = new Map<TaskPublicId, TaskRecord>();
    const detach = new Set<TaskPublicId>();
    let frontier: TaskPublicId[] = [rootTaskId];

    for (
      let depth = 0;
      depth < MAX_PARENT_HOPS && frontier.length > 0;
      depth += 1
    ) {
      const children = await repos.tasks.listSubtasksByParentIds(frontier);
      const nextFrontier: TaskPublicId[] = [];
      for (const child of children) {
        if (child.projectId === null) {
          if (!moving.has(child.id)) {
            moving.set(child.id, child);
            nextFrontier.push(child.id);
          }
        } else if (child.projectId !== targetProjectId) {
          // Child explicitly lives in another project (e.g. sourceProject);
          // detach it so parent deletion in targetProject cannot cascade across projects.
          detach.add(child.id);
        }
      }
      frontier = nextFrontier;
    }

    return {
      movingInheritedDescendants: Array.from(moving.values()),
      detachChildIds: Array.from(detach),
    };
  }

  async function remapMovingSubtreeStatusesInTx(
    repos: TransactionRepositories,
    movingDescendants: readonly TaskRecord[],
    sourceProjectId: ProjectId,
    targetProjectId: ProjectId,
    prefetchedTargetStatuses: readonly ProjectStatusRecord[] | undefined,
    nowIso: string,
  ): Promise<void> {
    if (movingDescendants.length === 0) {
      return;
    }
    const [sourceStatuses, targetStatuses] = await Promise.all([
      repos.statuses.listByProject(sourceProjectId),
      prefetchedTargetStatuses
        ? Promise.resolve(prefetchedTargetStatuses)
        : repos.statuses.listByProject(targetProjectId),
    ]);
    const sourceById = new Map<StatusId, ProjectStatusRecord>(
      sourceStatuses.map((s) => [s.id, s]),
    );
    const resolveStatus = movedSubtaskStatusResolver(targetStatuses);

    const groupedByNextStatus = new Map<StatusId | null, TaskPublicId[]>();
    for (const desc of movingDescendants) {
      if (desc.statusId === null) {
        continue;
      }
      const sourceStatus = sourceById.get(desc.statusId);
      const nextStatusId = resolveStatus(sourceStatus);
      if (nextStatusId === desc.statusId) {
        continue;
      }
      const bucket = groupedByNextStatus.get(nextStatusId) ?? [];
      bucket.push(desc.id);
      groupedByNextStatus.set(nextStatusId, bucket);
    }

    for (const [nextStatusId, ids] of groupedByNextStatus) {
      await repos.tasks.updateStatusForTaskIds(ids, nextStatusId, nowIso);
    }
  }

  async function assignMissingKeysForSubtreeInTx(
    repos: TransactionRepositories,
    rootTask: TaskRecord,
    movingInheritedDescendants: readonly TaskRecord[],
    targetProject: ProjectRecord,
    nowIso: string,
  ): Promise<void> {
    await repos.projects.lockForTaskWrite(targetProject.id);
    const namespace = await repos.issueKeys.findNamespaceByProjectId(
      targetProject.id,
    );
    if (!namespace) {
      return;
    }

    const subtreeTasks = [rootTask, ...movingInheritedDescendants];
    const existingKeys = await repos.issueKeys.findByTaskIds(
      subtreeTasks.map((t) => t.id),
    );
    const unkeyed = subtreeTasks
      .filter((t) => !existingKeys.has(t.id))
      .sort((a, b) => {
        if (a.createdAt !== b.createdAt) {
          return a.createdAt < b.createdAt ? -1 : 1;
        }
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
    if (unkeyed.length === 0) {
      return;
    }

    const entries: Array<{
      taskId: TaskPublicId;
      namespaceId: IssueKeyNamespaceRecord["id"];
      issueNumber: number;
      createdAt: string;
    }> = [];
    for (const item of unkeyed) {
      const issueNumber = await repos.issueKeys.allocateNextNumber(namespace.id);
      entries.push({
        taskId: item.id,
        namespaceId: namespace.id,
        issueNumber,
        createdAt: nowIso,
      });
    }
    await repos.issueKeys.createTaskKeys(entries);
  }

  async function insertTaskAndIssueKeyInTx(
    repos: TransactionRepositories,
    params: {
      actor: AuditActorContext;
      effectiveProject: ProjectRecord;
      storedProjectId: ProjectId | null;
      parentTaskId: TaskPublicId | null;
      statusId: StatusId | null;
      sectionId?: SectionId | null;
      cycleId?: CycleId | null;
      triageState?: TaskTriageState;
      title: string;
      description: string;
      assigneeId: UserId | null;
      submittedBy?: UserId;
      estimateHours?: number | null;
      startOn?: string | null;
      dueOn: string | null;
      taskKind?: TaskKind;
      progress?: number;
      completed?: boolean;
      interval?: { left: string | null; right: string };
      creationKind: "create" | "subtask" | "copy";
      copiedFromTaskId?: TaskPublicId;
      rebalanced?: boolean;
      automationCause?: Delivery;
      extraPayload?: Record<string, unknown>;
      afterInsertBeforeOutbox?: (
        task: TaskRecord,
      ) => Promise<{
        afterCustomFields?: Record<string, CustomFieldValue>;
        referenceDate?: string;
      } | void>;
    },
  ): Promise<{
    task: TaskRecord;
    issueKey: TaskIssueKeyView | null;
    event: Awaited<ReturnType<typeof appendOutbox>>;
  }> {
    // Serialize against concurrent enableDevProject() FOR UPDATE lock on the project row.
    await repos.projects.lockForTaskWrite(params.effectiveProject.id);
    const namespace = await repos.issueKeys.findNamespaceByProjectId(
      params.effectiveProject.id,
    );

    let lastSortOrder: string | null;
    if (params.interval) {
      lastSortOrder = params.interval.left;
    } else if (repos.tasks.findLastSortOrder) {
      lastSortOrder = await repos.tasks.findLastSortOrder(
        params.parentTaskId
          ? { parentTaskId: params.parentTaskId }
          : {
              projectId: params.storedProjectId ?? params.effectiveProject.id,
              parentTaskId: null,
            },
      );
    } else {
      const siblings = params.parentTaskId
        ? await repos.tasks.listSubtasks(params.parentTaskId)
        : await repos.tasks.listTopLevelByProject(
            params.storedProjectId ?? params.effectiveProject.id,
          );
      lastSortOrder = siblings[siblings.length - 1]?.sortOrder ?? null;
    }
    const sortOrder = generateSortOrderBetween(lastSortOrder, params.interval?.right ?? null);
    if (sortOrder === null || needsRebalance(sortOrder)) {
      throw new RebalanceRequiredRetryError(
        params.effectiveProject.id,
        params.parentTaskId,
      );
    }

    const nowIso = deps.clock.now().toISOString();
    const taskId = deps.idGenerator.next("tsk");
    const task = await repos.tasks.create({
      id: taskId,
      workspaceId: params.effectiveProject.workspaceId,
      projectId: params.storedProjectId,
      parentTaskId: params.parentTaskId,
      statusId: params.statusId,
      ...(params.sectionId !== undefined ? { sectionId: params.sectionId } : {}),
      ...(params.cycleId !== undefined ? { cycleId: params.cycleId } : {}),
      ...(params.triageState !== undefined
        ? { triageState: params.triageState }
        : {}),
      title: params.title,
      description: params.description,
      assigneeId: params.assigneeId,
      createdBy: params.submittedBy ?? params.actor.userId,
      ...(params.estimateHours != null ? { estimateHours: params.estimateHours } : {}),
      startOn: params.startOn ?? null,
      dueOn: params.dueOn,
      ...(params.completed && { completed: true }),
      position: 0,
      sortOrder,
      ...(params.taskKind !== undefined ? { taskKind: params.taskKind } : {}),
      ...(params.progress !== undefined ? { progress: params.progress } : {}),
      createdAt: nowIso,
    });

    let issueKeyView: TaskIssueKeyView | null = null;
    if (namespace) {
      const issueNumber = await repos.issueKeys.allocateNextNumber(namespace.id);
      await repos.issueKeys.createTaskKeys([
        {
          taskId: task.id,
          namespaceId: namespace.id,
          issueNumber,
          createdAt: nowIso,
        },
      ]);
      issueKeyView = {
        taskId: task.id,
        namespaceId: namespace.id,
        issueNumber,
        currentPrefix: namespace.currentPrefix,
        branchPrefix: namespace.branchPrefix,
        createdAt: nowIso,
      };
    }

    const formattedKey = issueKeyView
      ? formatIssueKey(issueKeyView.currentPrefix, issueKeyView.issueNumber)
      : null;

    const hookPayload = params.afterInsertBeforeOutbox
      ? await params.afterInsertBeforeOutbox(task)
      : undefined;

    const event = await appendOutbox(
      repos,
      {
        workspaceId: params.effectiveProject.workspaceId,
        projectId: params.effectiveProject.id,
        eventType: "task.created",
        action: "task.create",
        outcome: "succeeded",
        actor: params.actor,
        targetType: "task",
        targetId: task.id,
        reasonCode: null,
        payload: {
          taskId: task.id,
          taskVersion: task.version,
          projectId: params.effectiveProject.id,
          projectKind: params.effectiveProject.kind,
          parentTaskId: task.parentTaskId,
          creationKind: params.creationKind,
          ...(task.completedAt && { completedAt: task.completedAt }),
          ...(params.submittedBy ? { submittedBy: params.submittedBy } : {}),
          ...(params.copiedFromTaskId
            ? { copiedFromTaskId: params.copiedFromTaskId }
            : {}),
          ...(params.rebalanced ? { rebalanced: true } : {}),
          issueKey: formattedKey,
          title: task.title,
          statusId: task.statusId,
          sectionId: task.sectionId,
          assigneeId: task.assigneeId,
          taskKind: task.taskKind,
          progress: task.progress,
          ...(hookPayload?.afterCustomFields &&
          Object.keys(hookPayload.afterCustomFields).length > 0
            ? { afterCustomFields: hookPayload.afterCustomFields }
            : {}),
          ...(hookPayload?.referenceDate
            ? { referenceDate: hookPayload.referenceDate }
            : {}),
          ...(params.extraPayload ?? {}),
        },
      },
      undefined,
      params.automationCause,
    );

    return { task, issueKey: issueKeyView, event };
  }

  return {
    partitionMovingSubtreeInTx,
    remapMovingSubtreeStatusesInTx,
    assignMissingKeysForSubtreeInTx,
    insertTaskAndIssueKeyInTx,
  };
}

export type IssueKeyHelpers = ReturnType<typeof createIssueKeyHelpers>;

export function createIssueKeyUseCases(runtime: WorkRuntime) {
  const {
    deps,
    trackedUow,
    appendOutbox,
    collectProjectTasksInTx,
    evaluateProjectAuthz,
    checkAuditBackpressure,
  } = runtime;

  return {
    async getWorkspaceSettings(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
    ): Promise<WorkUseCaseResult<WorkspaceSettingsResponse>> {
      return trackedUow.run(async (repos) => {
        const workspace = await repos.workspaces.findById(workspaceId);
        if (!workspace) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const membership = actor.userId
          ? await repos.memberships.findByWorkspaceAndUser(workspaceId, actor.userId)
          : null;
        if (!membership) {
          await appendOutbox(repos, {
            workspaceId: null,
            projectId: null,
            eventType: "workspace.settings.read.denied",
            action: "workspace.settings.read",
            outcome: "denied",
            actor,
            targetType: "workspace",
            targetId: workspaceId,
            reasonCode: "FORBIDDEN",
            payload: { workspaceId },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const record = await repos.workspaceSettings.findByWorkspaceId(workspaceId);
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            settings: toWorkspaceSettingsDto(workspaceId, record, workspace.updatedAt),
          },
        };
      });
    },

    async updateWorkspaceSettings(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      input: UpdateWorkspaceSettingsRequest & Record<string, unknown>,
    ): Promise<WorkUseCaseResult<WorkspaceSettingsResponse>> {
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const hasEnabled = input.devProjectsEnabled !== undefined;
      const hasLocale = input.defaultLocale !== undefined;
      const hasTimezone = input.timezone !== undefined;
      if (!hasEnabled && !hasLocale && !hasTimezone) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (hasEnabled && typeof input.devProjectsEnabled !== "boolean") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        hasLocale &&
        (typeof input.defaultLocale !== "string" || input.defaultLocale.trim() === "")
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        hasTimezone &&
        (typeof input.timezone !== "string" || !isValidIanaTimezone(input.timezone))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const blocked = await checkAuditBackpressure<WorkspaceSettingsResponse>(
        "workspace.settings.update",
      );
      if (blocked) return blocked;

      return trackedUow.run(async (repos) => {
        const workspace = await (repos.workspaces.findByIdForUpdate?.(workspaceId) ?? repos.workspaces.findById(workspaceId));
        if (!workspace) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const membership = actor.userId
          ? await repos.memberships.findByWorkspaceAndUser(workspaceId, actor.userId)
          : null;
        if (!membership || membership.role !== "admin") {
          await appendOutbox(repos, {
            workspaceId,
            projectId: null,
            eventType: "workspace.settings.update.denied",
            action: "workspace.settings.update",
            outcome: "denied",
            actor,
            targetType: "workspace",
            targetId: workspaceId,
            reasonCode: "FORBIDDEN",
            payload: { workspaceId },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const now = deps.clock.now();
        const previousSettings = await repos.workspaceSettings.findByWorkspaceId(workspaceId);
        const version = previousSettings?.updatedAt ?? workspace.updatedAt;
        if (typeof input.expectedUpdatedAt !== "string" || !input.expectedUpdatedAt) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (input.expectedUpdatedAt !== version) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict");
        }
        const nowIso = nextTimestamp(now.toISOString(), version);
        const previousTimezone =
          previousSettings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE;

        const saved = await repos.workspaceSettings.patch({
          workspaceId,
          ...(hasLocale
            ? { defaultLocale: (input.defaultLocale as string).trim() as LocaleCode }
            : {}),
          ...(hasEnabled ? { devProjectsEnabled: input.devProjectsEnabled as boolean } : {}),
          ...(hasTimezone ? { timezone: input.timezone as string } : {}),
          updatedAt: nowIso,
        });

        // When the workspace timezone changes, immediately recalculate pending
        // `next_run_at` for all enabled scheduled jobs under row locks and bump
        // versions / clear leases so concurrent workers cannot execute stale slots.
        if (
          hasTimezone &&
          saved.timezone !== previousTimezone &&
          repos.schedules?.listEnabledByWorkspaceForUpdate
        ) {
          const enabledJobs = await repos.schedules.listEnabledByWorkspaceForUpdate(
            workspaceId,
          );
          for (const job of enabledJobs) {
            const recomputed = computeNextCronFireAt(
              job.cronExpr,
              now,
              saved.timezone,
            );
            await repos.schedules.updateWithVersion({
              id: job.id,
              expectedVersion: job.version,
              nextRunAt: recomputed ? recomputed.toISOString() : null,
              updatedAt: nowIso,
            });
          }
        }

        // Also recalculate queued digest_pending email timestamps under the new timezone.
        if (
          hasTimezone &&
          saved.timezone !== previousTimezone &&
          repos.notifications?.listDigestPendingUsersByWorkspace
        ) {
          const digestUsers =
            await repos.notifications.listDigestPendingUsersByWorkspace(
              workspaceId,
              nowIso,
            );
          for (const digestUserId of digestUsers) {
            const pref = await repos.notifications.findPreferences(
              workspaceId,
              digestUserId,
            );
            const digestHour = pref?.digestHour ?? DEFAULT_EMAIL_DIGEST_HOUR;
            const nextDigestIso = computeNextDigestAt(
              now,
              digestHour,
              saved.timezone,
            ).toISOString();
            await repos.notifications.reschedulePendingForUser({
              workspaceId,
              userId: digestUserId,
              fromStatus: "digest_pending",
              toStatus: "digest_pending",
              nextAttemptAt: nextDigestIso,
              updatedAt: nowIso,
            });
          }
        }

        await appendOutbox(repos, {
          workspaceId,
          projectId: null,
          eventType: "workspace.settings.updated",
          action: "workspace.settings.update",
          outcome: "succeeded",
          actor,
          targetType: "workspace",
          targetId: workspaceId,
          reasonCode: null,
          payload: {
            workspaceId,
            devProjectsEnabled: saved.devProjectsEnabled,
            defaultLocale: saved.defaultLocale,
            timezone: saved.timezone,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            settings: toWorkspaceSettingsDto(workspaceId, saved, nowIso),
          },
        };
      });
    },

    async getProjectDevSettings(
      actor: AuditActorContext,
      projectId: ProjectId,
    ): Promise<WorkUseCaseResult<ProjectDevSettingsResponse>> {
      return trackedUow.run(async (repos) => {
        const project = await repos.projects.findById(projectId);
        if (!project) {
          return fail(404, "NOT_FOUND", "error.notFound");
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
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.dev_settings.read.denied",
            action: "project.dev_settings.read",
            outcome: "denied",
            actor,
            targetType: "project",
            targetId: project.id,
            reasonCode: readAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: {
              projectId: project.id,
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

        const adminAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "admin",
          legacyAllowed: canManageProject(role),
        });
        const wsSettings = await repos.workspaceSettings.findByWorkspaceId(
          project.workspaceId,
        );
        const statuses = await repos.statuses.listByProject(project.id);
        const namespace = await repos.issueKeys.findNamespaceByProjectId(project.id);
        const prefixes = namespace
          ? await repos.issueKeys.listPrefixesByNamespace(namespace.id)
          : [];

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            allowed: wsSettings?.devProjectsEnabled ?? false,
            canManage: adminAuthz.allowed,
            dev: namespace ? toDevProjectSettingsDto(namespace, prefixes) : null,
            statuses: statuses.map(toStatusDto),
          },
        };
      });
    },

    async enableDevProject(
      actor: AuditActorContext,
      projectId: ProjectId,
      input: EnableDevProjectRequest & Record<string, unknown>,
    ): Promise<WorkUseCaseResult<EnableDevProjectResponse>> {
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const prefix = normalizeDevPrefix(input.prefix);
      if (!prefix) {
        return fail(400, "VALIDATION_ERROR", "error.invalidDevPrefix");
      }
      if (
        input.startStatusId !== undefined &&
        input.startStatusId !== null &&
        (typeof input.startStatusId !== "string" ||
          !isValidEntityId("sts", input.startStatusId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const blocked = await checkAuditBackpressure<EnableDevProjectResponse>(
        "project.dev.enable",
      );
      if (blocked) return blocked;

      return runWorkTx(trackedUow, async (repos) => {
        // Lock the project row FOR UPDATE on Postgres so concurrent task creation waits and never skips keys.
        const project = await repos.projects.findByIdForUpdate(projectId);
        if (!project) {
          return fail(404, "NOT_FOUND", "error.notFound");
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
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.dev_enable.denied",
            action: "project.dev_enable",
            outcome: "denied",
            actor,
            targetType: "project",
            targetId: project.id,
            reasonCode: readAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: {
              projectId: project.id,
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
        const adminAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "admin",
          legacyAllowed: canManageProject(role),
        });
        if (!adminAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.dev_enable.denied",
            action: "project.dev_enable",
            outcome: "denied",
            actor,
            targetType: "project",
            targetId: project.id,
            reasonCode: adminAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: {
              projectId: project.id,
              ...(adminAuthz.deniedByDualEnforcement
                ? {
                    accessKitReasonCode: adminAuthz.reasonCode,
                    policyRevision: adminAuthz.policyRevision,
                  }
                : {}),
            },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const wsSettings = await repos.workspaceSettings.findByWorkspaceId(
          project.workspaceId,
        );
        if (!wsSettings?.devProjectsEnabled) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.dev_enable.denied",
            action: "project.dev_enable",
            outcome: "denied",
            actor,
            targetType: "project",
            targetId: project.id,
            reasonCode: "DEV_PROJECTS_DISABLED",
            payload: { projectId: project.id },
          });
          return fail(403, "FORBIDDEN", "error.devProjectsDisabled");
        }

        const existingNamespace = await repos.issueKeys.findNamespaceByProjectId(project.id);
        if (existingNamespace) {
          return fail(409, "CONFLICT", "error.devProjectAlreadyEnabled");
        }

        const projectStatuses = await repos.statuses.listByProject(project.id);
        let resolvedStartStatusId: StatusId | null = null;
        if (input.startStatusId !== undefined) {
          if (input.startStatusId !== null) {
            const matched = projectStatuses.find((s) => s.id === input.startStatusId);
            if (!matched) {
              return fail(400, "VALIDATION_ERROR", "error.validation");
            }
            resolvedStartStatusId = matched.id;
          }
        } else {
          resolvedStartStatusId =
            projectStatuses.find((s) => s.category === "in_progress")?.id ?? null;
        }

        const prefixOwner = await repos.issueKeys.findPrefixOwner(
          project.workspaceId,
          prefix,
        );
        if (prefixOwner) {
          return fail(409, "CONFLICT", "error.prefixAlreadyInUse");
        }

        const projectTasks = await collectProjectTasksInTx(repos, project.id);
        const existingKeys = await repos.issueKeys.findByTaskIds(
          projectTasks.map((t) => t.id),
        );
        const unkeyedTasks = projectTasks
          .filter((t) => !existingKeys.has(t.id))
          .sort((a, b) => {
            if (a.createdAt !== b.createdAt) {
              return a.createdAt < b.createdAt ? -1 : 1;
            }
            return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
          });

        if (unkeyedTasks.length > DEV_PROJECT_ENABLE_MAX_TASKS) {
          return fail(409, "CONFLICT", "error.conflict");
        }

        const nowIso = deps.clock.now().toISOString();
        if (project.kind !== "development") {
          await repos.projects.updateKind(project.id, "development", nowIso);
        }

        const namespace = await repos.issueKeys.createNamespace({
          id: deps.idGenerator.next("ins"),
          workspaceId: project.workspaceId,
          projectId: project.id,
          currentPrefix: prefix,
          branchPrefix: prefix.toLowerCase(),
          startStatusId: resolvedStartStatusId,
          enabledBy: actor.userId,
          enabledAt: nowIso,
        });

        const reservedPrefix = await repos.issueKeys.reservePrefix({
          workspaceId: project.workspaceId,
          prefix,
          namespaceId: namespace.id,
          createdAt: nowIso,
        });
        if (!reservedPrefix) {
          throw new RollbackWorkResultError(
            fail(409, "CONFLICT", "error.prefixAlreadyInUse"),
          );
        }

        await repos.issueKeys.initCounter(namespace.id, 1 + unkeyedTasks.length);
        await repos.issueKeys.createTaskKeys(
          unkeyedTasks.map((task, idx) => ({
            taskId: task.id,
            namespaceId: namespace.id,
            issueNumber: idx + 1,
            createdAt: nowIso,
          })),
        );

        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.dev_enabled",
          action: "project.dev_enable",
          outcome: "succeeded",
          actor,
          targetType: "project",
          targetId: project.id,
          reasonCode: null,
          payload: {
            projectId: project.id,
            namespaceId: namespace.id,
            prefix: namespace.currentPrefix,
            branchPrefix: namespace.branchPrefix,
            startStatusId: namespace.startStatusId,
            keyedCount: unkeyedTasks.length,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            allowed: true,
            dev: toDevProjectSettingsDto(namespace, [reservedPrefix]),
            keyedCount: unkeyedTasks.length,
          },
        };
      });
    },

    async updateDevProjectSettings(
      actor: AuditActorContext,
      projectId: ProjectId,
      input: UpdateDevProjectSettingsRequest & Record<string, unknown>,
    ): Promise<WorkUseCaseResult<ProjectDevSettingsResponse>> {
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const hasPrefix = input.prefix !== undefined;
      const hasStart = input.startStatusId !== undefined;
      if (!hasPrefix && !hasStart) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      let nextPrefix: string | undefined;
      if (hasPrefix) {
        const normalized = normalizeDevPrefix(input.prefix);
        if (!normalized) {
          return fail(400, "VALIDATION_ERROR", "error.invalidDevPrefix");
        }
        nextPrefix = normalized;
      }

      if (
        hasStart &&
        input.startStatusId !== null &&
        (typeof input.startStatusId !== "string" ||
          !isValidEntityId("sts", input.startStatusId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const blocked = await checkAuditBackpressure<ProjectDevSettingsResponse>(
        "project.dev.settings.update",
      );
      if (blocked) return blocked;

      return runWorkTx(trackedUow, async (repos) => {
        const project = await repos.projects.findByIdForUpdate(projectId);
        if (!project) {
          return fail(404, "NOT_FOUND", "error.notFound");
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
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.dev_settings.update.denied",
            action: "project.dev_settings.update",
            outcome: "denied",
            actor,
            targetType: "project",
            targetId: project.id,
            reasonCode: readAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: {
              projectId: project.id,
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
        const adminAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "admin",
          legacyAllowed: canManageProject(role),
        });
        if (!adminAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.dev_settings.update.denied",
            action: "project.dev_settings.update",
            outcome: "denied",
            actor,
            targetType: "project",
            targetId: project.id,
            reasonCode: adminAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: {
              projectId: project.id,
              ...(adminAuthz.deniedByDualEnforcement
                ? {
                    accessKitReasonCode: adminAuthz.reasonCode,
                    policyRevision: adminAuthz.policyRevision,
                  }
                : {}),
            },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const wsSettings = await repos.workspaceSettings.findByWorkspaceId(
          project.workspaceId,
        );
        if (!wsSettings?.devProjectsEnabled) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.dev_settings.update.denied",
            action: "project.dev_settings.update",
            outcome: "denied",
            actor,
            targetType: "project",
            targetId: project.id,
            reasonCode: "DEV_PROJECTS_DISABLED",
            payload: { projectId: project.id },
          });
          return fail(403, "FORBIDDEN", "error.devProjectsDisabled");
        }

        const currentNamespace = await repos.issueKeys.findNamespaceByProjectIdForUpdate(
          project.id,
        );
        if (!currentNamespace) {
          return fail(409, "CONFLICT", "error.devProjectNotEnabled");
        }

        if (typeof input.expectedUpdatedAt !== "string" || !input.expectedUpdatedAt) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (input.expectedUpdatedAt !== currentNamespace.updatedAt) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict");
        }
        const projectStatuses = await repos.statuses.listByProject(project.id);
        if (hasStart && input.startStatusId !== null) {
          const matched = projectStatuses.find((s) => s.id === input.startStatusId);
          if (!matched) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
        }

        const nowIso = nextTimestamp(deps.clock.now().toISOString(), currentNamespace.updatedAt);
        let prefixChanged = false;
        if (nextPrefix !== undefined && nextPrefix !== currentNamespace.currentPrefix) {
          const owner = await repos.issueKeys.findPrefixOwner(
            project.workspaceId,
            nextPrefix,
          );
          if (owner && owner.namespaceId !== currentNamespace.id) {
            return fail(409, "CONFLICT", "error.prefixAlreadyInUse");
          }
          if (!owner) {
            const reserved = await repos.issueKeys.reservePrefix({
              workspaceId: project.workspaceId,
              prefix: nextPrefix,
              namespaceId: currentNamespace.id,
              createdAt: nowIso,
            });
            if (!reserved) {
              throw new RollbackWorkResultError(
                fail(409, "CONFLICT", "error.prefixAlreadyInUse"),
              );
            }
          }
          prefixChanged = true;
        }

        const updatedNamespace = await repos.issueKeys.updateNamespace(currentNamespace.id, {
          ...(prefixChanged ? { currentPrefix: nextPrefix } : {}),
          ...(hasStart ? { startStatusId: input.startStatusId ?? null } : {}),
          updatedAt: nowIso,
        });
        if (!updatedNamespace) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const allPrefixes = await repos.issueKeys.listPrefixesByNamespace(
          updatedNamespace.id,
        );

        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.dev_settings.updated",
          action: "project.dev_settings.update",
          outcome: "succeeded",
          actor,
          targetType: "project",
          targetId: project.id,
          reasonCode: null,
          payload: {
            projectId: project.id,
            namespaceId: updatedNamespace.id,
            prefix: updatedNamespace.currentPrefix,
            branchPrefix: updatedNamespace.branchPrefix,
            startStatusId: updatedNamespace.startStatusId,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            allowed: true,
            canManage: true,
            dev: toDevProjectSettingsDto(updatedNamespace, allPrefixes),
            statuses: projectStatuses.map(toStatusDto),
          },
        };
      });
    },

    async updateProjectStatus(
      actor: AuditActorContext,
      projectId: ProjectId,
      statusId: StatusId,
      input: UpdateProjectStatusRequest & Record<string, unknown>,
    ): Promise<WorkUseCaseResult<ProjectStatusResponse>> {
      if (actor.channel === "automation") {
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const hasName = input.name !== undefined;
      const hasPosition = input.position !== undefined;
      const { moveToIndex, color } = input;
      if (
        (!hasName && !hasPosition && moveToIndex === undefined && color === undefined) ||
        (color !== undefined && !isCustomFieldOptionColor(color)) ||
        (moveToIndex !== undefined && (hasPosition || !Number.isSafeInteger(moveToIndex) || moveToIndex < 0))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      let nextName: string | undefined;
      if (hasName) {
        if (typeof input.name !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const trimmed = input.name.trim();
        if (!trimmed || trimmed.length > MAX_CUSTOM_FIELD_OPTION_LABEL_LENGTH) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        nextName = trimmed;
      }
      if (
        hasPosition &&
        (typeof input.position !== "number" ||
          !Number.isInteger(input.position) ||
          input.position < 0)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      return trackedUow.run(async (repos) => {
        const project = await repos.projects.findByIdForUpdate(projectId);
        if (!project) {
          return fail(404, "NOT_FOUND", "error.notFound");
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
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.status.update.denied",
            action: "project.status.update",
            outcome: "denied",
            actor,
            targetType: "status",
            targetId: statusId,
            reasonCode: readAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: {
              projectId: project.id,
              statusId,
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
        const adminAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "admin",
          legacyAllowed: canManageProject(role),
        });
        if (!adminAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.status.update.denied",
            action: "project.status.update",
            outcome: "denied",
            actor,
            targetType: "status",
            targetId: statusId,
            reasonCode: adminAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: {
              projectId: project.id,
              statusId,
              ...(adminAuthz.deniedByDualEnforcement
                ? {
                    accessKitReasonCode: adminAuthz.reasonCode,
                    policyRevision: adminAuthz.policyRevision,
                  }
                : {}),
            },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const projectStatuses = await repos.statuses.listByProject(project.id);
        const existingStatus = projectStatuses.find((s) => s.id === statusId);
        if (!existingStatus) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (typeof input.expectedFieldId !== "string" || !isValidEntityId("cfd", input.expectedFieldId) ||
            typeof input.expectedFieldVersion !== "number" || !Number.isSafeInteger(input.expectedFieldVersion) ||
            input.expectedFieldVersion < 1) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (input.expectedFieldId !== existingStatus.fieldId || input.expectedFieldVersion !== existingStatus.fieldVersion) {
          return fail(409, "VERSION_CONFLICT", "error.conflict");
        }
        let orderedIds: StatusId[] | undefined;
        if (moveToIndex !== undefined) {
          if (moveToIndex >= projectStatuses.length) return fail(400, "VALIDATION_ERROR", "error.validation");
          orderedIds = projectStatuses.map(s => s.id).filter(id => id !== statusId);
          orderedIds.splice(moveToIndex, 0, statusId);
        }
        if (
          nextName !== undefined &&
          projectStatuses.some((s) => s.id !== statusId && s.name === nextName)
        ) {
          return fail(409, "CONFLICT", "error.conflict");
        }

        const nowIso = deps.clock.now().toISOString();
        const updated = await repos.statuses.update(statusId, {
          color,
          orderedIds,
          ...(nextName !== undefined ? { name: nextName } : {}),
          ...(hasPosition ? { position: input.position } : {}),
          updatedAt: nowIso,
        });
        if (!updated) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.status.updated",
          action: "project.status.update",
          outcome: "succeeded",
          actor,
          targetType: "status",
          targetId: updated.id,
          reasonCode: null,
          payload: {
            projectId: project.id,
            statusId: updated.id,
            name: updated.name,
            category: updated.category,
            position: updated.position,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            status: toStatusDto(updated),
            statuses: (await repos.statuses.listByProject(project.id)).map(toStatusDto),
          },
        };
      });
    },

    async deleteProjectStatus(
      actor: AuditActorContext,
      projectId: ProjectId,
      statusId: StatusId,
      input: DeleteProjectStatusRequest & Record<string, unknown> = {},
    ): Promise<WorkUseCaseResult<DeleteProjectStatusResponse>> {
      if (actor.channel === "automation") {
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.replacementStatusId !== undefined &&
        input.replacementStatusId !== null &&
        (typeof input.replacementStatusId !== "string" ||
          !isValidEntityId("sts", input.replacementStatusId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      return trackedUow.run(async (repos) => {
        const project = await repos.projects.findByIdForUpdate(projectId);
        if (!project) {
          return fail(404, "NOT_FOUND", "error.notFound");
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
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.status.delete.denied",
            action: "project.status.delete",
            outcome: "denied",
            actor,
            targetType: "status",
            targetId: statusId,
            reasonCode: readAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: {
              projectId: project.id,
              statusId,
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
        const adminAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "admin",
          legacyAllowed: canManageProject(role),
        });
        if (!adminAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.status.delete.denied",
            action: "project.status.delete",
            outcome: "denied",
            actor,
            targetType: "status",
            targetId: statusId,
            reasonCode: adminAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: {
              projectId: project.id,
              statusId,
              ...(adminAuthz.deniedByDualEnforcement
                ? {
                    accessKitReasonCode: adminAuthz.reasonCode,
                    policyRevision: adminAuthz.policyRevision,
                  }
                : {}),
            },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const projectStatuses = await repos.statuses.listByProject(project.id);
        const targetStatus = projectStatuses.find((s) => s.id === statusId);
        if (!targetStatus) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        if (typeof input.expectedFieldId !== "string" || !isValidEntityId("cfd", input.expectedFieldId) ||
            typeof input.expectedFieldVersion !== "number" || !Number.isSafeInteger(input.expectedFieldVersion) ||
            input.expectedFieldVersion < 1) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (input.expectedFieldId !== targetStatus.fieldId || input.expectedFieldVersion !== targetStatus.fieldVersion) {
          return fail(409, "VERSION_CONFLICT", "error.conflict");
        }
        const remaining = projectStatuses.filter((s) => s.id !== statusId);
        let fallbackStatusId: StatusId | null;
        if (input.replacementStatusId !== undefined) {
          if (
            input.replacementStatusId !== null &&
            !remaining.some((s) => s.id === input.replacementStatusId)
          ) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          fallbackStatusId = input.replacementStatusId;
        } else {
          fallbackStatusId =
            remaining.find((s) => s.category === targetStatus.category)?.id ??
            remaining[0]?.id ??
            null;
        }

        const nowIso = deps.clock.now().toISOString();
        const namespace =
          await repos.issueKeys.findNamespaceByProjectIdForUpdate(project.id);
        let nextStartStatusId = namespace?.startStatusId ?? null;
        if (namespace && namespace.startStatusId === statusId) {
          const replacement =
            input.replacementStatusId !== undefined &&
            input.replacementStatusId !== null
              ? (remaining.find((s) => s.id === input.replacementStatusId) ??
                null)
              : null;
          nextStartStatusId =
            replacement && replacement.category !== "done"
              ? replacement.id
              : (remaining.find((s) => s.category === "in_progress")?.id ??
                null);
          await repos.issueKeys.updateNamespace(namespace.id, {
            startStatusId: nextStartStatusId,
            updatedAt: nowIso,
          });
        }

        await repos.tasks.replaceStatusInProject(
          project.id,
          statusId,
          fallbackStatusId,
          nowIso,
        );
        await repos.statuses.deleteById(statusId, nowIso);

        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.status.deleted",
          action: "project.status.delete",
          outcome: "succeeded",
          actor,
          targetType: "status",
          targetId: statusId,
          reasonCode: null,
          payload: {
            projectId: project.id,
            deletedStatusId: statusId,
            fallbackStatusId,
            startStatusId: nextStartStatusId,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            statuses: (await repos.statuses.listByProject(project.id)).map(toStatusDto),
            deletedStatusId: statusId,
            fallbackStatusId,
            startStatusId: nextStartStatusId,
          },
        };
      });
    },
  };
}
