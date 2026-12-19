import {
  CONTRACT_VERSION,
  type InvestmentFlow,
  type InvestmentSnapshot,
  type ProjectOverviewCriterionDto,
  type ProjectOverviewDto,
  type ProjectOverviewGoalDto,
  type ProjectOverviewInvestmentSummaryDto,
  type ProjectOverviewMilestoneDto,
  type ProjectOverviewPortfolioDto,
  type ProjectOverviewRecentNoteDto,
  type ProjectOverviewResourceDto,
  type ProjectOverviewResponse,
  type ProjectOverviewStatusUpdateDto,
  type ReportHighlight,
} from "@prood/contracts";
import {
  canManageProject,
  canReadProject,
  computeProjectOverviewDateSummary,
  deduplicateProjectOverviewRisks,
  DEFAULT_WORKSPACE_TIMEZONE,
  formatDateInTimezone,
  isSafeExternalHttpUrl,
  isTaskCompleted,
  isValidEntityId,
  isValidIsoDate,
  MAX_OVERVIEW_GOALS,
  MAX_OVERVIEW_ITEM_DETAIL,
  MAX_OVERVIEW_ITEM_TITLE,
  MAX_OVERVIEW_RESOURCES,
  MAX_OVERVIEW_SUCCESS_CRITERIA,
  type AuditActorContext,
  type NoteId,
  type ProjectId,
  type StatusCategory,
  type TaskPublicId,
  type UserId,
} from "@prood/domain";
import type {
  NoteRecord,
  ProjectOverviewContentRecord,
  ProjectOverviewResourceRecord,
  ProjectRecord,
  TransactionRepositories,
} from "../persistence.js";
import {
  resolveActorProjectContext,
  resolveTaskEffectiveProject,
} from "../work-helpers.js";
import type { Reports } from "./planning.js";
import {
  fail,
  isPlainObject,
  runWorkTx,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";

const ALLOWED_UPDATE_KEYS = new Set([
  "expectedRevision",
  "startDate",
  "dueDate",
  "goals",
  "successCriteria",
  "resources",
]);

const ALLOWED_GOAL_KEYS = new Set(["id", "title", "detail", "achieved"]);
const ALLOWED_CRITERION_KEYS = new Set(["id", "text", "target", "met"]);
const ALLOWED_RESOURCE_KEYS = new Set([
  "id",
  "kind",
  "title",
  "url",
  "noteId",
  "description",
]);

const ITEM_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

function hasUnexpectedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): boolean {
  return Object.keys(obj).some((k) => !allowed.has(k));
}

function defaultOverviewContent(): ProjectOverviewContentRecord {
  return {
    startDate: null,
    dueDate: null,
    goals: [],
    successCriteria: [],
    resources: [],
  };
}

function summarizeInvestmentSnapshot(
  snapshot: InvestmentSnapshot,
  preferredScenarioId?: string | null,
): {
  cost: number | null;
  days: number | null;
  daysIncomplete: boolean;
  scenarioName: string | null;
} {
  const validPreferred =
    preferredScenarioId &&
    snapshot.plan.scenarios.some((s) => s.id === preferredScenarioId)
      ? preferredScenarioId
      : null;
  const targetId =
    validPreferred ?? snapshot.plan.recommended ?? snapshot.plan.baseline;
  const scenario = snapshot.plan.scenarios.find((s) => s.id === targetId) ?? null;
  const result = snapshot.results.find((r) => r.id === targetId) ?? null;
  let totalDays: number | null = null;
  let hasMissing = false;
  if (result && result.months.length > 0) {
    let sum = 0;
    for (const m of result.months) {
      if (m.missing > 0) hasMissing = true;
      sum += Math.round(m.demand * 100);
    }
    totalDays = hasMissing && sum === 0 ? null : sum / 100;
  }
  return {
    cost: result?.cost ?? null,
    days: totalDays,
    daysIncomplete: hasMissing,
    scenarioName: scenario?.name ?? null,
  };
}

interface VisibleTaskInfo {
  id: TaskPublicId;
  title: string;
  taskKind: string;
  dueOn: string | null;
  startOn: string | null;
  completed: boolean;
  assigneeId: UserId | null;
  isPlacement: boolean;
  isSubtask: boolean;
}

