import {
  CONTRACT_VERSION,
  validateDashboardLayoutWidgets,
  validateUpdateDashboardLayoutRequest,
  createDefaultDashboardLayout,
  type DashboardAssigneeBreakdownItemDto,
  type DashboardCompletionBreakdownItemDto,
  type DashboardCustomFieldSummaryDto,
  type DashboardDueBucketBreakdownItemDto,
  type DashboardLayoutDto,
  type DashboardLayoutResponse,
  type DashboardStatusBreakdownItemDto,
  type DashboardTaskFilterDto,
  type ProjectDashboardSummaryDto,
  type ProjectDashboardSummaryResponse,
} from "@prood/contracts";
import {
  DEFAULT_WORKSPACE_TIMEZONE,
  TASK_DUE_BUCKETS,
  aggregateCategoricalFieldValues,
  aggregateNumericFieldValues,
  canReadProject,
  resolveTaskFilter,
  type AuditActorContext,
  type CustomFieldValue,
  type ProjectId,
  type ResolvedTaskFilter,
  type StatusId,
  type TaskDueBucket,
  type UserId,
} from "@prood/domain";
import {
  evaluateProjectAuthzInTx,
  hydrateTasksCustomFieldsInTx,
  resolveActorProjectRole,
  type AuthorizationEvaluatorPort,
  type Clock,
  type DashboardLayoutRecord,
  type ProjectRecord,
  type TransactionRepositories,
  type UnitOfWork,
  type WorkUseCaseResult,
} from "@prood/application";

export interface DashboardUseCaseDeps {
  uow: UnitOfWork;
  clock: Clock;
  authzEvaluator?: AuthorizationEvaluatorPort;
}

export interface DashboardSummaryQuery {
  asOfDate?: readonly string[];
  includeSubtasks?: readonly string[];
}

const DUE_BUCKET_LABELS: Record<TaskDueBucket, string> = {
  overdue: "dashboard.due.overdue",
  today: "dashboard.due.today",
  next_7_days: "dashboard.due.next7Days",
  later: "dashboard.due.later",
  none: "dashboard.due.none",
};

function fail<T>(
  status: 400 | 404 | 409,
  code: "VALIDATION_ERROR" | "NOT_FOUND" | "VERSION_CONFLICT",
  messageKey: string,
): WorkUseCaseResult<T> {
  return { ok: false, status, code, messageKey };
}

async function findReadableProject(
  repos: TransactionRepositories,
  actor: AuditActorContext,
  projectId: ProjectId,
  authzEvaluator?: AuthorizationEvaluatorPort,
): Promise<ProjectRecord | null> {
  const project = await repos.projects.findById(projectId);
  if (!project) return null;
  const role = await resolveActorProjectRole(repos, actor.userId, project);
  const authz = await evaluateProjectAuthzInTx({
    evaluator: authzEvaluator,
    repos,
    actor,
    project,
    resourceType: "project",
    resourceId: project.id,
    resourceVersion: project.version,
    action: "aggregate",
    legacyAllowed: canReadProject(role),
    entryPoint: "aggregate",
  });
  return authz.allowed ? project : null;
}

function toLayoutDto(
  projectId: ProjectId,
  userId: UserId,
  record: DashboardLayoutRecord | null,
): DashboardLayoutDto {
  if (!record) {
    return createDefaultDashboardLayout(projectId, userId);
  }
  try {
    if (record.layoutJson === "null") {
      return { ...createDefaultDashboardLayout(projectId, userId), updatedAt: record.updatedAt };
    }
    const parsed = validateDashboardLayoutWidgets(
      JSON.parse(record.layoutJson) as unknown,
    );
    if (!parsed.ok) {
      return { ...createDefaultDashboardLayout(projectId, userId), updatedAt: record.updatedAt };
    }
    return {
      version: 1,
      projectId,
      userId,
      widgets: parsed.widgets,
      updatedAt: record.updatedAt,
      isDefault: false,
    };
  } catch {
    return { ...createDefaultDashboardLayout(projectId, userId), updatedAt: record.updatedAt };
  }
}

