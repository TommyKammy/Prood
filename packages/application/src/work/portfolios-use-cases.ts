import { compareInvestments, type InvestmentPlan } from "@prood/domain";
import type { InvestmentFlow, InvestmentResponse, InvestmentReview, InvestmentSnapshot } from "@prood/contracts";
import { portfolioInsights } from "./portfolio-insights.js";
import { investmentOperations, sameScheduleDates } from "./investment-workflow.js";
import { lockSources, validInvestment } from "./investments.js";
import {
  CONTRACT_VERSION,
  type DeletePortfolioResponse,
  type MemberWorkloadDto,
  type PortfolioCustomFieldProjectBreakdownDto,
  type PortfolioCustomFieldRollupDto,
  type PortfolioDto, type PortfolioReviewTask,
  type PortfolioListResponse,
  type PortfolioProjectRollupDto,
  type PortfolioResponse,
  type PortfolioRollupResponse,
  type PortfolioSummaryTotalsDto,
  type UserCapacityDto,
  type UserCapacityListResponse,
  type UserCapacityResponse,
  type WorkspaceWorkloadResponse,
  type WorkloadTaskDto,
} from "@prood/contracts";
import {
  canReadProject, addDaysToIsoDate,
  aggregateCategoricalFieldValues,
  aggregateNumericFieldValues,
  resolveCrossProjectFieldKey,
  computeCapacityUtilization, workloadHours, matchesTaskDueFilter,
  getTaskDueWeekBounds,
  type CustomFieldValue,
  type ResolvedTaskFilter,
  DEFAULT_TASK_HOURS,
  DEFAULT_USER_WEEKLY_CAPACITY_HOURS,
  DEFAULT_USER_WEEKLY_CAPACITY_TASKS,
  DEFAULT_WORKSPACE_TIMEZONE,
  isPortfolioColor,
  isValidEntityId,
  MAX_PORTFOLIOS_PER_WORKSPACE,
  MAX_PROJECTS_PER_PORTFOLIO,
  PROJECT_HEALTH_STATUSES,
  resolveEffectiveProjectRole,
  resolveTaskFilter,
  validatePortfolioDescription,
  validatePortfolioName,
  validateUserCapacityInput,
  type AuditActorContext,
  type PortfolioColor,
  type PortfolioId,
  type ProjectHealthStatus,
  type ProjectId,
  type TaskDueBucket,
  type UserId,
  type WorkspaceId,
  type WorkspaceRole,
} from "@prood/domain";
import type {
  PortfolioRecord,
  ProjectRecord,
  TransactionRepositories,
  UserCapacityRecord,
} from "../persistence.js";
import {
  evaluateProjectAuthzInTx,
} from "../work-helpers.js";
import {
  fail,
  isPlainObject,
  RollbackWorkResultError,
  runWorkTx,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";

function hasUnexpectedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): boolean {
  return Object.keys(obj).some((k) => !allowed.has(k));
}

const ALLOWED_CREATE_PORTFOLIO_KEYS = new Set([
  "name",
  "description",
  "color",
  "ownerUserId",
  "projectIds",
]);

const ALLOWED_UPDATE_PORTFOLIO_KEYS = new Set([
  "archived",
  "expectedVersion",
  "name",
  "description",
  "color",
  "ownerUserId",
]);

const ALLOWED_SET_PROJECTS_KEYS = new Set(["expectedVersion", "projectIds"]);

const ALLOWED_UPSERT_CAPACITY_KEYS = new Set([
  "expectedVersion",
  "weeklyCapacityTasks",
  "weeklyCapacityHours",
  "defaultTaskHours",
]);

function round1(val: number): number {
  return Math.round(val * 10) / 10;
}

function emptyDueBuckets(): Record<TaskDueBucket, number> {
  return {
    overdue: 0,
    today: 0,
    next_7_days: 0,
    later: 0,
    none: 0,
  };
}

function emptyStatusBreakdown(): Record<ProjectHealthStatus | "unset", number> {
  return {
    on_track: 0,
    at_risk: 0,
    off_track: 0,
    on_hold: 0,
    complete: 0,
    dropped: 0,
    unset: 0,
  };
}

/**
 * Builds Stage 5B PR 39 Portfolio & Capacity use cases sharing Dashboard's
 * project/task authorization and single-snapshot aggregation semantics (`AC-37`).
 */