export function createOverviewUseCases(runtime: WorkRuntime) {
  const { deps, trackedUow, evaluateProjectAuthz, appendOutbox } = runtime;

  function runRead<T>(
    fn: (repos: TransactionRepositories) => Promise<T>,
  ): Promise<T> {
    return deps.uow.runReadOnly ? deps.uow.runReadOnly(fn) : deps.uow.run(fn);
  }

  async function canActorReadAggregateProject(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    project: ProjectRecord,
  ): Promise<boolean> {
    const ctx = await resolveActorProjectContext(repos, actor.userId, project);
    if (!ctx || !canReadProject(ctx.role)) return false;
    const projAggregate = await evaluateProjectAuthz(repos, actor, project, {
      resourceType: "project",
      resourceId: project.id,
      resourceVersion: project.version,
      action: "aggregate",
      legacyAllowed: true,
      entryPoint: "aggregate",
      preloadedContext: ctx.preloadedContext,
    });
    if (!projAggregate.allowed) return false;
    const projRead = await evaluateProjectAuthz(repos, actor, project, {
      resourceType: "project",
      resourceId: project.id,
      resourceVersion: project.version,
      action: "read",
      legacyAllowed: true,
      preloadedContext: ctx.preloadedContext,
    });
    if (!projRead.allowed) return false;
    const taskAggregate = await evaluateProjectAuthz(repos, actor, project, {
      resourceType: "task",
      resourceId: project.id,
      resourceVersion: project.version,
      action: "aggregate",
      legacyAllowed: true,
      entryPoint: "aggregate",
      preloadedContext: ctx.preloadedContext,
    });
    return taskAggregate.allowed;
  }

  type PreloadedProjectContext = NonNullable<
    Awaited<ReturnType<typeof resolveActorProjectContext>>
  >["preloadedContext"];

  type CachedProjectAuthz =
    | {
        project: ProjectRecord;
        readable: true;
        preloadedContext: PreloadedProjectContext;
      }
    | {
        project: ProjectRecord;
        readable: false;
        preloadedContext: null;
      };

  async function resolveProjectAuthzCached(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    workspaceId: ProjectRecord["workspaceId"],
    pid: ProjectId,
    projectCache: Map<ProjectId, CachedProjectAuthz | null>,
  ): Promise<CachedProjectAuthz | null> {
    let cached = projectCache.get(pid);
    if (cached === undefined) {
      const target = await repos.projects.findByIdIncludingLifecycle(pid);
      if (!target || target.deletedAt !== null || target.workspaceId !== workspaceId) {
        cached = null;
      } else {
        const ctx = await resolveActorProjectContext(repos, actor.userId, target);
        if (!ctx || !canReadProject(ctx.role)) {
          cached = {
            project: target,
            readable: false,
            preloadedContext: null,
          };
        } else {
          const readProj = await evaluateProjectAuthz(repos, actor, target, {
            resourceType: "project",
            resourceId: target.id,
            resourceVersion: target.version,
            action: "read",
            legacyAllowed: true,
            preloadedContext: ctx.preloadedContext,
          });
          cached = readProj.allowed
            ? {
                project: target,
                readable: true,
                preloadedContext: ctx.preloadedContext,
              }
            : {
                project: target,
                readable: false,
                preloadedContext: null,
              };
        }
      }
      projectCache.set(pid, cached);
    }
    return cached;
  }

  async function classifyActorNoteAccess(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    note: NoteRecord | undefined,
    workspaceId: ProjectRecord["workspaceId"],
    projectCache: Map<ProjectId, CachedProjectAuthz | null>,
    hasWorkspaceMembership: () => Promise<boolean>,
  ): Promise<"readable" | "hidden" | "stale"> {
    if (!note || note.deletedAt !== null || note.workspaceId !== workspaceId) {
      return "stale";
    }
    if (note.projectId === null) {
      return (await hasWorkspaceMembership()) ? "readable" : "hidden";
    }
    const cached = await resolveProjectAuthzCached(
      repos,
      actor,
      workspaceId,
      note.projectId,
      projectCache,
    );
    if (!cached) {
      return "stale";
    }
    if (cached.project.archivedAt !== null || !cached.readable) {
      return "hidden";
    }
    const allowed = (
      await evaluateProjectAuthz(repos, actor, cached.project, {
        resourceType: "note",
        resourceId: note.id,
        resourceVersion: note.version,
        action: "read",
        legacyAllowed: true,
        preloadedContext: cached.preloadedContext,
      })
    ).allowed;
    return allowed ? "readable" : "hidden";
  }

  async function buildOverviewInTx(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    project: ProjectRecord,
    canManage: boolean,
    preloadedContext: NonNullable<Awaited<ReturnType<typeof resolveActorProjectContext>>>["preloadedContext"],
  ): Promise<ProjectOverviewDto> {
    const projectId = project.id;
    const workspaceId = project.workspaceId;

    const [settings, stored, planningRows] = await Promise.all([
      repos.workspaceSettings.findByWorkspaceId(workspaceId),
      repos.projects.readOverview(projectId),
      repos.portfolios.planning([projectId], "reports"),
    ]);

    const timezone = settings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE;
    const today = formatDateInTimezone(deps.clock.now(), timezone);
    const content = stored?.content ?? defaultOverviewContent();

    // 1. Collect visible native tasks (including subtasks) and cross-project placements.
    const visibleTasks = new Map<TaskPublicId, VisibleTaskInfo>();
    const statusCategoryCache = new Map<ProjectId, Map<string, StatusCategory>>();

    const loadStatuses = async (pid: ProjectId): Promise<Map<string, StatusCategory>> => {
      let map = statusCategoryCache.get(pid);
      if (!map) {
        map = new Map(
          (await repos.statuses.listByProject(pid)).map((s) => [s.id, s.category]),
        );
        statusCategoryCache.set(pid, map);
      }
      return map;
    };

    const canListTasks = (
      await evaluateProjectAuthz(repos, actor, project, {
        resourceType: "task",
        resourceId: project.id,
        resourceVersion: project.version,
        action: "list",
        legacyAllowed: true,
        preloadedContext,
        entryPoint: "list",
      })
    ).allowed;

    const projectAuthzCache = new Map<ProjectId, CachedProjectAuthz | null>([
      [project.id, { project, readable: true, preloadedContext }],
    ]);

    const getProjectAuthz = (pid: ProjectId) =>
      resolveProjectAuthzCached(repos, actor, workspaceId, pid, projectAuthzCache);

    let wsMembershipPromise:
      | ReturnType<typeof repos.memberships.findByWorkspaceAndUser>
      | undefined;
    const getWsMembership = () => {
      if (wsMembershipPromise === undefined) {
        wsMembershipPromise = actor.userId
          ? repos.memberships.findByWorkspaceAndUser(workspaceId, actor.userId)
          : Promise.resolve(null);
      }
      return wsMembershipPromise;
    };
    const hasWorkspaceMembership = async () => (await getWsMembership()) !== null;

    if (canListTasks) {
      const [nativeTasks, placements] = await Promise.all([
        runtime.collectProjectTasksInTx(repos, projectId),
        repos.tasks.listPlacements(projectId),
      ]);
      const nativeStatuses = await loadStatuses(projectId);

      for (const task of nativeTasks) {
        if (task.deletedAt !== null) continue;
        const allowed = (
          await evaluateProjectAuthz(repos, actor, project, {
            resourceType: "task",
            resourceId: task.id,
            resourceVersion: task.version,
            action: "read",
            legacyAllowed: true,
            preloadedContext,
            entryPoint: "list",
          })
        ).allowed;
        if (!allowed) continue;
        const completed = isTaskCompleted(
          task,
          task.statusId ? (nativeStatuses.get(task.statusId) ?? null) : null,
        );
        visibleTasks.set(task.id, {
          id: task.id,
          title: task.title,
          taskKind: task.taskKind,
          dueOn: task.dueOn,
          startOn: task.startOn,
          completed,
          assigneeId: task.assigneeId,
          isPlacement: false,
          isSubtask: task.parentTaskId !== null,
        });
      }

      const sourceTaskListCache = new Map<ProjectId, boolean>();
      for (const placement of placements) {
        if (visibleTasks.has(placement.taskId)) continue;
        const sourceAuthz = await getProjectAuthz(placement.sourceProjectId);
        if (
          !sourceAuthz ||
          !sourceAuthz.readable ||
          sourceAuthz.project.archivedAt !== null
        ) {
          continue;
        }
        let canListSource = sourceTaskListCache.get(placement.sourceProjectId);
        if (canListSource === undefined) {
          canListSource = (
            await evaluateProjectAuthz(repos, actor, sourceAuthz.project, {
              resourceType: "task",
              resourceId: sourceAuthz.project.id,
              resourceVersion: sourceAuthz.project.version,
              action: "list",
              legacyAllowed: true,
              preloadedContext: sourceAuthz.preloadedContext,
              entryPoint: "list",
            })
          ).allowed;
          sourceTaskListCache.set(placement.sourceProjectId, canListSource);
        }
        if (!canListSource) continue;
        const allowed = (
          await evaluateProjectAuthz(repos, actor, sourceAuthz.project, {
            resourceType: "task",
            resourceId: placement.taskId,
            resourceVersion: placement.version,
            action: "read",
            legacyAllowed: true,
            preloadedContext: sourceAuthz.preloadedContext,
            entryPoint: "list",
          })
        ).allowed;
        if (!allowed) continue;
        visibleTasks.set(placement.taskId, {
          id: placement.taskId,
          title: placement.title,
          taskKind: placement.taskKind,
          dueOn: placement.dueOn,
          startOn: placement.startOn,
          completed: placement.completed,
          assigneeId: placement.assigneeId,
          isPlacement: true,
          isSubtask: false,
        });
      }
    }

    // 2. Metrics & inferred dates strictly from visible tasks.
    let totalTasks = 0;
    let completedTasks = 0;
    let openTasks = 0;
    let overdueTasks = 0;
    let nativeTaskCount = 0;
    let placementCount = 0;
    let subtaskCount = 0;
    const taskDates: Array<{ startOn: string | null; dueOn: string | null }> = [];
    const milestoneRaw: VisibleTaskInfo[] = [];
    const openTaskIds: TaskPublicId[] = [];
    const overdueRisks: Array<{ taskId: string; title: string; dueOn: string | null }> = [];

    for (const info of visibleTasks.values()) {
      totalTasks += 1;
      if (info.isPlacement) placementCount += 1;
      else nativeTaskCount += 1;
      if (info.isSubtask) subtaskCount += 1;
      if (info.completed) {
        completedTasks += 1;
      } else {
        openTasks += 1;
        openTaskIds.push(info.id);
        if (info.dueOn !== null && info.dueOn < today) {
          overdueTasks += 1;
          overdueRisks.push({
            taskId: info.id,
            title: info.title,
            dueOn: info.dueOn,
          });
        }
      }
      if (info.startOn !== null || info.dueOn !== null) {
        taskDates.push({ startOn: info.startOn, dueOn: info.dueOn });
      }
      if (info.taskKind === "milestone") {
        milestoneRaw.push(info);
      }
    }

    const completionRate =
      totalTasks > 0 ? Math.round((completedTasks / totalTasks) * 100) : 0;

    const dates = computeProjectOverviewDateSummary(
      content.startDate,
      content.dueDate,
      taskDates,
    );

    // 3. Milestones sorted by due date.
    milestoneRaw.sort((a, b) => {
      const da = a.dueOn ?? "9999-12-31";
      const db = b.dueOn ?? "9999-12-31";
      if (da !== db) return da.localeCompare(db);
      return a.id.localeCompare(b.id);
    });

    const assigneeIds = Array.from(
      new Set(
        milestoneRaw
          .map((m) => m.assigneeId)
          .filter((id): id is UserId => id !== null),
      ),
    );
    const userMap =
      assigneeIds.length > 0 ? await repos.users.findByIds(assigneeIds) : new Map();

    const milestones: ProjectOverviewMilestoneDto[] = milestoneRaw.map((m) => ({
      id: m.id,
      title: m.title,
      dueOn: m.dueOn,
      startOn: m.startOn,
      completed: m.completed,
      overdue: !m.completed && m.dueOn !== null && m.dueOn < today,
      assigneeId: m.assigneeId,
      assigneeDisplayName: m.assigneeId
        ? (userMap.get(m.assigneeId)?.displayName ?? null)
        : null,
    }));

    // 4. Status updates & latest report health (reusing /planning reports).
    const reportRecord = planningRows[0];
    const reportsData = (reportRecord?.content as Reports | undefined) ?? {
      draft: null,
      published: [],
    };
    const publishedSorted = [...(reportsData.published ?? [])].sort((a, b) =>
      (b.date ?? "").localeCompare(a.date ?? ""),
    );
    const latestReport = publishedSorted[0] ?? null;

    const reportAuthorIds = Array.from(
      new Set(publishedSorted.slice(0, 10).map((r) => r.author)),
    );
    const reportAuthorMap =
      reportAuthorIds.length > 0
        ? await repos.users.findByIds(reportAuthorIds)
        : new Map();

    const statusUpdates: ProjectOverviewStatusUpdateDto[] = publishedSorted
      .slice(0, 10)
      .map((entry, idx) => {
        const filteredHighlights: ReportHighlight[] = [];
        for (const ref of entry.highlights ?? []) {
          const visible = visibleTasks.get(ref.taskId as TaskPublicId);
          if (!visible) continue;
          filteredHighlights.push({
            taskId: visible.id,
            section: ref.section,
            title: visible.title,
            date: visible.dueOn,
          });
        }
        return {
          id: `${entry.date}:${entry.author}:${idx}`,
          week: entry.date.slice(0, 10),
          health: entry.health,
          summary: entry.progress,
          concerns: entry.concerns,
          next: entry.next,
          publishedAt: entry.date,
          authorName: reportAuthorMap.get(entry.author)?.displayName ?? "",
          highlights: filteredHighlights,
        };
      });

    // 5. Resources & Nobita notes (strictly re-authorized on read; zero leak).
    const noteIdsToCheck = Array.from(
      new Set(
        content.resources
          .filter((r) => r.kind === "note" && r.noteId)
          .map((r) => r.noteId as NoteId),
      ),
    );
    const fetchedNotes =
      noteIdsToCheck.length > 0 ? await repos.notes.findByIds(noteIdsToCheck) : [];
    const noteById = new Map(fetchedNotes.map((n) => [n.id, n]));

    const resources: ProjectOverviewResourceDto[] = [];
    for (const item of content.resources) {
      if (item.kind === "link") {
        if (!item.url || !isSafeExternalHttpUrl(item.url)) continue;
        resources.push({
          id: item.id,
          kind: "link",
          title: item.title,
          url: item.url,
          description: item.description,
        });
      } else if (item.kind === "note" && item.noteId) {
        const note = noteById.get(item.noteId);
        if (!note) continue;
        const access = await classifyActorNoteAccess(
          repos,
          actor,
          note,
          workspaceId,
          projectAuthzCache,
          hasWorkspaceMembership,
        );
        if (access !== "readable") continue;
        resources.push({
          id: item.id,
          kind: "note",
          title: item.title.trim() || note.title,
          noteId: note.id,
          noteProjectId: note.projectId,
          noteUpdatedAt: note.updatedAt,
          description: item.description,
        });
      }
    }

    const rawRecentNotes = await repos.notes.listVisible({
      workspaceId,
      allowedProjectIds: [projectId],
      projectId,
      limit: 10,
    });
    const recentNotes: ProjectOverviewRecentNoteDto[] = [];
    for (const note of rawRecentNotes) {
      if (
        (await classifyActorNoteAccess(
          repos,
          actor,
          note,
          workspaceId,
          projectAuthzCache,
          hasWorkspaceMembership,
        )) === "readable"
      ) {
        recentNotes.push({
          id: note.id,
          projectId: note.projectId,
          title: note.title,
          updatedAt: note.updatedAt,
        });
      }
    }

    // 6. Related portfolios & authorized investment plans.
    const [allPortfolios, wsMembership] = await Promise.all([
      repos.portfolios.listPortfoliosByWorkspace(workspaceId),
      getWsMembership(),
    ]);
    const portfolioLinks =
      allPortfolios.length > 0
        ? await repos.portfolios.listPortfolioProjectLinks(
            allPortfolios.map((p) => p.id),
          )
        : [];
    const matchingPortfolioIds = new Set(
      portfolioLinks
        .filter((link) => link.projectId === projectId)
        .map((link) => link.portfolioId),
    );
    const relatedPortfolios = allPortfolios.filter(
      (p) => !p.deletedAt && matchingPortfolioIds.has(p.id),
    );

    const portfolioOwnerIds = Array.from(
      new Set(
        relatedPortfolios
          .map((p) => p.ownerUserId)
          .filter((id): id is UserId => id !== null),
      ),
    );
    const portfolioOwnerMap =
      portfolioOwnerIds.length > 0
        ? await repos.users.findByIds(portfolioOwnerIds)
        : new Map();

    const wsRole = wsMembership?.role ?? null;
    const canSeeInvestmentMeta = wsRole === "admin" || wsRole === "member";
    let readableWorkspaceProjectIds: Set<ProjectId> | null = null;

    const ensureReadableWorkspaceProjectIds = async () => {
      if (readableWorkspaceProjectIds) return readableWorkspaceProjectIds;
      const set = new Set<ProjectId>();
      const wsProjects = await repos.projects.listByWorkspace(workspaceId, {
        includeArchived: true,
      });
      for (const p of wsProjects) {
        if (await canActorReadAggregateProject(repos, actor, p)) {
          set.add(p.id);
        }
      }
      readableWorkspaceProjectIds = set;
      return set;
    };

    const portfolios: ProjectOverviewPortfolioDto[] = [];
    for (const portfolio of relatedPortfolios) {
      const investments: ProjectOverviewInvestmentSummaryDto[] = [];
      if (canSeeInvestmentMeta && actor.userId) {
        const flows = (await repos.portfolios.investmentFlows(workspaceId, {
          portfolio: portfolio.id,
        })) as InvestmentFlow[];
        if (flows.length > 0) {
          const readableIds = await ensureReadableWorkspaceProjectIds();
          const isAdmin = wsRole === "admin";
          const grants = (snap: InvestmentSnapshot) =>
            isAdmin ||
            snap.plan.owner === actor.userId ||
            snap.plan.readers.includes(actor.userId!);
          const allPlanProjectsReadable = (snap: InvestmentSnapshot) =>
            snap.plan.items.every(
              (item) => !item.projectId || readableIds.has(item.projectId),
            );

          for (const flow of flows) {
            if (flow.links.some((l) => !readableIds.has(l.project))) continue;
            const latest = (await repos.portfolios.investment(
              portfolio.id,
              flow.quarter,
            )) as InvestmentSnapshot | null;
            if (!latest || !grants(latest) || !allPlanProjectsReadable(latest)) {
              continue;
            }
            const approvedSnap =
              flow.stage === "approved"
                ? flow.revision === latest.revision
                  ? latest
                  : ((await repos.portfolios.investment(
                      portfolio.id,
                      flow.quarter,
                      flow.revision,
                    )) as InvestmentSnapshot | null)
                : null;
            if (
              approvedSnap &&
              (!grants(approvedSnap) || !allPlanProjectsReadable(approvedSnap))
            ) {
              continue;
            }
            const currentSummary = summarizeInvestmentSnapshot(latest);
            const approvedSummary = approvedSnap
              ? summarizeInvestmentSnapshot(approvedSnap, flow.adopted)
              : null;
            investments.push({
              quarter: flow.quarter,
              stage: flow.stage,
              approvedRevision: approvedSnap ? approvedSnap.revision : null,
              latestRevision: latest.revision,
              approvedCost: approvedSummary?.cost ?? null,
              currentCost: currentSummary.cost,
              approvedDays: approvedSummary?.days ?? null,
              ...(approvedSummary?.daysIncomplete
                ? { approvedDaysIncomplete: true }
                : {}),
              currentDays: currentSummary.days,
              ...(currentSummary.daysIncomplete
                ? { currentDaysIncomplete: true }
                : {}),
              approvedScenarioName: approvedSummary?.scenarioName ?? null,
              currentScenarioName: currentSummary.scenarioName,
              budget: latest.plan.budget,
            });
          }
          investments.sort((a, b) => b.quarter.localeCompare(a.quarter));
        }
      }

      portfolios.push({
        id: portfolio.id,
        name: portfolio.name,
        color: portfolio.color,
        archivedAt: portfolio.archivedAt ?? null,
        ownerDisplayName: portfolio.ownerUserId
          ? (portfolioOwnerMap.get(portfolio.ownerUserId)?.displayName ?? null)
          : null,
        investments,
      });
    }

    // 7. Risks, issues & blockers (deduplicated; never leaking restricted blocker titles).
    const blockedByTask = new Map<
      TaskPublicId,
      { blockerCount: number; blockerTitles: string[]; hasRestrictedBlocker: boolean }
    >();
    if (openTaskIds.length > 0) {
      const openSet = new Set(openTaskIds);
      const depsRows = await repos.taskDependencies.listByTaskIds(
        workspaceId,
        openTaskIds,
      );
      for (const dep of depsRows) {
        if (!openSet.has(dep.blockedTaskId)) continue;
        const visibleBlocker = visibleTasks.get(dep.blockerTaskId);
        let blockerIncomplete = false;
        let visibleTitle: string | null = null;
        if (visibleBlocker) {
          blockerIncomplete = !visibleBlocker.completed;
          visibleTitle = visibleBlocker.title;
        } else {
          const blockerTask = await repos.tasks.findById(dep.blockerTaskId);
          if (!blockerTask || blockerTask.deletedAt !== null) continue;
          const resolvedBlocker = await resolveTaskEffectiveProject(
            repos,
            blockerTask,
          );
          const blockerProjId = resolvedBlocker?.project.id ?? blockerTask.projectId;
          const blockerProjAuthz = blockerProjId
            ? await getProjectAuthz(blockerProjId)
            : null;
          const blockerStatuses = blockerProjId
            ? await loadStatuses(blockerProjId)
            : new Map<string, StatusCategory>();
          const blockerDone = isTaskCompleted(
            blockerTask,
            blockerTask.statusId
              ? (blockerStatuses.get(blockerTask.statusId) ?? null)
              : null,
          );
          if (blockerDone) continue;
          blockerIncomplete = true;
          if (blockerProjAuthz && blockerProjAuthz.readable) {
            const canReadBlocker = (
              await evaluateProjectAuthz(repos, actor, blockerProjAuthz.project, {
                resourceType: "task",
                resourceId: blockerTask.id,
                resourceVersion: blockerTask.version,
                action: "read",
                legacyAllowed: true,
                preloadedContext: blockerProjAuthz.preloadedContext,
                entryPoint: "list",
              })
            ).allowed;
            if (canReadBlocker) {
              visibleTitle = blockerTask.title;
            }
          }
        }
        if (!blockerIncomplete) continue;
        let entry = blockedByTask.get(dep.blockedTaskId);
        if (!entry) {
          entry = { blockerCount: 0, blockerTitles: [], hasRestrictedBlocker: false };
          blockedByTask.set(dep.blockedTaskId, entry);
        }
        entry.blockerCount += 1;
        if (visibleTitle !== null) {
          if (!entry.blockerTitles.includes(visibleTitle)) {
            entry.blockerTitles.push(visibleTitle);
          }
        } else {
          entry.hasRestrictedBlocker = true;
        }
      }
    }

    const blockedRisks = Array.from(blockedByTask.entries()).map(
      ([taskId, info]) => {
        const task = visibleTasks.get(taskId)!;
        return {
          taskId: task.id,
          title: task.title,
          dueOn: task.dueOn,
          blockerCount: info.blockerCount,
          blockerTitles: info.blockerTitles,
          hasRestrictedBlocker: info.hasRestrictedBlocker,
        };
      },
    );

    const reportConcernTasks: Array<{
      taskId: string;
      title: string;
      dueOn: string | null;
      reportWeek: string;
    }> = [];
    const reportConcernTexts: Array<{
      reportId: string;
      reportWeek: string;
      text: string;
    }> = [];

    if (latestReport) {
      const latestWeek = latestReport.date.slice(0, 10);
      for (const ref of latestReport.highlights ?? []) {
        if (ref.section !== "concerns") continue;
        const visible = visibleTasks.get(ref.taskId as TaskPublicId);
        if (!visible) continue;
        reportConcernTasks.push({
          taskId: visible.id,
          title: visible.title,
          dueOn: visible.dueOn,
          reportWeek: latestWeek,
        });
      }
      if (latestReport.concerns && latestReport.concerns.trim().length > 0) {
        reportConcernTexts.push({
          reportId: `${latestReport.date}:${latestReport.author}`,
          reportWeek: latestWeek,
          text: latestReport.concerns,
        });
      }
    }

    const risks = deduplicateProjectOverviewRisks({
      blocked: blockedRisks,
      overdue: overdueRisks,
      reportConcernTasks,
      reportConcernTexts,
    }).map(({ taskId, ...rest }) =>
      taskId !== undefined ? { ...rest, taskId: taskId as TaskPublicId } : rest,
    );

    return {
      projectId,
      revision: stored?.revision ?? 0,
      updatedAt: stored?.updatedAt ?? null,
      canManage,
      archived: project.archivedAt !== null,
      description: project.description,
      projectVersion: project.version,
      dates,
      statusSummary: {
        projectStatus: project.projectStatus,
        latestReportHealth: latestReport?.health ?? null,
        latestReportWeek: latestReport ? latestReport.date.slice(0, 10) : null,
        latestReportPublishedAt: latestReport?.date ?? null,
      },
      goals: content.goals,
      successCriteria: content.successCriteria,
      metrics: {
        basis: "visible_project_tasks_including_subtasks",
        totalTasks,
        completedTasks,
        openTasks,
        overdueTasks,
        completionRate,
        nativeTaskCount,
        placementCount,
        subtaskCount,
        asOfDate: today,
      },
      milestones,
      statusUpdates,
      hasStatusDraft: Boolean(reportsData.draft),
      reportRevision: reportRecord?.revision ?? 0,
      resources,
      recentNotes,
      portfolios,
      risks,
    };
  }

  return {
    getProjectOverview(
      actor: AuditActorContext,
      projectIdRaw: string,
    ): Promise<WorkUseCaseResult<ProjectOverviewResponse>> {
      return runRead(async (repos) => {
        if (!actor.userId || !isValidEntityId("prj", projectIdRaw)) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const projectId = projectIdRaw as ProjectId;
        const project = await repos.projects.findByIdIncludingLifecycle(projectId);
        if (!project || project.deletedAt !== null) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const ctx = await resolveActorProjectContext(repos, actor.userId, project);
        if (!ctx || !canReadProject(ctx.role)) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const readAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "read",
          legacyAllowed: true,
          preloadedContext: ctx.preloadedContext,
        });
        if (!readAuthz.allowed) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const canManage =
          project.archivedAt === null &&
          canManageProject(ctx.role) &&
          (
            await evaluateProjectAuthz(repos, actor, project, {
              resourceType: "project",
              resourceId: project.id,
              resourceVersion: project.version,
              action: "admin",
              legacyAllowed: true,
              preloadedContext: ctx.preloadedContext,
            })
          ).allowed;

        const overview = await buildOverviewInTx(
          repos,
          actor,
          project,
          canManage,
          ctx.preloadedContext,
        );
        return {
          ok: true,
          data: { contractVersion: CONTRACT_VERSION, overview },
        };
      });
    },

    updateProjectOverview(
      actor: AuditActorContext,
      projectIdRaw: string,
      body: unknown,
    ): Promise<WorkUseCaseResult<ProjectOverviewResponse>> {
      return runWorkTx<ProjectOverviewResponse>(trackedUow, async (repos) => {
        if (!actor.userId || !isValidEntityId("prj", projectIdRaw)) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (!isPlainObject(body) || hasUnexpectedKeys(body, ALLOWED_UPDATE_KEYS)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const expectedRevision = body.expectedRevision;
        if (
          typeof expectedRevision !== "number" ||
          !Number.isSafeInteger(expectedRevision) ||
          expectedRevision < 0
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }

        const startDate = body.startDate ?? null;
        const dueDate = body.dueDate ?? null;
        if (startDate !== null && (typeof startDate !== "string" || !isValidIsoDate(startDate))) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (dueDate !== null && (typeof dueDate !== "string" || !isValidIsoDate(dueDate))) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (startDate !== null && dueDate !== null && startDate > dueDate) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }

        if (!Array.isArray(body.goals) || body.goals.length > MAX_OVERVIEW_GOALS) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const goals: ProjectOverviewGoalDto[] = [];
        const goalIds = new Set<string>();
        for (const item of body.goals) {
          if (!isPlainObject(item) || hasUnexpectedKeys(item, ALLOWED_GOAL_KEYS)) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          if (
            typeof item.id !== "string" ||
            !ITEM_ID_REGEX.test(item.id) ||
            goalIds.has(item.id) ||
            typeof item.title !== "string" ||
            item.title.trim().length === 0 ||
            item.title.trim().length > MAX_OVERVIEW_ITEM_TITLE ||
            typeof item.detail !== "string" ||
            item.detail.length > MAX_OVERVIEW_ITEM_DETAIL ||
            typeof item.achieved !== "boolean"
          ) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          goalIds.add(item.id);
          goals.push({
            id: item.id,
            title: item.title.trim(),
            detail: item.detail.trim(),
            achieved: item.achieved,
          });
        }

        if (
          !Array.isArray(body.successCriteria) ||
          body.successCriteria.length > MAX_OVERVIEW_SUCCESS_CRITERIA
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const successCriteria: ProjectOverviewCriterionDto[] = [];
        const criterionIds = new Set<string>();
        for (const item of body.successCriteria) {
          if (
            !isPlainObject(item) ||
            hasUnexpectedKeys(item, ALLOWED_CRITERION_KEYS)
          ) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          if (
            typeof item.id !== "string" ||
            !ITEM_ID_REGEX.test(item.id) ||
            criterionIds.has(item.id) ||
            typeof item.text !== "string" ||
            item.text.trim().length === 0 ||
            item.text.trim().length > MAX_OVERVIEW_ITEM_TITLE ||
            typeof item.target !== "string" ||
            item.target.length > MAX_OVERVIEW_ITEM_TITLE ||
            typeof item.met !== "boolean"
          ) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          criterionIds.add(item.id);
          successCriteria.push({
            id: item.id,
            text: item.text.trim(),
            target: item.target.trim(),
            met: item.met,
          });
        }

        if (
          !Array.isArray(body.resources) ||
          body.resources.length > MAX_OVERVIEW_RESOURCES
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }

        const projectId = projectIdRaw as ProjectId;
        const project = await repos.projects.findByIdIncludingLifecycle(
          projectId,
          true,
        );
        if (!project || project.deletedAt !== null) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const ctx = await resolveActorProjectContext(repos, actor.userId, project);
        if (!ctx || !canReadProject(ctx.role)) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const readAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "read",
          legacyAllowed: true,
          preloadedContext: ctx.preloadedContext,
        });
        if (!readAuthz.allowed) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (!canManageProject(ctx.role)) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const adminAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "admin",
          legacyAllowed: true,
          preloadedContext: ctx.preloadedContext,
        });
        if (!adminAuthz.allowed) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (project.archivedAt !== null) {
          return fail(409, "CONFLICT", "error.projectArchived");
        }

        const projectAuthzCache = new Map<ProjectId, CachedProjectAuthz | null>([
          [project.id, { project, readable: true, preloadedContext: ctx.preloadedContext }],
        ]);
        let wsMembershipPromise:
          | ReturnType<typeof repos.memberships.findByWorkspaceAndUser>
          | undefined;
        const hasWorkspaceMembership = async () => {
          if (wsMembershipPromise === undefined) {
            wsMembershipPromise = actor.userId
              ? repos.memberships.findByWorkspaceAndUser(project.workspaceId, actor.userId)
              : Promise.resolve(null);
          }
          return (await wsMembershipPromise) !== null;
        };

        const existingOverview = await repos.projects.readOverview(projectId);
        const hiddenPreservedResources: ProjectOverviewResourceRecord[] = [];
        const hiddenResourceIds = new Set<string>();
        if (existingOverview && existingOverview.revision === expectedRevision) {
          const existingNoteIds = Array.from(
            new Set(
              existingOverview.content.resources
                .filter((r) => r.kind === "note" && r.noteId)
                .map((r) => r.noteId as NoteId),
            ),
          );
          const existingNotes =
            existingNoteIds.length > 0
              ? await repos.notes.findByIds(existingNoteIds)
              : [];
          const existingNoteById = new Map(existingNotes.map((n) => [n.id, n]));
          for (const storedRes of existingOverview.content.resources) {
            if (storedRes.kind !== "note" || !storedRes.noteId) continue;
            const note = existingNoteById.get(storedRes.noteId);
            const access = await classifyActorNoteAccess(
              repos,
              actor,
              note,
              project.workspaceId,
              projectAuthzCache,
              hasWorkspaceMembership,
            );
            if (access === "hidden") {
              hiddenPreservedResources.push(storedRes);
              hiddenResourceIds.add(storedRes.id);
            }
          }
        }

        const resources: ProjectOverviewResourceRecord[] = [];
        const resourceIds = new Set<string>();
        for (const item of body.resources) {
          if (
            !isPlainObject(item) ||
            hasUnexpectedKeys(item, ALLOWED_RESOURCE_KEYS)
          ) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          if (
            typeof item.id !== "string" ||
            !ITEM_ID_REGEX.test(item.id) ||
            resourceIds.has(item.id) ||
            hiddenResourceIds.has(item.id) ||
            typeof item.description !== "string" ||
            item.description.length > MAX_OVERVIEW_ITEM_DETAIL ||
            typeof item.title !== "string" ||
            Array.from(item.title).length > MAX_OVERVIEW_ITEM_TITLE
          ) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          resourceIds.add(item.id);
          if (item.kind === "link") {
            if (
              item.title.trim().length === 0 ||
              typeof item.url !== "string" ||
              !isSafeExternalHttpUrl(item.url)
            ) {
              return fail(400, "VALIDATION_ERROR", "error.validation");
            }
            resources.push({
              id: item.id,
              kind: "link",
              title: item.title.trim(),
              url: item.url.trim(),
              description: item.description.trim(),
            });
          } else if (item.kind === "note") {
            if (typeof item.noteId !== "string" || !isValidEntityId("not", item.noteId)) {
              return fail(400, "VALIDATION_ERROR", "error.validation");
            }
            const note = await repos.notes.findById(item.noteId as NoteId);
            if (
              !note ||
              (await classifyActorNoteAccess(
                repos,
                actor,
                note,
                project.workspaceId,
                projectAuthzCache,
                hasWorkspaceMembership,
              )) !== "readable"
            ) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            resources.push({
              id: item.id,
              kind: "note",
              title: item.title.trim(),
              noteId: note.id,
              description: item.description.trim(),
            });
          } else {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
        }

        if (hiddenPreservedResources.length > 0) {
          resources.push(...hiddenPreservedResources);
        }
        if (resources.length > MAX_OVERVIEW_RESOURCES) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }

        const nowIso = deps.clock.now().toISOString();
        const saved = await repos.projects.saveOverview({
          projectId,
          expectedRevision,
          content: {
            startDate,
            dueDate,
            goals,
            successCriteria,
            resources,
          },
          updatedAt: nowIso,
        });
        if (!saved) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict");
        }

        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.updated",
          action: "project.update",
          outcome: "succeeded",
          actor,
          targetType: "project",
          targetId: project.id,
          reasonCode: null,
          payload: {
            projectId: project.id,
            changes: ["overview"],
            overviewRevision: saved.revision,
          },
        });

        const overview = await buildOverviewInTx(
          repos,
          actor,
          project,
          true,
          ctx.preloadedContext,
        );
        return {
          ok: true,
          data: { contractVersion: CONTRACT_VERSION, overview },
        };
      });
    },
  };
}