export function createDashboardUseCases(deps: DashboardUseCaseDeps) {
  const { uow, clock, authzEvaluator } = deps;

  return {
    async getSummary(
      actor: AuditActorContext,
      projectId: ProjectId,
      query: DashboardSummaryQuery = {},
    ): Promise<WorkUseCaseResult<ProjectDashboardSummaryResponse>> {
      return uow.run(async (repos) => {
        const project = await findReadableProject(repos, actor, projectId, authzEvaluator);
        if (!project) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const taskAggregateAuthz = await evaluateProjectAuthzInTx({
          evaluator: authzEvaluator,
          repos,
          actor,
          project,
          resourceType: "task",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "aggregate",
          legacyAllowed: true,
          entryPoint: "aggregate",
        });
        if (!taskAggregateAuthz.allowed) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const settings = await repos.workspaceSettings.findByWorkspaceId(
          project.workspaceId,
        );
        const timezone = settings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE;
        const resolved = resolveTaskFilter(
          {
            asOfDate: query.asOfDate,
            includeSubtasks: query.includeSubtasks,
          },
          { now: clock.now(), timezone, actorUserId: actor.userId },
        );
        if (!resolved.ok) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const filter: ResolvedTaskFilter = resolved.filter;
        const includeSubtasks = filter.includeSubtasks;
        const aggregate = await repos.dashboard.aggregateProjectTasks(
          project.id,
          filter,
        );
        const baseFilter: DashboardTaskFilterDto = {
          asOfDate: filter.asOfDate,
          includeSubtasks,
        };

        const countsByStatus = new Map<StatusId, number>();
        let noStatusCount = 0;
        for (const entry of aggregate.statusCounts) {
          if (entry.statusId === null) {
            noStatusCount = entry.count;
          } else {
            countsByStatus.set(entry.statusId, entry.count);
          }
        }
        const statuses = await repos.statuses.listByProject(project.id);
        const knownStatusIds = new Set(statuses.map((status) => status.id));
        const byStatus: DashboardStatusBreakdownItemDto[] = statuses.map(
          (status) => ({
            statusId: status.id,
            name: status.name,
            category: status.category,
            position: status.position,
            count: countsByStatus.get(status.id) ?? 0,
            filter: { ...baseFilter, statusIds: [status.id] },
          }),
        );
        for (const [statusId, count] of countsByStatus) {
          if (knownStatusIds.has(statusId)) continue;
          const status = await repos.statuses.findById(statusId);
          byStatus.push({
            statusId,
            name: status?.name ?? statusId,
            category: status?.category ?? null,
            position: status?.position ?? null,
            count,
            filter: { ...baseFilter, statusIds: [statusId] },
          });
        }
        if (noStatusCount > 0) {
          byStatus.push({
            statusId: null,
            name: "No status",
            category: null,
            position: null,
            count: noStatusCount,
            filter: { ...baseFilter, includeNoStatus: true },
          });
        }

        const byDueBucket: DashboardDueBucketBreakdownItemDto[] =
          TASK_DUE_BUCKETS.map((bucket) => ({
            bucket,
            labelKey: DUE_BUCKET_LABELS[bucket],
            count: aggregate.dueBucketCounts[bucket],
            filter: { ...baseFilter, dueBuckets: [bucket] },
          }));

        const byCompletion: DashboardCompletionBreakdownItemDto[] = [
          {
            completion: "open",
            labelKey: "dashboard.completion.open",
            count: aggregate.openTasks,
            filter: { ...baseFilter, completion: "incomplete" },
          },
          {
            completion: "completed",
            labelKey: "dashboard.completion.completed",
            count: aggregate.completedTasks,
            filter: { ...baseFilter, completion: "completed" },
          },
        ];

        const assigneeIds = aggregate.assigneeCounts
          .map((entry) => entry.assigneeId)
          .filter((id): id is UserId => id !== null);
        const users = await repos.users.findByIds(assigneeIds);
        const byAssignee: DashboardAssigneeBreakdownItemDto[] = [];
        let unassignedCount = 0;
        for (const entry of aggregate.assigneeCounts) {
          if (entry.assigneeId === null) {
            unassignedCount = entry.count;
            continue;
          }
          byAssignee.push({
            assigneeId: entry.assigneeId,
            displayName:
              users.get(entry.assigneeId)?.displayName ?? null,
            labelKey: null,
            count: entry.count,
            filter: { ...baseFilter, assigneeIds: [entry.assigneeId] },
          });
        }
        byAssignee.sort((a, b) =>
          (a.displayName ?? "").localeCompare(b.displayName ?? "") ||
          String(a.assigneeId).localeCompare(String(b.assigneeId)),
        );
        byAssignee.push({
          assigneeId: null,
          displayName: null,
          labelKey: "dashboard.assignee.unassigned",
          count: unassignedCount,
          filter: { ...baseFilter, includeUnassigned: true },
        });

        const activeCustomFields = (
          await repos.customFields.listDefinitionsByProject(project.id)
        ).filter(
          (f) =>
            f.deletedAt === null &&
            (f.fieldType === "number" ||
              f.fieldType === "single_select" ||
              f.fieldType === "multi_select" ||
              f.fieldType === "boolean"),
        );
        const customFieldSummaries: DashboardCustomFieldSummaryDto[] = [];
        if (activeCustomFields.length > 0) {
          const allProjectTasks = await repos.tasks.listFilteredByProject(
            project.id,
            filter,
          );
          const hydrated = await hydrateTasksCustomFieldsInTx(
            repos,
            allProjectTasks.map((t) => ({ id: t.id, effectiveProjectId: project.id })),
          );
          for (const def of activeCustomFields) {
            const vals: (CustomFieldValue | null | undefined)[] = allProjectTasks.map(
              (t) => hydrated.get(t.id)?.[def.id],
            );
            if (def.fieldType === "number") {
              const agg = aggregateNumericFieldValues(
                vals.map((v) => (typeof v === "number" ? v : null)),
              );
              customFieldSummaries.push({
                fieldId: def.id,
                libraryFieldId: def.libraryFieldId ?? null,
                name: def.name,
                fieldType: def.fieldType,
                unit: def.unit ?? null,
                populatedCount: agg.populatedCount,
                emptyCount: agg.emptyCount,
                totalCount: agg.totalCount,
                numeric: {
                  sum: agg.sum,
                  avg: agg.avg,
                  min: agg.min,
                  max: agg.max,
                },
              });
            } else if (
              def.fieldType === "single_select" ||
              def.fieldType === "multi_select" ||
              def.fieldType === "boolean"
            ) {
              const agg = aggregateCategoricalFieldValues({
                fieldType: def.fieldType,
                values: vals,
                options: def.options,
              });
              customFieldSummaries.push({
                fieldId: def.id,
                libraryFieldId: def.libraryFieldId ?? null,
                name: def.name,
                fieldType: def.fieldType,
                unit: null,
                populatedCount: agg.populatedCount,
                emptyCount: agg.emptyCount,
                totalCount: agg.totalCount,
                buckets: agg.buckets.map((b) => ({
                  key: b.key,
                  label: b.label,
                  count: b.count,
                  cfFilter: `${def.id}:${b.key}`,
                })),
              });
            }
          }
        }

        const summary: ProjectDashboardSummaryDto = {
          projectId: project.id,
          workspaceId: project.workspaceId,
          asOfDate: filter.asOfDate,
          timezone: filter.timezone,
          includeSubtasks,
          totalTasks: aggregate.totalTasks,
          openTasks: aggregate.openTasks,
          completedTasks: aggregate.completedTasks,
          byStatus,
          byDueBucket,
          byCompletion,
          byAssignee,
          ...(customFieldSummaries.length > 0 ? { customFieldSummaries } : {}),
        };
        return {
          ok: true,
          data: { contractVersion: CONTRACT_VERSION, summary },
        };
      });
    },

    async getLayout(
      actor: AuditActorContext,
      projectId: ProjectId,
    ): Promise<WorkUseCaseResult<DashboardLayoutResponse>> {
      return uow.run(async (repos) => {
        const project = await findReadableProject(repos, actor, projectId, authzEvaluator);
        if (!project || !actor.userId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const record = await repos.dashboard.findLayout(
          project.id,
          actor.userId,
        );
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            layout: toLayoutDto(project.id, actor.userId, record),
          },
        };
      });
    },

    async updateLayout(
      actor: AuditActorContext,
      projectId: ProjectId,
      body: unknown,
    ): Promise<WorkUseCaseResult<DashboardLayoutResponse>> {
      return uow.run(async (repos) => {
        const project = await findReadableProject(repos, actor, projectId, authzEvaluator);
        if (!project || !actor.userId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const validated = validateUpdateDashboardLayoutRequest(body);
        if (!validated.ok) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const { expectedUpdatedAt } = body as { expectedUpdatedAt?: unknown };
        if (expectedUpdatedAt !== null && (typeof expectedUpdatedAt !== "string" || !expectedUpdatedAt)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        await repos.users.findByIdForUpdate?.(actor.userId);
        const current = await repos.dashboard.findLayout(project.id, actor.userId);
        if ((current?.updatedAt ?? null) !== expectedUpdatedAt) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict");
        }
        const nowIso = new Date(Math.max(clock.now().getTime(), current ? Date.parse(current.updatedAt) + 1 : 0)).toISOString();
        const record = await repos.dashboard.upsertLayout({
          workspaceId: project.workspaceId,
          projectId: project.id,
          userId: actor.userId,
          layoutJson: JSON.stringify(validated.widgets),
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            layout: toLayoutDto(project.id, actor.userId, record),
          },
        };
      });
    },

    async resetLayout(
      actor: AuditActorContext,
      projectId: ProjectId,
      expectedUpdatedAt?: unknown,
    ): Promise<WorkUseCaseResult<DashboardLayoutResponse>> {
      return uow.run(async (repos) => {
        const project = await findReadableProject(repos, actor, projectId, authzEvaluator);
        if (!project || !actor.userId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (expectedUpdatedAt !== null && (typeof expectedUpdatedAt !== "string" || !expectedUpdatedAt)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        await repos.users.findByIdForUpdate?.(actor.userId);
        const current = await repos.dashboard.findLayout(project.id, actor.userId);
        if ((current?.updatedAt ?? null) !== expectedUpdatedAt) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict");
        }
        const nowIso = new Date(Math.max(clock.now().getTime(), current ? Date.parse(current.updatedAt) + 1 : 0)).toISOString();
        // Keep the reset revision so an old first-save cannot recreate the layout.
        const record = await repos.dashboard.upsertLayout({
          workspaceId: project.workspaceId, projectId: project.id, userId: actor.userId,
          layoutJson: "null", createdAt: nowIso, updatedAt: nowIso,
        });
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            layout: toLayoutDto(project.id, actor.userId, record),
          },
        };
      });
    },
  };
}

export type DashboardUseCases = ReturnType<typeof createDashboardUseCases>;