export function createPortfolioUseCases(runtime: WorkRuntime) {
  const { deps, trackedUow, appendOutbox, checkAuditBackpressure } = runtime;

  function runRead<T>(
    fn: (repos: TransactionRepositories) => Promise<T>,
  ): Promise<T> {
    return deps.uow.runReadOnly ? deps.uow.runReadOnly(fn) : deps.uow.run(fn);
  }

  type DetailReadChecks = Map<ProjectId, (id: string, version: number) => Promise<boolean>>;

  async function resolveReadableAggregateProjectsInTx(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    workspaceId: WorkspaceId,
    options?: {
      readonly includeArchived?: boolean;
      readonly liveProjectIdsOut?: Set<ProjectId>;
      readonly detailReadChecks?: DetailReadChecks;
    },
  ): Promise<Map<ProjectId, ProjectRecord>> {
    const [candidates, actorUser, wsMembership, projectMembershipsMap] =
      await Promise.all([
        repos.projects.listByWorkspace(workspaceId, {
          includeArchived: options?.includeArchived ?? false,
        }),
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
    const readableMap = new Map<ProjectId, ProjectRecord>();
    for (const project of candidates) {
      options?.liveProjectIdsOut?.add(project.id);
      const pm =
        actorActive && actor.userId
          ? projectMembershipsMap
            ? (projectMembershipsMap.get(project.id) ?? null)
            : await repos.projects.findMembership(project.id, actor.userId)
          : null;
      const projectMembershipRole = pm?.role ?? null;
      const role = actorActive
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

      const projAuthz = await evaluateProjectAuthzInTx({
        evaluator: deps.authzEvaluator,
        repos,
        actor,
        project,
        resourceType: "project",
        resourceId: project.id,
        resourceVersion: project.version,
        action: "aggregate",
        legacyAllowed: canReadProject(role),
        entryPoint: "aggregate",
        preloadedContext,
      });
      if (!projAuthz.allowed || !canReadProject(role)) continue;
      const readable = await evaluateProjectAuthzInTx({
        evaluator: deps.authzEvaluator, repos, actor, project,
        resourceType: "project", resourceId: project.id, resourceVersion: project.version,
        action: "read", legacyAllowed: true, preloadedContext,
      });
      if (!readable.allowed) continue;

      const taskAuthz = await evaluateProjectAuthzInTx({
        evaluator: deps.authzEvaluator,
        repos,
        actor,
        project,
        resourceType: "task",
        resourceId: project.id,
        resourceVersion: project.version,
        action: "aggregate",
        legacyAllowed: true,
        entryPoint: "aggregate",
        preloadedContext,
      });
      if (!taskAuthz.allowed) continue;

      if (options?.detailReadChecks) {
        const listAuthz = await evaluateProjectAuthzInTx({
          evaluator: deps.authzEvaluator,
          repos,
          actor,
          project,
          resourceType: "task",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "list",
          legacyAllowed: canReadProject(role),
          entryPoint: "list",
          preloadedContext,
        });
        if (listAuthz.allowed) {
          options.detailReadChecks.set(project.id, async (resourceId, resourceVersion) =>
            (await evaluateProjectAuthzInTx({
              evaluator: deps.authzEvaluator, repos, actor, project,
              resourceType: "task", resourceId, resourceVersion,
              action: "read", legacyAllowed: canReadProject(role), preloadedContext,
            })).allowed,
          );
        }
      }
      readableMap.set(project.id, project);
    }
    return readableMap;
  }

  async function resolveWorkspaceMemberContextInTx<T>(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    workspaceIdRaw: string,
  ): Promise<
    | {
        ok: true;
        workspaceId: WorkspaceId;
        role: WorkspaceRole;
      }
    | { ok: false; failure: WorkUseCaseResult<T> }
  > {
    if (!actor.userId || !isValidEntityId("wks", workspaceIdRaw)) {
      return { ok: false, failure: fail(404, "NOT_FOUND", "error.notFound") };
    }
    const workspaceId = workspaceIdRaw as WorkspaceId;
    const [workspace, user, membership] = await Promise.all([
      repos.workspaces.findById(workspaceId),
      repos.users.findById(actor.userId),
      repos.memberships.findByWorkspaceAndUser(workspaceId, actor.userId),
    ]);
    if (!workspace || !user || user.disabledAt !== null || !membership) {
      return { ok: false, failure: fail(404, "NOT_FOUND", "error.notFound") };
    }
    return { ok: true, workspaceId, role: membership.role };
  }

  async function resolveUserNamesMapInTx(
    repos: TransactionRepositories,
    userIds: readonly (UserId | null | undefined)[],
  ): Promise<Map<UserId, string>> {
    const uniqueIds = Array.from(
      new Set(userIds.filter((id): id is UserId => typeof id === "string")),
    );
    const map = new Map<UserId, string>();
    if (uniqueIds.length === 0) return map;
    const users = await repos.users.findByIds(uniqueIds);
    for (const user of users.values()) {
      map.set(user.id, user.displayName);
    }
    return map;
  }

  function toPortfolioDto(
    record: PortfolioRecord,
    readableProjectIds: ProjectId[],
    ownerDisplayName: string | null,
  ): PortfolioDto {
    return {
      id: record.id,
      ...(record.archivedAt && { archivedAt: record.archivedAt }),
      workspaceId: record.workspaceId,
      name: record.name,
      description: record.description,
      color: record.color,
      ownerUserId: record.ownerUserId,
      ownerDisplayName,
      projectIds: readableProjectIds,
      projectCount: readableProjectIds.length,
      version: record.version,
      createdBy: record.createdBy,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  async function setProjectsInTx(repos: TransactionRepositories, params: {
    batch?: boolean;
    actor: AuditActorContext; workspaceId: string; portfolioId: string; input: unknown;
  }): Promise<WorkUseCaseResult<PortfolioResponse>> {
    if (!isValidEntityId("ptf", params.portfolioId)) {
      return fail(404, "NOT_FOUND", "error.notFound");
    }
    if (
      !isPlainObject(params.input) ||
      hasUnexpectedKeys(params.input, ALLOWED_SET_PROJECTS_KEYS)
    ) {
      return fail(400, "VALIDATION_ERROR", "error.validation");
    }
    const expectedVersion = params.input.expectedVersion;
    if (
      typeof expectedVersion !== "number" ||
      !Number.isInteger(expectedVersion) ||
      expectedVersion < 1 ||
      !Array.isArray(params.input.projectIds)
    ) {
      return fail(400, "VALIDATION_ERROR", "error.validation");
    }
    const requestedIds: ProjectId[] = [];
    const seen = new Set<string>();
    for (const rawPid of params.input.projectIds) {
      if (typeof rawPid !== "string" || !isValidEntityId("prj", rawPid)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (!seen.has(rawPid)) {
        seen.add(rawPid);
        requestedIds.push(rawPid as ProjectId);
      }
    }
    if (requestedIds.length > MAX_PROJECTS_PER_PORTFOLIO) {
      return fail(400, "VALIDATION_ERROR", "error.validation");
    }
    const wsCtx = await resolveWorkspaceMemberContextInTx<PortfolioResponse>(
      repos,
      params.actor,
      params.workspaceId,
    );
    if (!wsCtx.ok) return wsCtx.failure;

    const existing = await repos.portfolios.findPortfolioById(
      params.portfolioId as PortfolioId,
      { forUpdate: true },
    );
    if (!existing || existing.archivedAt || existing.workspaceId !== wsCtx.workspaceId) {
      return fail(404, "NOT_FOUND", "error.notFound");
    }

    if (wsCtx.role === "viewer") {
      await appendOutbox(repos, {
        workspaceId: wsCtx.workspaceId,
        projectId: null,
        eventType: "portfolio.projects.update",
        action: "portfolio.projects.update",
        outcome: "denied",
        actor: params.actor,
        targetType: params.batch ? "workspace" : "portfolio",
        targetId: params.batch ? wsCtx.workspaceId : existing.id,
        reasonCode: "FORBIDDEN",
        payload: params.batch ? {} : { workspaceId: wsCtx.workspaceId, portfolioId: existing.id },
      });
      return fail(403, "FORBIDDEN", "error.forbidden");
    }

    const liveProjectIds = new Set<ProjectId>();
    const readableProjects = await resolveReadableAggregateProjectsInTx(
      repos,
      params.actor,
      wsCtx.workspaceId,
      { includeArchived: true, liveProjectIdsOut: liveProjectIds },
    );
    for (const pid of requestedIds) {
      if (!readableProjects.has(pid)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
    }

    // Preserve only live unreadable private project links already in the portfolio
    // so non-admin updates never silently strip private projects they cannot see,
    // while logically deleted projects (absent from liveProjectIds) are pruned.
    const currentLinks = await repos.portfolios.listPortfolioProjectLinks([
      existing.id,
    ]);
    const hiddenPreservedIds = currentLinks
      .filter(
        (l) =>
          liveProjectIds.has(l.projectId) && !readableProjects.has(l.projectId),
      )
      .map((l) => l.projectId);
    // Enforce MAX_PROJECTS_PER_PORTFOLIO against visible requestedIds only (when
    // hidden private projects are preserved), preventing an exact hidden-count oracle.
    if (
      requestedIds.length > MAX_PROJECTS_PER_PORTFOLIO ||
      (hiddenPreservedIds.length === 0 &&
        requestedIds.length > MAX_PROJECTS_PER_PORTFOLIO)
    ) {
      return fail(400, "VALIDATION_ERROR", "error.validation");
    }
    const mergedIds = [...requestedIds, ...hiddenPreservedIds];

    const nowIso = deps.clock.now().toISOString();
    const replaced = await repos.portfolios.replacePortfolioProjects(
      existing.id,
      wsCtx.workspaceId,
      mergedIds,
      expectedVersion,
      nowIso,
    );
    if (replaced.kind === "not_found") {
      return fail(404, "NOT_FOUND", "error.notFound");
    }
    if (replaced.kind === "version_conflict") {
      throw new RollbackWorkResultError(
        fail(409, "VERSION_CONFLICT", "error.versionConflict", {
          currentVersion: existing.version,
        }),
      );
    }
    if (replaced.kind !== "updated") {
      throw new RollbackWorkResultError(
        fail(409, "CONFLICT", "error.conflict"),
      );
    }

    const ownerNames = await resolveUserNamesMapInTx(repos, [
      replaced.portfolio.ownerUserId,
    ]);

    await appendOutbox(repos, {
      workspaceId: wsCtx.workspaceId,
      projectId: null,
      eventType: "portfolio.projects.updated",
      action: "portfolio.projects.update",
      outcome: "succeeded",
      actor: params.actor,
      targetType: "portfolio",
      targetId: existing.id,
      reasonCode: null,
      payload: {
        workspaceId: wsCtx.workspaceId,
        portfolioId: existing.id,
        projectCount:
          wsCtx.role === "admin" ? mergedIds.length : requestedIds.length,
      },
    });

    return {
      ok: true,
      data: {
        contractVersion: CONTRACT_VERSION,
        portfolio: toPortfolioDto(
          replaced.portfolio,
          requestedIds,
          replaced.portfolio.ownerUserId
            ? (ownerNames.get(replaced.portfolio.ownerUserId) ?? null)
            : null,
        ),
      },
    };
  }

  return {
    ...portfolioInsights(runtime, resolveReadableAggregateProjectsInTx, resolveUserNamesMapInTx),
    ...investmentOperations(runtime, resolveReadableAggregateProjectsInTx),

    async investmentComparison(actor: AuditActorContext, workspace: string, portfolio: string, quarter: string,
      version?: string, change?: { body: unknown }): Promise<WorkUseCaseResult<InvestmentResponse>> {
      const denied = () => fail(404, "NOT_FOUND", "error.notFound");
      const invalid = () => fail(400, "VALIDATION_ERROR", "error.validation");
      const conflict = () => fail(409, "VERSION_CONFLICT", "error.versionConflict");
      const user = actor.userId;
      if (!user || !isValidEntityId("ptf", portfolio)) return denied();
      if (!/^(19|20|21)\d{2}-Q[1-4]$/.test(quarter) ||
          (version !== undefined && (change || !/^[1-9]\d{0,8}$/.test(version)))) return invalid();
      const id = portfolio as PortfolioId;
      const execute = async (repos: TransactionRepositories): Promise<WorkUseCaseResult<InvestmentResponse>> => {
        const ws = await resolveWorkspaceMemberContextInTx<InvestmentResponse>(repos, actor, workspace);
        if (!ws.ok || ws.role === "viewer") return denied();
        const target = await repos.portfolios.findPortfolioById(id, { forUpdate: !!change });
        if (!target || target.workspaceId !== ws.workspaceId || target.deletedAt) return denied();
        const latest = await repos.portfolios.investment(id, quarter) as InvestmentSnapshot | null;
        if (change && target.archivedAt) return denied();
        const admin = ws.role === "admin";
        const editable = admin || latest?.plan.owner === user;
        if (!editable && !latest?.plan.readers.includes(user)) return denied();

        // Never return partial inputs, costs, differences or headcounts for a restricted source.
        const projects = await resolveReadableAggregateProjectsInTx(repos, actor, ws.workspaceId, { includeArchived: true });
        const readable = (plan: InvestmentPlan) => plan.items.every(i => !i.projectId || projects.has(i.projectId));
        if (latest && !readable(latest.plan)) return denied();
        let snapshot = latest;
        if (version) {
          snapshot = await repos.portfolios.investment(id, quarter, Number(version)) as InvestmentSnapshot | null;
          if (!snapshot || !readable(snapshot.plan) ||
              !(admin || snapshot.plan.owner === user || snapshot.plan.readers.includes(user))) return denied();
        }
        // A submitted or approved plan may have a different reader list and sources
        // from both the current plan and a requested historical comparison.
        const reviewFor = async (shown:InvestmentSnapshot|null):Promise<InvestmentReview|undefined> => {
          if (!shown || !latest) return;
          const [flow] = await repos.portfolios.investmentFlows(ws.workspaceId,{portfolio:id,quarter}) as InvestmentFlow[];
          if (!flow || flow.links.some(link=>!projects.has(link.project))) return;
          const proposal = shown.revision===flow.revision ? shown : latest.revision===flow.revision ? latest :
            await repos.portfolios.investment(id,quarter,flow.revision) as InvestmentSnapshot|null;
          if (!proposal || !readable(proposal.plan) ||
              !(admin || proposal.plan.owner===user || proposal.plan.readers.includes(user))) return;
          const review:InvestmentReview = {stage:flow.stage,revision:flow.revision};
          if (shown.revision!==flow.revision) return review;
          const action = {approved:"approve",decision:"review",review:"submit",returned:"return",
            deferred:"defer",withdrawn:"withdraw"}[flow.stage];
          // Later delivery updates must never replace the reason for the decision.
          const event = flow.history.slice().reverse().find(h=>h.revision===flow.revision &&
            (h.action===action || (flow.stage==="review" && h.action==="reassign")));
          if (!event) return review;
          const next = flow.stage==="review" ? flow.reviewer : flow.stage==="decision" ? flow.approver : undefined;
          const names = await resolveUserNamesMapInTx(repos,[event.by,next]);
          const decision:NonNullable<InvestmentReview["decision"]> = {
            by:names.get(event.by) ?? null,at:event.at,reason:event.reason,
            pendingWith:next && names.get(next),
          };
          if (flow.stage==="approved" && flow.adopted) {
            decision.adopted = flow.adopted;
            const included = proposal.results.find(r=>r.id===flow.adopted)?.included ?? [];
            decision.changedItems = proposal.plan.items.filter(item=>{
              if (!included.includes(item.id)) return false;
              const current = flow.schedules.find(s=>s.item===item.id);
              if (!current) return false;
              const original = flow.changes?.find(c=>c.item===item.id)?.before;
              return (item.cost!==null && current.forecast!==null && item.cost!==current.forecast) ||
                (original && !sameScheduleDates(original,current));
            }).length;
          }
          return {...review,decision};
        };
        if (!change) return { ok: true, data: { contractVersion: CONTRACT_VERSION, snapshot,
          review:await reviewFor(snapshot),latest: latest?.revision ?? 0, editable: editable && !version && !target.archivedAt } };

        if (!editable) {
          await appendOutbox(repos, {
            workspaceId: ws.workspaceId, projectId: null, actor,
            eventType: "investment.save.denied", action: "investment.save", outcome: "denied",
            targetType: "workspace", targetId: ws.workspaceId,
            reasonCode: "FORBIDDEN", payload: {},
          });
          return denied();
        }
        const body = change.body;
        if (!isPlainObject(body) || !validInvestment(body.plan) || !Number.isSafeInteger(body.revision)) return invalid();
        if (body.revision !== (latest?.revision ?? 0)) return conflict();
        const plan = body.plan;
        if (!readable(plan) || !await lockSources(repos,plan)) return denied();
        const recipients = [plan.owner, ...plan.readers];
        const users = await repos.users.findByIds([...new Set([...recipients, user])]);
        const members = await repos.memberships.listByWorkspace(ws.workspaceId);
        const eligible = new Set(members.filter(m => m.role !== "viewer").map(m => m.userId));
        if (recipients.some(uid => !eligible.has(uid) || users.get(uid)?.disabledAt !== null)) return invalid();
        const revision = (latest?.revision ?? 0) + 1;
        const saved: InvestmentSnapshot = { revision, quarter, author: user,
          authorName: users.get(user)!.displayName, savedAt: deps.clock.now().toISOString(),
          plan, results: compareInvestments(plan) };
        if (!await repos.portfolios.recordInvestment(id, quarter, revision, saved)) return conflict();
        return { ok: true, data: { contractVersion: CONTRACT_VERSION, snapshot: saved, latest: revision,
          review:await reviewFor(saved), editable: admin || plan.owner === user } };
      };
      return change ? runWorkTx(trackedUow, execute) : runRead(execute);
    },

    async listPortfolios(params: {
      actor: AuditActorContext;
      workspaceId: string;
    }): Promise<WorkUseCaseResult<PortfolioListResponse>> {
      return runRead(async (repos) => {
        const wsCtx = await resolveWorkspaceMemberContextInTx<PortfolioListResponse>(
          repos,
          params.actor,
          params.workspaceId,
        );
        if (!wsCtx.ok) return wsCtx.failure;

        const [portfolios, readableProjects] = await Promise.all([
          repos.portfolios.listPortfoliosByWorkspace(wsCtx.workspaceId),
          resolveReadableAggregateProjectsInTx(
            repos,
            params.actor,
            wsCtx.workspaceId,
            { includeArchived: true },
          ),
        ]);
        const links = await repos.portfolios.listPortfolioProjectLinks(
          portfolios.map((p) => p.id),
        );
        const ownerNames = await resolveUserNamesMapInTx(
          repos,
          portfolios.map((p) => p.ownerUserId),
        );

        const linksByPortfolio = new Map<PortfolioId, ProjectId[]>();
        for (const link of links) {
          if (!readableProjects.has(link.projectId)) continue;
          const bucket = linksByPortfolio.get(link.portfolioId);
          if (bucket) bucket.push(link.projectId);
          else linksByPortfolio.set(link.portfolioId, [link.projectId]);
        }

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            workspaceId: wsCtx.workspaceId,
            ...(wsCtx.role !== "viewer" && portfolios.some(p=>p.archivedAt) && {
              archived: portfolios.filter(p=>p.archivedAt).map(p=>toPortfolioDto(p, linksByPortfolio.get(p.id) ?? [],
                p.ownerUserId ? ownerNames.get(p.ownerUserId) ?? null : null)),
            }),
            portfolios: portfolios.filter(p=>!p.archivedAt).map(p => ({
              ...toPortfolioDto(p, linksByPortfolio.get(p.id) ?? [],
                p.ownerUserId ? ownerNames.get(p.ownerUserId) ?? null : null),
              ...(wsCtx.role !== "viewer" && p.deletionProtected && {deletionProtected:true}),
            })),
          },
        };
      });
    },

    async createPortfolio(params: {
      actor: AuditActorContext;
      workspaceId: string;
      input: unknown;
    }): Promise<WorkUseCaseResult<PortfolioResponse>> {
      if (
        !isPlainObject(params.input) ||
        hasUnexpectedKeys(params.input, ALLOWED_CREATE_PORTFOLIO_KEYS)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      const name = validatePortfolioName(params.input.name);
      const description = validatePortfolioDescription(params.input.description);
      if (name === null || description === null) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      let color: PortfolioColor = "slate";
      if (params.input.color !== undefined) {
        if (!isPortfolioColor(params.input.color)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        color = params.input.color;
      }

      let requestedOwner: UserId | null | undefined;
      if (params.input.ownerUserId !== undefined) {
        if (params.input.ownerUserId === null) {
          requestedOwner = null;
        } else if (
          typeof params.input.ownerUserId === "string" &&
          isValidEntityId("usr", params.input.ownerUserId)
        ) {
          requestedOwner = params.input.ownerUserId as UserId;
        } else {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }

      const requestedProjectIds: ProjectId[] = [];
      if (params.input.projectIds !== undefined) {
        if (!Array.isArray(params.input.projectIds)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const seen = new Set<string>();
        for (const rawPid of params.input.projectIds) {
          if (typeof rawPid !== "string" || !isValidEntityId("prj", rawPid)) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          if (!seen.has(rawPid)) {
            seen.add(rawPid);
            requestedProjectIds.push(rawPid as ProjectId);
          }
        }
        if (requestedProjectIds.length > MAX_PROJECTS_PER_PORTFOLIO) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }

      return runWorkTx(trackedUow, async (repos) => {
        const wsCtx = await resolveWorkspaceMemberContextInTx<PortfolioResponse>(
          repos,
          params.actor,
          params.workspaceId,
        );
        if (!wsCtx.ok) return wsCtx.failure;

        if (wsCtx.role === "viewer") {
          await appendOutbox(repos, {
            workspaceId: wsCtx.workspaceId,
            projectId: null,
            eventType: "portfolio.create",
            action: "portfolio.create",
            outcome: "denied",
            actor: params.actor,
            targetType: "workspace",
            targetId: wsCtx.workspaceId,
            reasonCode: "FORBIDDEN",
            payload: { workspaceId: wsCtx.workspaceId },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        if (repos.workspaces.findByIdForUpdate) {
          await repos.workspaces.findByIdForUpdate(wsCtx.workspaceId);
        }

        const activeCount =
          await repos.portfolios.countActivePortfoliosByWorkspace(
            wsCtx.workspaceId,
          );
        if (activeCount >= MAX_PORTFOLIOS_PER_WORKSPACE) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }

        const finalOwnerUserId =
          requestedOwner !== undefined ? requestedOwner : params.actor.userId;
        if (finalOwnerUserId !== null) {
          const [ownerUser, ownerMembership] = await Promise.all([
            repos.users.findById(finalOwnerUserId),
            repos.memberships.findByWorkspaceAndUser(
              wsCtx.workspaceId,
              finalOwnerUserId,
            ),
          ]);
          if (
            !ownerUser ||
            ownerUser.disabledAt !== null ||
            !ownerMembership
          ) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
        }

        const readableProjects = await resolveReadableAggregateProjectsInTx(
          repos,
          params.actor,
          wsCtx.workspaceId,
          { includeArchived: true },
        );
        for (const pid of requestedProjectIds) {
          if (!readableProjects.has(pid)) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
        }

        const nowIso = deps.clock.now().toISOString();
        const portfolioId = deps.idGenerator.next("ptf");
        const created = await repos.portfolios.createPortfolio({
          id: portfolioId,
          workspaceId: wsCtx.workspaceId,
          name,
          description,
          color,
          ownerUserId: finalOwnerUserId,
          version: 1,
          createdBy: params.actor.userId,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        if (created === "duplicate_name") {
          throw new RollbackWorkResultError(
            fail(409, "CONFLICT", "error.portfolioDuplicateName"),
          );
        }

        let persistedVersion = created.version;
        if (requestedProjectIds.length > 0) {
          const linked = await repos.portfolios.replacePortfolioProjects(
            created.id,
            wsCtx.workspaceId,
            requestedProjectIds,
            created.version,
            nowIso,
          );
          if (linked.kind === "updated") {
            persistedVersion = linked.portfolio.version;
          }
        }

        const ownerNames = await resolveUserNamesMapInTx(repos, [
          finalOwnerUserId,
        ]);

        await appendOutbox(repos, {
          workspaceId: wsCtx.workspaceId,
          projectId: null,
          eventType: "portfolio.created",
          action: "portfolio.create",
          outcome: "succeeded",
          actor: params.actor,
          targetType: "portfolio",
          targetId: created.id,
          reasonCode: null,
          payload: {
            workspaceId: wsCtx.workspaceId,
            portfolioId: created.id,
            projectCount: requestedProjectIds.length,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            portfolio: toPortfolioDto(
              { ...created, version: persistedVersion },
              requestedProjectIds,
              finalOwnerUserId
                ? (ownerNames.get(finalOwnerUserId) ?? null)
                : null,
            ),
          },
        };
      });
    },

    async updatePortfolio(params: {
      actor: AuditActorContext;
      workspaceId: string;
      portfolioId: string;
      input: unknown;
    }): Promise<WorkUseCaseResult<PortfolioResponse>> {
      if (!isValidEntityId("ptf", params.portfolioId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        !isPlainObject(params.input) ||
        hasUnexpectedKeys(params.input, ALLOWED_UPDATE_PORTFOLIO_KEYS)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      const expectedVersion = params.input.expectedVersion;
      if (
        typeof expectedVersion !== "number" ||
        !Number.isInteger(expectedVersion) ||
        expectedVersion < 1
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      const archive = params.input.archived;
      if (archive !== undefined && (typeof archive !== "boolean" ||
          Object.keys(params.input).some(k => k !== "archived" && k !== "expectedVersion" && !(k === "name" && !archive)))) {
        return fail(400,"VALIDATION_ERROR","error.validation");
      }
      let namePatch: string | undefined;
      if (params.input.name !== undefined) {
        const parsedName = validatePortfolioName(params.input.name);
        if (parsedName === null) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        namePatch = parsedName;
      }

      let descPatch: string | undefined;
      if (params.input.description !== undefined) {
        const parsedDesc = validatePortfolioDescription(params.input.description);
        if (parsedDesc === null) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        descPatch = parsedDesc;
      }

      let colorPatch: PortfolioColor | undefined;
      if (params.input.color !== undefined) {
        if (!isPortfolioColor(params.input.color)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        colorPatch = params.input.color;
      }

      let ownerPatch: UserId | null | undefined;
      if (params.input.ownerUserId !== undefined) {
        if (params.input.ownerUserId === null) {
          ownerPatch = null;
        } else if (
          typeof params.input.ownerUserId === "string" &&
          isValidEntityId("usr", params.input.ownerUserId)
        ) {
          ownerPatch = params.input.ownerUserId as UserId;
        } else {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }

      return runWorkTx(trackedUow, async (repos) => {
        const wsCtx = await resolveWorkspaceMemberContextInTx<PortfolioResponse>(
          repos,
          params.actor,
          params.workspaceId,
        );
        if (!wsCtx.ok) return wsCtx.failure;

        const existing = await repos.portfolios.findPortfolioById(
          params.portfolioId as PortfolioId,
          { forUpdate: true },
        );
        if (!existing || existing.workspaceId !== wsCtx.workspaceId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        if (wsCtx.role === "viewer") {
          await appendOutbox(repos, {
            workspaceId: wsCtx.workspaceId,
            projectId: null,
            eventType: "portfolio.update",
            action: "portfolio.update",
            outcome: "denied",
            actor: params.actor,
            targetType: "portfolio",
            targetId: existing.id,
            reasonCode: "FORBIDDEN",
            payload: { workspaceId: wsCtx.workspaceId, portfolioId: existing.id },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        if (archive !== undefined) {
          if (wsCtx.role !== "admin" && existing.ownerUserId !== params.actor.userId) {
            return fail(403,"FORBIDDEN","error.forbidden");
          }
          if (existing.version !== expectedVersion || Boolean(existing.archivedAt) === archive) {
            return fail(409,"VERSION_CONFLICT","error.versionConflict");
          }
          if (archive) {
            const records = await repos.portfolios.investmentFlows(wsCtx.workspaceId,{portfolio:existing.id});
            if (records.some(record => isPlainObject(record) && (record.stage === "review" || record.stage === "decision" ||
                Array.isArray(record.changes) && record.changes.some(c=>!c.decision)))) {
              return fail(409,"CONFLICT","wf.pending");
            }
          } else if (await repos.portfolios.countActivePortfoliosByWorkspace(wsCtx.workspaceId) >= MAX_PORTFOLIOS_PER_WORKSPACE) {
            return fail(409,"CONFLICT","wf.full");
          }
        } else if (existing.archivedAt) return fail(409,"CONFLICT","wf.archived");

        if (ownerPatch !== undefined && ownerPatch !== null) {
          const [ownerUser, ownerMembership] = await Promise.all([
            repos.users.findById(ownerPatch),
            repos.memberships.findByWorkspaceAndUser(
              wsCtx.workspaceId,
              ownerPatch,
            ),
          ]);
          if (!ownerUser || ownerUser.disabledAt !== null || !ownerMembership) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
        }

        const nowIso = deps.clock.now().toISOString();
        const updated = await repos.portfolios.updatePortfolio(existing.id, {
          expectedVersion,
          ...(archive !== undefined ? { archivedAt: archive ? nowIso : null } : {}),
          ...(namePatch !== undefined ? { name: namePatch } : {}),
          ...(descPatch !== undefined ? { description: descPatch } : {}),
          ...(colorPatch !== undefined ? { color: colorPatch } : {}),
          ...(ownerPatch !== undefined ? { ownerUserId: ownerPatch } : {}),
          updatedAt: nowIso,
        });
        if (updated.kind === "not_found") {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (updated.kind === "version_conflict") {
          throw new RollbackWorkResultError(
            fail(409, "VERSION_CONFLICT", "error.versionConflict", {
              currentVersion: existing.version,
            }),
          );
        }
        if (updated.kind === "duplicate_name") {
          throw new RollbackWorkResultError(
            fail(409, "CONFLICT", "error.portfolioDuplicateName"),
          );
        }

        const [links, readableProjects, ownerNames] = await Promise.all([
          repos.portfolios.listPortfolioProjectLinks([existing.id]),
          resolveReadableAggregateProjectsInTx(
            repos,
            params.actor,
            wsCtx.workspaceId,
            { includeArchived: true },
          ),
          resolveUserNamesMapInTx(repos, [updated.portfolio.ownerUserId]),
        ]);
        const visibleProjectIds = links
          .filter((l) => readableProjects.has(l.projectId))
          .map((l) => l.projectId);

        await appendOutbox(repos, {
          workspaceId: wsCtx.workspaceId,
          projectId: null,
          eventType: "portfolio.updated",
          action: "portfolio.update",
          outcome: "succeeded",
          actor: params.actor,
          targetType: "portfolio",
          targetId: existing.id,
          reasonCode: null,
          payload: { workspaceId: wsCtx.workspaceId, portfolioId: existing.id },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            portfolio: toPortfolioDto(
              updated.portfolio,
              visibleProjectIds,
              updated.portfolio.ownerUserId
                ? (ownerNames.get(updated.portfolio.ownerUserId) ?? null)
                : null,
            ),
          },
        };
      });
    },

    async deletePortfolio(params: {
      actor: AuditActorContext;
      workspaceId: string;
      portfolioId: string;
      expectedVersion?: number;
    }): Promise<WorkUseCaseResult<DeletePortfolioResponse>> {
      if (!isValidEntityId("ptf", params.portfolioId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const blocked =
        await checkAuditBackpressure<DeletePortfolioResponse>("portfolio.delete");
      if (blocked) return blocked;

      return runWorkTx(trackedUow, async (repos) => {
        const wsCtx =
          await resolveWorkspaceMemberContextInTx<DeletePortfolioResponse>(
            repos,
            params.actor,
            params.workspaceId,
          );
        if (!wsCtx.ok) return wsCtx.failure;

        const existing = await repos.portfolios.findPortfolioById(
          params.portfolioId as PortfolioId,
          { forUpdate: true },
        );
        if (!existing || existing.workspaceId !== wsCtx.workspaceId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        if (wsCtx.role === "viewer") {
          await appendOutbox(repos, {
            workspaceId: wsCtx.workspaceId,
            projectId: null,
            eventType: "portfolio.delete",
            action: "portfolio.delete",
            outcome: "denied",
            actor: params.actor,
            targetType: "portfolio",
            targetId: existing.id,
            reasonCode: "FORBIDDEN",
            payload: { workspaceId: wsCtx.workspaceId, portfolioId: existing.id },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        if (wsCtx.role !== "admin") {
          let denyDelete =
            existing.ownerUserId !== null &&
            existing.ownerUserId !== params.actor.userId;
          if (!denyDelete) {
            const currentLinks =
              await repos.portfolios.listPortfolioProjectLinks([existing.id]);
            if (currentLinks.length > 0) {
              const liveProjectIds = new Set<ProjectId>();
              const readable = await resolveReadableAggregateProjectsInTx(
                repos,
                params.actor,
                wsCtx.workspaceId,
                { includeArchived: true, liveProjectIdsOut: liveProjectIds },
              );
              denyDelete = currentLinks.some(
                (l) => liveProjectIds.has(l.projectId) && !readable.has(l.projectId),
              );
            }
          }
          if (denyDelete) {
            await appendOutbox(repos, {
              workspaceId: wsCtx.workspaceId,
              projectId: null,
              eventType: "portfolio.delete",
              action: "portfolio.delete",
              outcome: "denied",
              actor: params.actor,
              targetType: "portfolio",
              targetId: existing.id,
              reasonCode: "FORBIDDEN",
              payload: { workspaceId: wsCtx.workspaceId, portfolioId: existing.id },
            });
            return fail(403, "FORBIDDEN", "error.forbidden");
          }
        }

        const targetVersion = params.expectedVersion;
        if (targetVersion === undefined || !Number.isSafeInteger(targetVersion) || targetVersion < 1) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (existing.version !== targetVersion) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict", { currentVersion: existing.version });
        }
        // Submission and deletion acquire the same portfolio lock.
        if (existing.archivedAt || (await repos.portfolios.briefings(existing.id)).length || (await repos.portfolios.investmentFlows(wsCtx.workspaceId,{portfolio:existing.id})).length) {
          return fail(409,"CONFLICT","wf.retained");
        }
        const nowIso = deps.clock.now().toISOString();
        const deleted = await repos.portfolios.softDeletePortfolio(
          existing.id,
          targetVersion,
          nowIso,
        );
        if (deleted.kind === "not_found") {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (deleted.kind === "version_conflict") {
          throw new RollbackWorkResultError(
            fail(409, "VERSION_CONFLICT", "error.versionConflict", {
              currentVersion: existing.version,
            }),
          );
        }

        await appendOutbox(repos, {
          workspaceId: wsCtx.workspaceId,
          projectId: null,
          eventType: "portfolio.deleted",
          action: "portfolio.delete",
          outcome: "succeeded",
          actor: params.actor,
          targetType: "portfolio",
          targetId: existing.id,
          reasonCode: null,
          payload: { workspaceId: wsCtx.workspaceId, portfolioId: existing.id },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            portfolioId: existing.id,
            deleted: true,
          },
        };
      });
    },

    async setPortfolioProjects(params: {
      actor: AuditActorContext;
      workspaceId: string;
      portfolioId: string;
      input: unknown;
    }): Promise<WorkUseCaseResult<PortfolioResponse>> {
      return runWorkTx(trackedUow, repos => setProjectsInTx(repos,params));
    },

    async setPortfolioMemberships(actor: AuditActorContext, workspaceId: string, input: unknown):
        Promise<WorkUseCaseResult<{contractVersion:typeof CONTRACT_VERSION}>> {
      if (!isPlainObject(input) || !Array.isArray(input.changes) || !input.changes.length ||
          input.changes.length > MAX_PORTFOLIOS_PER_WORKSPACE) return fail(400,"VALIDATION_ERROR","error.validation");
      const changes = new Map<string,unknown>();
      for (const change of input.changes) {
        if (!isPlainObject(change) || typeof change.portfolioId !== "string" || changes.has(change.portfolioId))
          return fail(400,"VALIDATION_ERROR","error.validation");
        const {portfolioId,...body} = change;
        changes.set(portfolioId,body);
      }
      return runWorkTx(trackedUow,async repos => {
        // Acquire portfolio locks in the same order for concurrent transfers.
        let applied = false;
        for (const portfolioId of [...changes.keys()].sort()) {
          const result = await setProjectsInTx(repos, {
            actor, workspaceId, portfolioId, input: changes.get(portfolioId), batch: true,
          });
          if (!result.ok) {
            // A workspace viewer is rejected before the first write. Commit just
            // that receipt. Once any link was changed, failure must roll it all back.
            if (!applied && result.status === 403) return result;
            throw new RollbackWorkResultError(result);
          }
          applied = true;
        }
        return {ok:true,data:{contractVersion:CONTRACT_VERSION}};
      });
    },

    async getPortfolioRollup(params: {
      review?: boolean;
      digest?: boolean;
      metric?: string;
      detailProject?: string;
      actor: AuditActorContext;
      workspaceId: string;
      portfolioId: string;
      query?: {
        asOfDate?: readonly string[];
        includeSubtasks?: readonly string[];
      };
    }): Promise<WorkUseCaseResult<PortfolioRollupResponse>> {
      if (!isValidEntityId("ptf", params.portfolioId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }

      return runRead(async (repos) => {
        const wsCtx =
          await resolveWorkspaceMemberContextInTx<PortfolioRollupResponse>(
            repos,
            params.actor,
            params.workspaceId,
          );
        if (!wsCtx.ok) return wsCtx.failure;

        const portfolio = await repos.portfolios.findPortfolioById(
          params.portfolioId as PortfolioId,
        );
        if (!portfolio || portfolio.archivedAt || portfolio.workspaceId !== wsCtx.workspaceId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const settings = await repos.workspaceSettings.findByWorkspaceId(
          wsCtx.workspaceId,
        );
        const timezone = settings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE;
        const resolvedFilter = resolveTaskFilter(
          {
            asOfDate: params.query?.asOfDate,
            includeSubtasks: params.query?.includeSubtasks,
          },
          { now: deps.clock.now(), timezone, actorUserId: params.actor.userId },
        );
        if (!resolvedFilter.ok) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }

        const metric = params.metric;
        if (metric !== undefined && metric !== "open" && metric !== "completed" && metric !== "overdue") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const checks: DetailReadChecks = new Map();
        const [links, readableProjects, ownerNames] = await Promise.all([
          repos.portfolios.listPortfolioProjectLinks([portfolio.id]),
          resolveReadableAggregateProjectsInTx(
            repos,
            params.actor,
            wsCtx.workspaceId,
            { includeArchived: true, detailReadChecks: params.review ? checks : undefined },
          ),
          resolveUserNamesMapInTx(repos, [portfolio.ownerUserId]),
        ]);

        const visibleProjects: ProjectRecord[] = [];
        for (const link of links) {
          const proj = readableProjects.get(link.projectId);
          if (proj) visibleProjects.push(proj);
        }

        const aggRows = await repos.portfolios.aggregateProjectsTasks(
          visibleProjects.map((p) => p.id),
          resolvedFilter.filter,
        );

        const statsByProject = new Map<
          ProjectId,
          {
            totalTasks: number;
            openTasks: number;
            completedTasks: number;
            overdueTasks: number;
            progressSum: number;
            dueBucketCounts: Record<TaskDueBucket, number>;
          }
        >();
        for (const proj of visibleProjects) {
          statsByProject.set(proj.id, {
            totalTasks: 0,
            openTasks: 0,
            completedTasks: 0,
            overdueTasks: 0,
            progressSum: 0,
            dueBucketCounts: emptyDueBuckets(),
          });
        }
        for (const row of aggRows) {
          const stat = statsByProject.get(row.effectiveProjectId);
          if (!stat) continue;
          stat.totalTasks += row.taskCount;
          if (row.isCompleted) {
            stat.completedTasks += row.taskCount;
          } else {
            stat.openTasks += row.taskCount;
            if (row.dueBucket === "overdue") {
              stat.overdueTasks += row.taskCount;
            }
          }
          stat.progressSum += row.progressSum;
          stat.dueBucketCounts[row.dueBucket] += row.taskCount;
        }

        const statusBreakdown = emptyStatusBreakdown();
        let sumAllTasks = 0;
        let sumOpenTasks = 0;
        let sumCompletedTasks = 0;
        let sumOverdueTasks = 0;
        let sumAllProgress = 0;

        const reports = await repos.portfolios.planning(visibleProjects.map(p => p.id), "reports");
        const published = new Map(reports.map(record => [record.projectId,
          record.content as import("./planning.js").Reports]));
        const leads = await resolveUserNamesMapInTx(repos, [...published.values()].map(r => r.profile?.leadId));
        const milestones = new Map<ProjectId, PortfolioReviewTask>();
        const detail: PortfolioReviewTask[] = [];
        if (params.review) {
          const ids = visibleProjects.map(p => p.id).filter(id => checks.has(id));
          for (const { version, ...task } of await repos.portfolios.reviewTasks(ids, resolvedFilter.filter, "milestone")) {
            if (!milestones.has(task.projectId) && await checks.get(task.projectId)?.(task.id, version)) {
              milestones.set(task.projectId, task);
            }
          }
          if (metric) {
            const scope = ids.filter(id => params.detailProject === undefined || id === params.detailProject);
            for (const { version, ...task } of await repos.portfolios.reviewTasks(scope, resolvedFilter.filter, metric)) {
              if (await checks.get(task.projectId)?.(task.id, version)) detail.push(task);
            }
          }
        }
        const cutoff = addDaysToIsoDate(resolvedFilter.filter.asOfDate, -7);
        const projectRollups: PortfolioProjectRollupDto[] = visibleProjects.map(
          (proj) => {
            const stat = statsByProject.get(proj.id)!;
            if (
              proj.projectStatus &&
              (PROJECT_HEALTH_STATUSES as readonly string[]).includes(
                proj.projectStatus,
              )
            ) {
              statusBreakdown[proj.projectStatus] += 1;
            } else {
              statusBreakdown.unset += 1;
            }
            sumAllTasks += stat.totalTasks;
            sumOpenTasks += stat.openTasks;
            sumCompletedTasks += stat.completedTasks;
            sumOverdueTasks += stat.overdueTasks;
            sumAllProgress += stat.progressSum;
            const record = published.get(proj.id);
            const latest = record?.published[0];
            const profile = record?.profile;
            return {
              ...(params.review && {
                projectVersion: proj.version, progressSum: stat.progressSum, profile,
                ...(params.digest && wsCtx.role !== "viewer" && latest && {
                  summary: { progress: latest.progress, concerns: latest.concerns, next: latest.next },
                }),
                leadName: profile?.leadId ? leads.get(profile.leadId) ?? null : null,
                milestone: milestones.get(proj.id),
                reportHealth: latest?.health ?? null,
                previousHealth: record?.published[1]?.health ?? null,
              }),
              projectId: proj.id,
              name: proj.name,
              visibility: proj.visibility,
              color: proj.color,
              icon: proj.icon,
              projectStatus: proj.projectStatus,
              reportDate: latest?.date ?? null,
              reportStale: (latest?.date ?? "") <= cutoff,
              archivedAt: proj.archivedAt,
              totalTasks: stat.totalTasks,
              openTasks: stat.openTasks,
              completedTasks: stat.completedTasks,
              overdueTasks: stat.overdueTasks,
              avgProgress:
                stat.totalTasks > 0 ? round1(stat.progressSum / stat.totalTasks) : 0,
              completionPct:
                stat.totalTasks > 0
                  ? round1((stat.completedTasks / stat.totalTasks) * 100)
                  : 0,
              dueBucketCounts: stat.dueBucketCounts,
            };
          },
        );

        const totals: PortfolioSummaryTotalsDto = {
          projectCount: visibleProjects.length,
          totalTasks: sumAllTasks,
          openTasks: sumOpenTasks,
          completedTasks: sumCompletedTasks,
          overdueTasks: sumOverdueTasks,
          avgProgress: sumAllTasks > 0 ? round1(sumAllProgress / sumAllTasks) : 0,
          completionPct:
            sumAllTasks > 0 ? round1((sumCompletedTasks / sumAllTasks) * 100) : 0,
          statusBreakdown,
        };

        // Cross-project custom field rollup (UX-184): deduplicate multi-homed tasks
        // and isolate same-name project-local fields via resolveCrossProjectFieldKey.
        const customFieldRollups: PortfolioCustomFieldRollupDto[] = [];
        if (visibleProjects.length > 0) {
          const visIds = visibleProjects.map((p) => p.id);
          const allDefs = repos.customFields.listDefinitionsByProjectIds
            ? (await repos.customFields.listDefinitionsByProjectIds(visIds)).filter(
                (d) =>
                  d.deletedAt === null &&
                  (d.fieldType === "number" ||
                    d.fieldType === "single_select" ||
                    d.fieldType === "multi_select" ||
                    d.fieldType === "boolean"),
              )
            : [];
          if (allDefs.length > 0) {
            const taskEntriesByProject = new Map<
              ProjectId,
              Array<{ id: import("@prood/domain").TaskPublicId; effectiveProjectId: ProjectId }>
            >();
            const placedByProject = new Map<
              ProjectId,
              Array<{ id: import("@prood/domain").TaskPublicId; effectiveProjectId: ProjectId }>
            >();
            const uniqueTasksById = new Map<
              import("@prood/domain").TaskPublicId,
              { id: import("@prood/domain").TaskPublicId; effectiveProjectId: ProjectId }
            >();
            const visibleProjectIdSet = new Set(visIds);
            for (const proj of visibleProjects) {
              const pTasks = await repos.tasks.listFilteredByProject(
                proj.id,
                resolvedFilter.filter,
              );
              const list: Array<{
                id: import("@prood/domain").TaskPublicId;
                effectiveProjectId: ProjectId;
              }> = [];
              for (const t of pTasks) {
                const entry = { id: t.id, effectiveProjectId: proj.id };
                list.push(entry);
                if (!uniqueTasksById.has(t.id)) {
                  uniqueTasksById.set(t.id, entry);
                }
              }
              taskEntriesByProject.set(proj.id, list);

              // Track multi-homed placements from other visible projects for shared library fields.
              const placements = await repos.tasks.listPlacements(proj.id, resolvedFilter.filter);
              const placedList: Array<{
                id: import("@prood/domain").TaskPublicId;
                effectiveProjectId: ProjectId;
              }> = [];
              for (const p of placements) {
                if (p.sourceProjectId === proj.id) continue;
                if (!visibleProjectIdSet.has(p.sourceProjectId)) continue;
                const entry = { id: p.taskId, effectiveProjectId: p.sourceProjectId };
                placedList.push(entry);
                if (!uniqueTasksById.has(p.taskId)) {
                  uniqueTasksById.set(p.taskId, entry);
                }
              }
              placedByProject.set(proj.id, placedList);
            }
            const { hydrateTasksCustomFieldsInTx } = await import("../work-helpers.js");
            const hydratedMap = await hydrateTasksCustomFieldsInTx(
              repos,
              Array.from(uniqueTasksById.values()),
            );
            const projectById = new Map(visibleProjects.map((p) => [p.id, p]));
            const libDefByProject = new Map<string, (typeof allDefs)[number]>();
            for (const def of allDefs) {
              if (def.libraryFieldId) {
                libDefByProject.set(`${def.projectId}:${def.libraryFieldId}`, def);
              }
            }
            const groups = new Map<
              string,
              {
                rollupKey: string;
                defs: typeof allDefs;
              }
            >();
            for (const def of allDefs) {
              const rollupKey = resolveCrossProjectFieldKey({
                id: def.id,
                libraryFieldId: def.libraryFieldId ?? null,
                fieldType: def.fieldType,
                unit: def.unit ?? null,
              });
              const g = groups.get(rollupKey);
              if (g) {
                g.defs.push(def);
              } else {
                groups.set(rollupKey, { rollupKey, defs: [def] });
              }
            }
            for (const { rollupKey, defs } of groups.values()) {
              const primary = defs[0]!;
              const seenTaskIds = new Set<string>();
              const combinedValues: (CustomFieldValue | null | undefined)[] = [];
              const projectBreakdowns: PortfolioCustomFieldProjectBreakdownDto[] = [];
              for (const def of defs) {
                const proj = projectById.get(def.projectId);
                if (!proj) continue;
                const pTasks = taskEntriesByProject.get(def.projectId) ?? [];
                const pValues: (CustomFieldValue | null | undefined)[] = [];
                const seenInProject = new Set<string>();
                for (const t of pTasks) {
                  seenInProject.add(t.id);
                  const val = hydratedMap.get(t.id)?.[def.id];
                  pValues.push(val);
                  if (!seenTaskIds.has(t.id)) {
                    seenTaskIds.add(t.id);
                    combinedValues.push(val);
                  }
                }
                // For shared library fields, also include tasks multi-homed into this project
                // from another visible project using the source project's linked library field id.
                if (def.libraryFieldId) {
                  for (const placed of placedByProject.get(def.projectId) ?? []) {
                    if (seenInProject.has(placed.id)) continue;
                    const srcDef = libDefByProject.get(
                      `${placed.effectiveProjectId}:${def.libraryFieldId}`,
                    );
                    if (!srcDef) continue;
                    seenInProject.add(placed.id);
                    const val = hydratedMap.get(placed.id)?.[srcDef.id];
                    pValues.push(val);
                    if (!seenTaskIds.has(placed.id)) {
                      seenTaskIds.add(placed.id);
                      combinedValues.push(val);
                    }
                  }
                }
                if (def.fieldType === "number") {
                  const pAgg = aggregateNumericFieldValues(
                    pValues.map((v) => (typeof v === "number" ? v : null)),
                  );
                  projectBreakdowns.push({
                    projectId: proj.id,
                    projectName: proj.name,
                    fieldId: def.id,
                    populatedCount: pAgg.populatedCount,
                    emptyCount: pAgg.emptyCount,
                    totalCount: pAgg.totalCount,
                    sum: pAgg.sum,
                    avg: pAgg.avg,
                  });
                } else {
                  const populated = pValues.filter(
                    (v) =>
                      v !== null &&
                      v !== undefined &&
                      (!Array.isArray(v) || v.length > 0),
                  ).length;
                  projectBreakdowns.push({
                    projectId: proj.id,
                    projectName: proj.name,
                    fieldId: def.id,
                    populatedCount: populated,
                    emptyCount: pValues.length - populated,
                    totalCount: pValues.length,
                  });
                }
              }
              if (primary.fieldType === "number") {
                const agg = aggregateNumericFieldValues(
                  combinedValues.map((v) => (typeof v === "number" ? v : null)),
                );
                customFieldRollups.push({
                  rollupKey,
                  libraryFieldId: primary.libraryFieldId ?? null,
                  scope: primary.libraryFieldId ? "library" : "project",
                  name: primary.name,
                  fieldType: primary.fieldType,
                  unit: primary.unit ?? null,
                  populatedCount: agg.populatedCount,
                  emptyCount: agg.emptyCount,
                  totalCount: agg.totalCount,
                  numeric: {
                    sum: agg.sum,
                    avg: agg.avg,
                    min: agg.min,
                    max: agg.max,
                  },
                  projects: projectBreakdowns,
                });
              } else if (
                primary.fieldType === "single_select" ||
                primary.fieldType === "multi_select" ||
                primary.fieldType === "boolean"
              ) {
                const agg = aggregateCategoricalFieldValues({
                  fieldType: primary.fieldType,
                  values: combinedValues,
                  options: primary.options,
                });
                customFieldRollups.push({
                  rollupKey,
                  libraryFieldId: primary.libraryFieldId ?? null,
                  scope: primary.libraryFieldId ? "library" : "project",
                  name: primary.name,
                  fieldType: primary.fieldType,
                  unit: null,
                  populatedCount: agg.populatedCount,
                  emptyCount: agg.emptyCount,
                  totalCount: agg.totalCount,
                  buckets: agg.buckets,
                  projects: projectBreakdowns,
                });
              }
            }
          }
        }

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            portfolio: toPortfolioDto(
              portfolio,
              visibleProjects.map((p) => p.id),
              portfolio.ownerUserId
                ? (ownerNames.get(portfolio.ownerUserId) ?? null)
                : null,
            ),
            asOfDate: resolvedFilter.filter.asOfDate,
            includeSubtasks: resolvedFilter.filter.includeSubtasks,
            totals,
            projects: projectRollups,
            ...(customFieldRollups.length > 0 ? { customFieldRollups } : {}),
            ...(params.review && metric && { detail }),
          },
        };
      });
    },

    async listUserCapacities(params: {
      actor: AuditActorContext;
      workspaceId: string;
    }): Promise<WorkUseCaseResult<UserCapacityListResponse>> {
      return runRead(async (repos) => {
        const wsCtx =
          await resolveWorkspaceMemberContextInTx<UserCapacityListResponse>(
            repos,
            params.actor,
            params.workspaceId,
          );
        if (!wsCtx.ok) return wsCtx.failure;

        const [memberships, savedCapacities] = await Promise.all([
          repos.memberships.listByWorkspace(wsCtx.workspaceId),
          repos.portfolios.listUserCapacitiesByWorkspace(wsCtx.workspaceId),
        ]);
        const capByUser = new Map<UserId, UserCapacityRecord>(
          savedCapacities.map((c) => [c.userId, c]),
        );
        const userById = await repos.users.findByIds(
          memberships.map((m) => m.userId),
        );

        const capacities: UserCapacityDto[] = [];
        for (const m of memberships) {
          const user = userById.get(m.userId);
          if (!user || user.disabledAt !== null) continue;
          const cap = capByUser.get(m.userId);
          capacities.push({
            workspaceId: wsCtx.workspaceId,
            userId: m.userId,
            displayName: user.displayName,
            email: user.email,
            role: m.role,
            weeklyCapacityTasks:
              cap?.weeklyCapacityTasks ?? DEFAULT_USER_WEEKLY_CAPACITY_TASKS,
            weeklyCapacityHours:
              cap?.weeklyCapacityHours ?? DEFAULT_USER_WEEKLY_CAPACITY_HOURS,
            defaultTaskHours: cap?.defaultTaskHours ?? DEFAULT_TASK_HOURS,
            version: cap?.version ?? 0,
            isCustom: cap !== undefined,
            updatedAt: cap?.updatedAt ?? null,
          });
        }
        capacities.sort((a, b) => a.displayName.localeCompare(b.displayName));

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            workspaceId: wsCtx.workspaceId,
            capacities,
          },
        };
      });
    },

    async upsertUserCapacity(params: {
      actor: AuditActorContext;
      workspaceId: string;
      targetUserId: string;
      input: unknown;
    }): Promise<WorkUseCaseResult<UserCapacityResponse>> {
      if (
        !isPlainObject(params.input) ||
        hasUnexpectedKeys(params.input, ALLOWED_UPSERT_CAPACITY_KEYS)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      let expectedVersion: number | undefined;
      if (params.input.expectedVersion !== undefined) {
        if (
          typeof params.input.expectedVersion !== "number" ||
          !Number.isInteger(params.input.expectedVersion) ||
          params.input.expectedVersion < 0
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        expectedVersion = params.input.expectedVersion;
      }

      const validated = validateUserCapacityInput({
        weeklyCapacityTasks: params.input.weeklyCapacityTasks,
        weeklyCapacityHours: params.input.weeklyCapacityHours,
        defaultTaskHours: params.input.defaultTaskHours,
      });
      if (!validated.ok) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      return runWorkTx(trackedUow, async (repos) => {
        const wsCtx =
          await resolveWorkspaceMemberContextInTx<UserCapacityResponse>(
            repos,
            params.actor,
            params.workspaceId,
          );
        if (!wsCtx.ok) return wsCtx.failure;

        if (!isValidEntityId("usr", params.targetUserId)) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const targetUserId = params.targetUserId as UserId;

        const isWorkspaceAdmin = wsCtx.role === "admin";
        const isSelfNonViewer =
          wsCtx.role !== "viewer" && params.actor.userId === targetUserId;
        if (!isWorkspaceAdmin && !isSelfNonViewer) {
          await appendOutbox(repos, {
            workspaceId: wsCtx.workspaceId,
            projectId: null,
            eventType: "user_capacity.update",
            action: "user_capacity.update",
            outcome: "denied",
            actor: params.actor,
            targetType: "workspace",
            targetId: wsCtx.workspaceId,
            reasonCode: "FORBIDDEN",
            payload: { workspaceId: wsCtx.workspaceId },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const [targetUser, targetMembership] = await Promise.all([
          repos.users.findById(targetUserId),
          repos.memberships.findByWorkspaceAndUser(
            wsCtx.workspaceId,
            targetUserId,
          ),
        ]);
        if (
          !targetUser ||
          targetUser.disabledAt !== null ||
          !targetMembership
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const nowIso = deps.clock.now().toISOString();
        const saved = await repos.portfolios.upsertUserCapacity({
          workspaceId: wsCtx.workspaceId,
          userId: targetUserId,
          weeklyCapacityTasks: validated.weeklyCapacityTasks,
          weeklyCapacityHours: validated.weeklyCapacityHours,
          defaultTaskHours: validated.defaultTaskHours,
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          updatedBy: params.actor.userId,
          nowIso,
        });
        if (saved.kind === "version_conflict") {
          if (expectedVersion === undefined) {
            throw new RollbackWorkResultError(fail(400, "VALIDATION_ERROR", "error.validation"));
          }
          const current = await repos.portfolios.findUserCapacity(
            wsCtx.workspaceId,
            targetUserId,
          );
          throw new RollbackWorkResultError(
            fail(409, "VERSION_CONFLICT", "error.versionConflict", {
              currentVersion: current?.version ?? 0,
            }),
          );
        }

        await appendOutbox(repos, {
          workspaceId: wsCtx.workspaceId,
          projectId: null,
          eventType: "user_capacity.updated",
          action: "user_capacity.update",
          outcome: "succeeded",
          actor: params.actor,
          targetType: "user",
          targetId: targetUserId,
          reasonCode: null,
          payload: { workspaceId: wsCtx.workspaceId, targetUserId },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            capacity: {
              workspaceId: wsCtx.workspaceId,
              userId: targetUserId,
              displayName: targetUser.displayName,
              email: targetUser.email,
              role: targetMembership.role,
              weeklyCapacityTasks: saved.capacity.weeklyCapacityTasks,
              weeklyCapacityHours: saved.capacity.weeklyCapacityHours,
              defaultTaskHours: saved.capacity.defaultTaskHours,
              version: saved.capacity.version,
              isCustom: true,
              updatedAt: saved.capacity.updatedAt,
            },
          },
        };
      });
    },

    async getWorkspaceWorkload(params: {
      actor: AuditActorContext;
      workspaceId: string;
      query?: {
        portfolioId?: string;
        allocation?: readonly string[];
        period?: readonly string[];
        detailUserId?: readonly string[];
        detailGroup?: readonly string[];
        asOfDate?: readonly string[];
        includeSubtasks?: readonly string[];
      };
    }): Promise<WorkUseCaseResult<WorkspaceWorkloadResponse>> {
      let portfolioId: PortfolioId | null = null;
      if (params.query?.portfolioId !== undefined) {
        if (!isValidEntityId("ptf", params.query.portfolioId)) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        portfolioId = params.query.portfolioId as PortfolioId;
      }

      return runRead(async (repos) => {
        const wsCtx =
          await resolveWorkspaceMemberContextInTx<WorkspaceWorkloadResponse>(
            repos,
            params.actor,
            params.workspaceId,
          );
        if (!wsCtx.ok) return wsCtx.failure;

        const settings = await repos.workspaceSettings.findByWorkspaceId(
          wsCtx.workspaceId,
        );
        const timezone = settings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE;
        // Existing REST and MCP clients default to the all-time estimate.
        const allocation = params.query?.allocation?.[0] ?? "deadline";
        const period = params.query?.period?.[0] ?? "all";
        const detailGroup = params.query?.detailGroup?.[0];
        const detailUserId = params.query?.detailUserId?.[0];
        if (
          (params.query?.allocation?.length ?? 0) > 1 ||
          (allocation !== "deadline" && allocation !== "workdays") ||
          (params.query?.period?.length ?? 0) > 1 ||
          (period !== "all" && period !== "this_week" && period !== "next_week" && period !== "none") ||
          (params.query?.detailGroup?.length ?? 0) > 1 ||
          (detailGroup !== undefined && (detailUserId !== undefined ||
            (detailGroup !== "unassigned" && !(detailGroup === "previous" && period === "this_week")))) ||
          (params.query?.detailUserId?.length ?? 0) > 1 ||
          (detailUserId !== undefined && !isValidEntityId("usr", detailUserId))
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const resolvedFilter = resolveTaskFilter(
          {
            asOfDate: params.query?.asOfDate,
            ...(period !== "all" ? { dueBucket: [period] } : {}),
            includeSubtasks: params.query?.includeSubtasks,
          },
          { now: deps.clock.now(), timezone, actorUserId: params.actor.userId },
        );
        if (!resolvedFilter.ok) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }

        const detailReadChecks: DetailReadChecks = new Map();
        const accessOptions = {
          includeArchived: false,
          ...(detailUserId || detailGroup ? { detailReadChecks } : {}),
        };
        let scopedProjects: ProjectRecord[] = [];
        if (portfolioId !== null) {
          const portfolio = await repos.portfolios.findPortfolioById(portfolioId);
          if (!portfolio || portfolio.archivedAt || portfolio.workspaceId !== wsCtx.workspaceId) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          const [links, readableMap] = await Promise.all([
            repos.portfolios.listPortfolioProjectLinks([portfolio.id]),
            resolveReadableAggregateProjectsInTx(
              repos,
              params.actor,
              wsCtx.workspaceId,
              accessOptions,
            ),
          ]);
          for (const link of links) {
            const p = readableMap.get(link.projectId);
            if (p) scopedProjects.push(p);
          }
        } else {
          const readableMap = await resolveReadableAggregateProjectsInTx(
            repos,
            params.actor,
            wsCtx.workspaceId,
            accessOptions,
          );
          scopedProjects = Array.from(readableMap.values());
        }

        const projectById = new Map<ProjectId, ProjectRecord>(
          scopedProjects.map((p) => [p.id, p]),
        );

        // Only overdue work before Sunday belongs in the separate backlog.
        const previousFilter: ResolvedTaskFilter = {
          ...resolvedFilter.filter, dueBuckets: ["overdue"], completion: "incomplete",
          asOfDate: getTaskDueWeekBounds(resolvedFilter.filter.asOfDate, "this_week").start,
        };
        const spread = allocation === "workdays" && (period === "this_week" || period === "next_week");
        const effortFilter = spread ? { ...resolvedFilter.filter, dueBuckets: [] } : resolvedFilter.filter;
        const [memberships, savedCapacities, aggRows, previous, effortRows] = await Promise.all([
          repos.memberships.listByWorkspace(wsCtx.workspaceId),
          repos.portfolios.listUserCapacitiesByWorkspace(wsCtx.workspaceId),
          repos.portfolios.aggregateProjectsTasks(
            scopedProjects.map((p) => p.id),
            resolvedFilter.filter,
          ),
          period === "this_week" ? repos.portfolios.aggregateProjectsTasks(
            scopedProjects.map(p => p.id), previousFilter) : [],
          repos.portfolios.listEffort(scopedProjects.map(p => p.id), effortFilter),
        ]);

        const capByUser = new Map<UserId, UserCapacityRecord>(
          savedCapacities.map((c) => [c.userId, c]),
        );
        const userById = await repos.users.findByIds(
          memberships.map((m) => m.userId),
        );
        const activeMemberIds = new Set<UserId>();
        for (const m of memberships) {
          const u = userById.get(m.userId);
          if (u && u.disabledAt === null) {
            activeMemberIds.add(m.userId);
          }
        }

        type UserAcc = {
          totalTasks: number;
          openTasks: number;
          completedTasks: number;
          overdueTasks: number;
          dueTodayTasks: number;
          dueNext7DaysTasks: number;
          byProject: Map<
            ProjectId,
            {
              totalTasks: number;
              openTasks: number;
              completedTasks: number;
              overdueTasks: number;
            }
          >;
        };
        const accByUser = new Map<UserId, UserAcc>();
        let unassignedOpenTasks = 0;
        let unassignedTotalTasks = 0;
        let totalOpenTasks = 0;
        let totalCompletedTasks = 0;

        for (const row of aggRows) {
          totalOpenTasks += row.isCompleted ? 0 : row.taskCount;
          totalCompletedTasks += row.isCompleted ? row.taskCount : 0;

          if (row.assigneeId === null || !activeMemberIds.has(row.assigneeId)) {
            unassignedTotalTasks += row.taskCount;
            if (!row.isCompleted) {
              unassignedOpenTasks += row.taskCount;
            }
            continue;
          }

          let acc = accByUser.get(row.assigneeId);
          if (!acc) {
            acc = {
              totalTasks: 0,
              openTasks: 0,
              completedTasks: 0,
              overdueTasks: 0,
              dueTodayTasks: 0,
              dueNext7DaysTasks: 0,
              byProject: new Map(),
            };
            accByUser.set(row.assigneeId, acc);
          }

          acc.totalTasks += row.taskCount;
          if (row.isCompleted) {
            acc.completedTasks += row.taskCount;
          } else {
            acc.openTasks += row.taskCount;
            if (row.dueBucket === "overdue") acc.overdueTasks += row.taskCount;
            else if (row.dueBucket === "today") acc.dueTodayTasks += row.taskCount;
            else if (row.dueBucket === "next_7_days") {
              acc.dueNext7DaysTasks += row.taskCount;
            }
          }

          let slice = acc.byProject.get(row.effectiveProjectId);
          if (!slice) {
            slice = {
              totalTasks: 0,
              openTasks: 0,
              completedTasks: 0,
              overdueTasks: 0,
            };
            acc.byProject.set(row.effectiveProjectId, slice);
          }
          slice.totalTasks += row.taskCount;
          if (row.isCompleted) {
            slice.completedTasks += row.taskCount;
          } else {
            slice.openTasks += row.taskCount;
            if (row.dueBucket === "overdue") slice.overdueTasks += row.taskCount;
          }
        }

        const effort = new Map<UserId, { hours: number; defaults: number }>();
        for (const row of effortRows) {
          const hours = row.hours ?? capByUser.get(row.assigneeId)?.defaultTaskHours ?? DEFAULT_TASK_HOURS;
          const portion = workloadHours(hours, row.startOn, row.dueOn, effortFilter.asOfDate, period, spread);
          const sum = effort.get(row.assigneeId) ?? { hours: 0, defaults: 0 };
          sum.hours += portion * row.count;
          if (row.hours === null && portion > 0) sum.defaults += row.count;
          effort.set(row.assigneeId, sum);
        }
        const members: MemberWorkloadDto[] = [];
        let overloadedMemberCount = 0;

        for (const m of memberships) {
          const user = userById.get(m.userId);
          if (!user || user.disabledAt !== null) continue;
          const cap = capByUser.get(m.userId);
          const weeklyCapacityTasks =
            cap?.weeklyCapacityTasks ?? DEFAULT_USER_WEEKLY_CAPACITY_TASKS;
          const weeklyCapacityHours =
            cap?.weeklyCapacityHours ?? DEFAULT_USER_WEEKLY_CAPACITY_HOURS;
          const defaultTaskHours = cap?.defaultTaskHours ?? DEFAULT_TASK_HOURS;

          const acc = accByUser.get(m.userId);
          const openTasks = acc?.openTasks ?? 0;
          const util = computeCapacityUtilization(
            openTasks,
            weeklyCapacityTasks,
            weeklyCapacityHours,
            defaultTaskHours,
            effort.get(m.userId)?.hours ?? 0,
          );
          if (util.overloaded) overloadedMemberCount += 1;

          const byProject = acc
            ? Array.from(acc.byProject.entries())
                .map(([pid, s]) => ({
                  projectId: pid,
                  projectName: projectById.get(pid)?.name ?? pid,
                  totalTasks: s.totalTasks,
                  openTasks: s.openTasks,
                  completedTasks: s.completedTasks,
                  overdueTasks: s.overdueTasks,
                }))
                .sort((a, b) => b.openTasks - a.openTasks)
            : [];

          members.push({
            userId: m.userId,
            displayName: user.displayName,
            role: m.role,
            weeklyCapacityTasks,
            weeklyCapacityHours,
            defaultTaskHours,
            capacityVersion: cap?.version ?? 0,
            totalTasks: acc?.totalTasks ?? 0,
            openTasks,
            completedTasks: acc?.completedTasks ?? 0,
            overdueTasks: acc?.overdueTasks ?? 0,
            dueTodayTasks: acc?.dueTodayTasks ?? 0,
            dueNext7DaysTasks: acc?.dueNext7DaysTasks ?? 0,
            defaultEstimateCount: effort.get(m.userId)?.defaults ?? 0,
            estimatedHours: util.estimatedHours,
            utilizationPct: util.utilizationPct,
            overloaded: util.overloaded,
            byProject,
          });
        }

        let detail: WorkspaceWorkloadResponse["detail"];
        let groupDetail: WorkspaceWorkloadResponse["groupDetail"];
        const member = members.find((m) => m.userId === detailUserId);
        if (member || detailGroup) {
          const rows = await repos.portfolios.listOpenWorkloadTasks(
            member && !spread ? member.byProject
              .filter((p) => p.openTasks > 0 && detailReadChecks.has(p.projectId))
              .map((p) => p.projectId) : scopedProjects.filter(p => detailReadChecks.has(p.id)).map(p => p.id),
            detailGroup === "previous" ? previousFilter : member ? effortFilter : resolvedFilter.filter,
            member?.userId ?? null,
          );
          const tasks: WorkloadTaskDto[] = [];
          for (const { version, assigneeId, ...task } of rows) {
            if (detailGroup === "unassigned" && assigneeId && activeMemberIds.has(assigneeId)) continue;
            const hours = task.estimateHours ?? member?.defaultTaskHours ?? DEFAULT_TASK_HOURS;
            const allocatedHours = detailGroup === "previous" ? hours :
              workloadHours(hours, task.startOn, task.dueOn, effortFilter.asOfDate, period, spread);
            if (member && spread && !allocatedHours && !matchesTaskDueFilter(task.dueOn, effortFilter.asOfDate, period)) continue;
            if (await detailReadChecks.get(task.projectId)?.(task.id, version)) {
              tasks.push({ ...task, version, assigneeId, allocatedHours });
            }
          }
          tasks.sort((a, b) =>
            Number(a.dueOn === null) - Number(b.dueOn === null) ||
            (a.dueOn ?? "").localeCompare(b.dueOn ?? "") ||
            a.title.localeCompare(b.title) || a.id.localeCompare(b.id),
          );
          if (member) detail = { userId: member.userId, tasks };
          else if (detailGroup) groupDetail = { group: detailGroup, tasks };
        }

        members.sort(
          (a, b) =>
            b.utilizationPct - a.utilizationPct ||
            a.displayName.localeCompare(b.displayName),
        );

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            workspaceId: wsCtx.workspaceId,
            portfolioId,
            period, allocation,
            ...(detail ? { detail } : {}),
            ...(groupDetail ? { groupDetail } : {}),
            ...(period === "this_week" ? {
              previousOpenTasks: previous.reduce((sum, row) => sum + (row.isCompleted ? 0 : row.taskCount), 0),
            } : {}),
            asOfDate: resolvedFilter.filter.asOfDate,
            includeSubtasks: resolvedFilter.filter.includeSubtasks,
            projectCount: scopedProjects.length,
            totalOpenTasks,
            totalCompletedTasks,
            unassignedOpenTasks,
            unassignedTotalTasks,
            overloadedMemberCount,
            members,
          },
        };
      });
    },
  };
}
