import {
  CONTRACT_VERSION, type ScheduleDates, type InvestmentRecoveryResponse, type InvestmentAction, type InvestmentFlow, type InvestmentQueueItem,
  type InvestmentQueueResponse, type InvestmentSnapshot, type InvestmentWorkflowResponse,
  type InvestmentProjectStats, type DeliveryPlan, type InvestmentLog,
} from "@prood/contracts";
import {
  isTaskCompleted, canWriteProjectTasks, addDaysToIsoDate, DEFAULT_WORKSPACE_TIMEZONE, formatDateInTimezone, isValidEntityId, isValidIsoDate,
  MAX_PROJECTS_PER_PORTFOLIO, MAX_PROJECT_NAME_LENGTH, resolveTaskFilter,
  type AuditActorContext, type PortfolioId, type ProjectId, type UserId, type WorkspaceId,
} from "@prood/domain";
import type { PlanningRecord, PortfolioRecord, ProjectRecord, TransactionRepositories } from "../persistence.js";
import { fail, isPlainObject, RollbackWorkResultError, runWorkTx, type WorkRuntime, type WorkUseCaseResult } from "./shared.js";
import { resolveActorProjectContext } from "../work-helpers.js";
import { insertProjectInTx } from "./projects-use-cases.js";
import { lockSources, pendingSources } from "./investments.js";
import type { Reports } from "./planning.js";

export type Checks = Map<ProjectId, (id: string, version: number) => Promise<boolean>>;
export type ResolveProjects = (repos: TransactionRepositories, actor: AuditActorContext, workspace: WorkspaceId,
  options: { includeArchived: boolean; detailReadChecks?: Checks }) => Promise<Map<ProjectId,ProjectRecord>>;
type Result = InvestmentQueueResponse | InvestmentWorkflowResponse;
type Scope = { portfolio: string; quarter: string };
const invalid = () => fail(400, "VALIDATION_ERROR", "error.validation");
const denied = () => fail(404, "NOT_FOUND", "error.notFound");
const conflict = () => fail(409, "VERSION_CONFLICT", "error.versionConflict");
const text = (v: unknown, n: number): v is string => typeof v === "string" && v.length <= n;
const date = (v: unknown): v is string => typeof v === "string" && isValidIsoDate(v);
const cost = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n <= 1e13;
const metric = (n: unknown) => n === null || (typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 1e13);

function validSchedule(value: unknown, included: string[], schedules: DeliveryPlan[]): value is DeliveryPlan {
  if (!isPlainObject(value) || Object.keys(value).length !== 12 || !text(value.item,64) || !included.includes(value.item) ||
      !(value.start === null || date(value.start)) || !(value.end === null || date(value.end)) ||
      (value.start && value.end && value.start > value.end) || !text(value.milestone,120) ||
      !(value.milestoneOn === null || date(value.milestoneOn)) ||
      typeof value.reached !== "boolean" || (value.reached && !value.milestoneOn) ||
      !!value.milestone.trim() !== !!value.milestoneOn ||
      !(value.forecast === null || cost(value.forecast)) || !text(value.goal,200) || !text(value.unit,32) ||
      !metric(value.target) || !metric(value.actual) ||
      !(value.dependsOn === null || (text(value.dependsOn,64) && included.includes(value.dependsOn)))) return false;
  const seen = new Set([value.item]);
  let previous: string | null = value.dependsOn;
  while (previous) {
    if (seen.has(previous)) return false;
    seen.add(previous);
    previous = schedules.find(s => s.item === previous)?.dependsOn ?? null;
  }
  return true;
}

function validLog(value: unknown, quarter: string, roles: number, today: string): value is InvestmentLog {
  return isPlainObject(value) && Object.keys(value).length === 7 && text(value.item,64) && text(value.id,64) && /^[a-zA-Z0-9_-]+$/.test(value.id) &&
    text(value.person,64) && date(value.date) && value.date <= today &&
    quarter === value.date.slice(0,4) + "-Q" + Math.ceil(Number(value.date.slice(5,7)) / 3) &&
    typeof value.hours === "number" && value.hours >= 0 && value.hours <= 24 &&
    Number(value.hours.toFixed(2)) === value.hours && (value.cost === null || cost(value.cost)) &&
    (value.role === null || (typeof value.role === "number" && Number.isInteger(value.role) &&
      value.role >= 0 && value.role < roles));
}

export function scheduleDates({start,end,milestone,milestoneOn,dependsOn}:ScheduleDates):ScheduleDates {
  return {start,end,milestone,milestoneOn,dependsOn};
}
export const sameScheduleDates = (a:ScheduleDates,b:ScheduleDates) =>
  JSON.stringify(scheduleDates(a)) === JSON.stringify(scheduleDates(b));
const hasPlan = (s:DeliveryPlan) => !!(s.start || s.end || s.milestoneOn || s.dependsOn);

function linkedProjects(flow: InvestmentFlow, proposal: InvestmentSnapshot) {
  const included = proposal.results.find(r => r.id === flow.adopted)?.included ?? [];
  return [...new Set(proposal.plan.items.filter(i => included.includes(i.id))
    .map(i => i.projectId ?? flow.links.find(l => l.item === i.id)?.project)
    .filter((id): id is ProjectId => !!id))];
}

export async function projectStats(repos: TransactionRepositories, ids: ProjectId[], quarter: string,
  projects: Map<ProjectId,ProjectRecord>, checks: Checks, actor: UserId, now: Date, timezone: string,
  options?:{ reports:readonly PlanningRecord[]; includeSubtasks:boolean }) {
  const reports = options?.reports ?? await repos.portfolios.planning(ids,"reports");
  const filter = resolveTaskFilter({ includeSubtasks: options?.includeSubtasks ?? true }, { now, timezone, actorUserId: actor });
  const stats: InvestmentProjectStats[] = [];
  // Placements are references. Only the first authorized occurrence contributes work.
  const counted = new Set<string>();
  for (const id of ids) {
    const project = projects.get(id);
    if (!project) continue;
    const latest = reports.find(r => r.projectId === id)?.content as Reports | undefined;
    const check = checks.get(id);
    const context = await resolveActorProjectContext(repos,actor,project);
    const row: InvestmentProjectStats = { project: id, name: project.name,
      archived: !!project.archivedAt, canCreate: !project.archivedAt && !!check && canWriteProjectTasks(context?.role ?? null), start: null, end: null, milestones: [],
      monthlyHours:[0,0,0], undatedHours:0, estimateHours: null, actualHours: null, partial: !check, reported: latest?.published[0]?.date ?? null };
    if (check && filter.ok) {
      row.tasks = row.completed = 0;
      for (const task of await repos.tasks.listFilteredByProject(id,filter.filter)) {
        if (!await check(task.id,task.version)) { row.partial = true; continue; }
        row.tasks++;
        if (isTaskCompleted(task)) row.completed++;
        const from = task.startOn ?? task.dueOn;
        const until = task.dueOn ?? task.startOn;
        if (from && (!row.start || row.start > from)) row.start = from;
        if (until && (!row.end || row.end < until)) row.end = until;
        if (task.taskKind === "milestone" && task.dueOn) row.milestones.push({name: task.title,date: task.dueOn});
        if (counted.has(task.id)) continue;
        counted.add(task.id);
        let dated = 0;
        for (const log of task.workLogs ?? []) {
          const cents = Math.round(log.hours * 100);
          dated += cents;
          const month = Number(log.date.slice(5,7))-1;
          if (log.date.slice(0,4) + "-Q" + (1 + Math.floor(month/3)) === quarter) {
            const index = month % 3;
            row.monthlyHours[index] = (Math.round(row.monthlyHours[index]! * 100) + cents)/100;
          }
        }
        row.undatedHours = (Math.round(row.undatedHours*100) + Math.round((task.actualHours ?? 0)*100) - dated)/100;
        if (task.estimateHours != null) row.estimateHours = (row.estimateHours ?? 0) + task.estimateHours;
        if (task.actualHours != null) row.actualHours = (row.actualHours ?? 0) + task.actualHours;
      }
    }
    stats.push(row);
  }
  return stats;
}

// Compute a personal queue on read. No private proposal text is copied into general inbox notifications.
async function notices(repos: TransactionRepositories, target: PortfolioRecord, flow: InvestmentFlow,
  proposal: InvestmentSnapshot, user: UserId, today: string, timezone: string, seen: Set<string>) {
  const base = { portfolio: target.id, name: target.name, quarter: flow.quarter, revision: flow.revision };
  const result: InvestmentQueueItem[] = [];
  const stage = flow.stage;
  if ((stage === "review" && flow.reviewer === user) || (stage === "decision" && flow.approver === user) ||
      (stage === "returned" && flow.applicant === user)) result.push({ ...base, type: stage });
  if (stage === "approved" && user === flow.approver) {
    for (const change of flow.changes ?? []) if (!change.decision) {
      result.push({...base,type:"requestChange",itemId:change.item,
        item:proposal.plan.items.find(i=>i.id===change.item)?.name});
    }
  }
  if (stage !== "approved" || proposal.plan.owner !== user && flow.applicant !== user) return result;
  const { lateDays, milestoneDays } = flow.rules;
  if (milestoneDays !== null) {
    for (const s of flow.schedules) {
      if (!s.reached && s.milestoneOn && s.milestoneOn <= addDaysToIsoDate(today,-milestoneDays)) {
        const item = proposal.plan.items.find(i => i.id === s.item)!;
        const project = item.projectId ?? flow.links.find(l => l.item === s.item)?.project;
        const key = JSON.stringify([project ?? flow.portfolio + "/" + s.item,s.milestone,s.milestoneOn]);
        if (seen.has(key)) continue;
        seen.add(key);
        result.push({ ...base, type: "milestone", item: item.name, itemId: item.id });
      }
    }
  }
  if (lateDays !== null) {
    const ids = linkedProjects(flow,proposal);
    const reports = await repos.portfolios.planning(ids,"reports");
    for (const id of ids) {
      const latest = reports.find(r => r.projectId === id)?.content as Reports | undefined;
      const since = latest?.published[0]?.date ??
        formatDateInTimezone(new Date(flow.history.find(e => e.action === "approve")!.at),timezone);
      if (seen.has(id) || since > addDaysToIsoDate(today,-lateDays)) continue;
      seen.add(id);
      result.push({ ...base, type: "late", project: id });
    }
  }
  return result;
}

export function investmentOperations(runtime: WorkRuntime, resolve: ResolveProjects) {
  const { trackedUow, deps, appendOutbox } = runtime;
  return {
    // Legacy broken references: only an active workspace admin may withdraw.
    // Never return the proposal, project names, participants or history from this endpoint.
    async investmentRecovery(actor: AuditActorContext, workspace: string, portfolio: string,
      change?: { body: unknown }): Promise<WorkUseCaseResult<InvestmentRecoveryResponse>> {
      const user = actor.userId;
      if (!user || !isValidEntityId("wks",workspace) || !isValidEntityId("ptf",portfolio)) return denied();
      const wid = workspace as WorkspaceId;
      const id = portfolio as PortfolioId;
      return runWorkTx(trackedUow,async repos => {
        const member = await repos.memberships.findByWorkspaceAndUser(wid,user);
        if (!member || (await repos.users.findById(user))?.disabledAt !== null) return denied();
        if (member.role !== "admin") {
          if (change) {
            await appendOutbox(repos, {
              workspaceId: wid, projectId: null, actor,
              eventType: "investment.recovery.denied", action: "investment.recovery", outcome: "denied",
              targetType: "workspace", targetId: wid,
              reasonCode: "FORBIDDEN", payload: {},
            });
          }
          return denied();
        }
        const target = await repos.portfolios.findPortfolioById(id,{forUpdate:!!change});
        if (!target || target.workspaceId !== wid || target.archivedAt || target.deletedAt) return denied();
        const body = change?.body;
        if (change && (!isPlainObject(body) || typeof body.quarter !== "string" ||
            !Number.isSafeInteger(body.version) || body.action !== "withdraw")) return invalid();
        const pending: InvestmentRecoveryResponse["pending"] = [];
        const flows = await repos.portfolios.investmentFlows(wid,{portfolio:id}) as InvestmentFlow[];
        for (const flow of flows) {
          if (flow.stage !== "review" && flow.stage !== "decision") continue;
          if (change && (!isPlainObject(body) || body.quarter !== flow.quarter)) continue;
          for (const pid of [...await pendingSources(repos,flow)].sort()) {
            const source = await repos.projects.findByIdIncludingLifecycle(pid,!!change);
            if (source && !source.deletedAt) continue;
            if (change && isPlainObject(body)) {
              if (body.version !== flow.version) return conflict();
              const version = flow.version++;
              flow.stage = "withdrawn";
              flow.history.push({action:"withdraw",revision:flow.revision,by:user,at:deps.clock.now().toISOString(),
                reviewer:flow.reviewer,approver:flow.approver,reason:"Project deleted"});
              if (!await repos.portfolios.saveInvestmentFlow(id,flow.quarter,flow.revision,version,flow,null,null)) return conflict();
              return {ok:true,data:{contractVersion:CONTRACT_VERSION,pending}};
            }
            pending.push({quarter:flow.quarter,version:flow.version});
            break;
          }
        }
        return change ? conflict() : {ok:true,data:{contractVersion:CONTRACT_VERSION,pending}};
      });
    },

    async investmentWorkflow(actor: AuditActorContext, workspace: string, scope?: Scope,
      change?: { body: unknown }): Promise<WorkUseCaseResult<Result>> {
      const user = actor.userId;
      if (!user || !isValidEntityId("wks", workspace) || (scope &&
        (!isValidEntityId("ptf",scope.portfolio) || !/^(19|20|21)\d{2}-Q[1-4]$/.test(scope.quarter)))) return denied();
      const workspaceId = workspace as WorkspaceId;
      const execute = async (repos: TransactionRepositories): Promise<WorkUseCaseResult<Result>> => {
        const member = await repos.memberships.findByWorkspaceAndUser(workspaceId,user);
        if (!member || member.role === "viewer" || (await repos.users.findById(user))?.disabledAt !== null) return denied();
        const admin = member.role === "admin";
        const id = scope?.portfolio as PortfolioId | undefined;
        const target = id && await repos.portfolios.findPortfolioById(id,{ forUpdate: !!change });
        if (scope && (!target || target.workspaceId !== workspaceId)) return denied();
        const converting = isPlainObject(change?.body) && change.body.action === "convert";
        const flows = await repos.portfolios.investmentFlows(workspaceId,id ?
          { portfolio: id, quarter: converting ? undefined : scope?.quarter } : { recipient: user }) as InvestmentFlow[];
        const empty = { contractVersion: CONTRACT_VERSION, items: [] };
        if (!scope && !flows.length) return { ok: true, data: empty };
        const checks: Checks = new Map();
        const projects = await resolve(repos,actor,workspaceId,{ includeArchived: true, detailReadChecks: scope ? checks : undefined });
        const now = deps.clock.now();
        const timezone = (await repos.workspaceSettings.findByWorkspaceId(workspaceId))?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE;
        const today = formatDateInTimezone(now,timezone);
        const seen = new Set<string>();
        const grants = (s: InvestmentSnapshot, uid: UserId, privileged: boolean) =>
          privileged || s.plan.owner === uid || s.plan.readers.includes(uid);
        const readable = (s: InvestmentSnapshot, map: Map<ProjectId,ProjectRecord>) =>
          s.plan.items.every(i => !i.projectId || map.has(i.projectId));
        const read = async (portfolio: PortfolioId,q: string,v?: number) =>
          await repos.portfolios.investment(portfolio,q,v) as InvestmentSnapshot | null;

        if (!scope || !target) {
          const items: InvestmentQueueItem[] = [];
          const available = await repos.portfolios.listPortfoliosByWorkspace(workspaceId);
          for (const f of flows) {
            const portfolio = available.find(p => p.id === f.portfolio);
            if (!portfolio || ![f.applicant,f.reviewer,f.approver].includes(user) && f.stage !== "approved") continue;
            const latest = await read(f.portfolio,f.quarter);
            if (!latest || !grants(latest,user,admin) || !readable(latest,projects)) continue;
            const frozen = latest.revision === f.revision ? latest : await read(f.portfolio,f.quarter,f.revision);
            if (!frozen || !grants(frozen,user,admin) || !readable(frozen,projects) ||
                f.links.some(l => !projects.has(l.project))) continue;
            items.push(...await notices(repos,portfolio,f,frozen,user,today,timezone,seen));
          }
          return { ok: true, data: { contractVersion: CONTRACT_VERSION, items } };
        }
        const quarter = scope.quarter;
        const latest = await read(target.id,quarter);
        if (!latest || !grants(latest,user,admin) || !readable(latest,projects)) return denied();
        if (target.archivedAt && change) return denied();
        const editable = !target.archivedAt && (admin || latest.plan.owner === user);
        let flow = flows.find(f => f.quarter === quarter) ?? null;
        let proposal = flow ? (flow.revision === latest.revision ? latest : await read(target.id,quarter,flow.revision)) : null;
        if (flow && (!proposal || !grants(proposal,user,admin) || !readable(proposal,projects) ||
            flow.links.some(l => !projects.has(l.project)))) {
          // Preserve the old ACL. Only the revision counter crosses the handoff boundary.
          if (!editable || !proposal || latest.revision <= flow.revision ||
              !["returned","withdrawn","deferred"].includes(flow.stage)) return denied();
          if (!change) return { ok:true, data:{ contractVersion:CONTRACT_VERSION, handoffVersion:flow.version,
            flow:null, proposal:null, editable, latest:latest.revision, projects:[], notices:[] } };
          if (!isPlainObject(change.body) || change.body.action !== "submit") return denied();
        }
        if (change) {
          let correction: import("@prood/contracts").InvestmentActivity["correction"];
          const body = change.body;
          if (!isPlainObject(body) || !text(body.action,24) || !text(body.reason ?? "",2000)) return invalid();
          const action = body.action as InvestmentAction;
          const reason = String(body.reason ?? "").trim();
          const version = flow?.version ?? 0;
          const at = now.toISOString();
          if (typeof body.version !== "number" || !Number.isSafeInteger(body.version) || body.version < 0) return invalid();
          if (typeof body.revision !== "number" || !Number.isSafeInteger(body.revision) || body.revision < 0) return invalid();
          if (body.version !== version || body.revision !== (action === "submit" ? latest.revision : flow?.revision)) return conflict();
          const canParticipate = async (uid: UserId) => {
            const m = await repos.memberships.findByWorkspaceAndUser(workspaceId,uid);
            if (!m || m.role === "viewer" || (await repos.users.findById(uid))?.disabledAt !== null ||
                !grants(latest,uid,m.role === "admin") || !proposal || !grants(proposal,uid,m.role === "admin")) return false;
            const visible = await resolve(repos,{ ...actor,userId: uid },workspaceId,{ includeArchived: true });
            return readable(latest,visible) && readable(proposal,visible) && !flow?.links.some(l=>!visible.has(l.project));
          };
          if (action === "submit" || action === "reassign") {
            if (action === "submit") {
              if (!editable) return denied();
              if (flow && !["returned","withdrawn","deferred"].includes(flow.stage)) return conflict();
              if (flow?.stage === "deferred" && flow.revision === latest.revision) return conflict();
              if (!latest.plan.recommended || !latest.plan.rationale.trim()) return invalid();
              if (!await lockSources(repos,latest.plan)) return denied();
              proposal = latest;
            } else {
              if (!flow || !["review","decision"].includes(flow.stage)) return conflict();
              if (!admin && flow.applicant !== user) return denied();
            }
            const applicant = action === "submit" ? user : flow!.applicant;
            const { reviewer, approver } = body;
            if (typeof reviewer !== "string" || !isValidEntityId("usr",reviewer) ||
                typeof approver !== "string" || !isValidEntityId("usr",approver) ||
                new Set([applicant,reviewer,approver]).size !== 3) return invalid();
            if (!await canParticipate(reviewer) || !await canParticipate(approver)) return denied();
            flow = { portfolio: target.id, quarter, revision: proposal!.revision, version, applicant,
              reviewer, approver, stage: "review", adopted: null, history: flow?.history ?? [],
              schedules: [], logs: [], links: [], rules: { lateDays: null, milestoneDays: null } };
          } else if (!flow || !proposal) return conflict();
          else if (action === "withdraw") {
            if (!["review","decision"].includes(flow.stage)) return conflict();
            if (flow.applicant !== user && !admin) return denied();
            flow.stage = "withdrawn";
          } else if (action === "return" || action === "review" || action === "approve" || action === "defer") {
            if (flow.stage !== "review" && flow.stage !== "decision") return conflict();
            if (flow.applicant === user || (flow.stage === "review" ? flow.reviewer : flow.approver) !== user) {
              await appendOutbox(repos, {
                workspaceId: workspaceId, projectId: null, actor,
                eventType: "investment.workflow.decide.denied", action: "investment.workflow.decide", outcome: "denied",
                targetType: "workspace", targetId: workspaceId,
                reasonCode: "FORBIDDEN", payload: {},
              });
              return denied();
            }
            if (action === "return") {
              if (!reason) return invalid();
              flow.stage = "returned";
            } else {
              if (!await canParticipate(flow.applicant) || !await canParticipate(flow.reviewer) ||
                  !await canParticipate(flow.approver)) return denied();
              if (action === "review" && flow.stage === "review") flow.stage = "decision";
              else if (action === "defer" && flow.stage === "decision") {
                if (!reason) return invalid();
                flow.stage = "deferred";
              } else if (action === "approve" && flow.stage === "decision") {
                if (!text(body.scenario,64) || !proposal.plan.visible.includes(body.scenario) || !reason) return invalid();
                flow.adopted = body.scenario;
                flow.stage = "approved";
              } else return conflict();
            }
          } else {
            const deciding = action === "acceptChange" || action === "rejectChange";
            if (!editable && !deciding && action !== "cancelChange") return denied();
            if (flow.stage !== "approved") return conflict();
            const included = proposal.results.find(r => r.id === flow!.adopted)!.included;
            if (deciding || action === "cancelChange") {
              const request = flow.changes?.find(c=>c.item === body.item && !c.decision);
              if (!request) return conflict();
              if (action === "cancelChange" ? request.by !== user && !admin :
                  flow.approver !== user || request.by === user) return denied();
              if (!reason) return invalid();
              if (action === "acceptChange") {
                const prior = flow.schedules.find(s=>s.item === request.item);
                if (!prior) return conflict();
                const reached = prior.milestone===request.after.milestone && !!request.after.milestoneOn &&
                  (request.reachedAfter ?? prior.reached);
                const next = {...prior,...request.after,reached};
                if (!validSchedule(next,included,flow.schedules)) return invalid();
                Object.assign(prior,request.after,{reached});
              }
              request.decision = {action,by:user,at,reason};
            } else if (action === "schedule" || action === "requestChange" || action === "measure" ||
              action === "goalSave" || action === "correctMeasurement") {
              const schedule = body.schedule;
              if (!validSchedule(schedule,included,flow.schedules)) return invalid();
              const prior = flow.schedules.find(s=>s.item === schedule.item);
              const changed = prior && !sameScheduleDates(prior,schedule);
              const tracked = flow.measurements?.filter(m=>m.item===schedule.item) ?? [];
              const pending = flow.changes?.some(c=>c.item===schedule.item && !c.decision);
              if (action === "requestChange") {
                if (!prior || !hasPlan(prior) || !changed || !reason || !hasPlan(schedule)) return invalid();
                if (pending) return conflict();
                if (flow.approver === user || !await canParticipate(flow.approver)) return denied();
                const sources = [...flow.links.map(l=>l.project),...proposal.plan.items.flatMap(i=>i.projectId ? [i.projectId] : [])];
                if (!await lockSources(repos,latest.plan,sources)) return denied();
                (flow.changes ??= []).push({item:schedule.item,by:user,at,reason,
                  before:scheduleDates(prior),after:scheduleDates(schedule),reachedBefore:prior.reached,
                  reachedAfter:prior.reached && prior.milestone===schedule.milestone && schedule.reached});
              } else {
                // Never rewrite a dated baseline through the goals, costs or direct schedule APIs.
                if ((changed && (hasPlan(prior) || pending)) || (pending && prior?.reached!==schedule.reached)) return conflict();
                if (action === "goalSave" || action === "measure" || action === "correctMeasurement") {
                  // Goal edits cannot change delivery dates, completion or forecasts.
                  if (changed || (!prior && hasPlan(schedule)) || schedule.reached!==(prior?.reached ?? false) ||
                      schedule.forecast!==(prior?.forecast ?? null)) return conflict();
                  const {baseline,direction,owner,date:day} = body;
                  const {item,goal,unit,target,actual} = schedule;
                  if (!(baseline === null || typeof baseline === "number" && metric(baseline)) ||
                      (direction !== "increase" && direction !== "decrease") ||
                      (baseline !== null && target !== null &&
                        (direction === "increase" ? target <= baseline : target >= baseline))) return invalid();
                  if (owner !== null) {
                    if (typeof owner !== "string" || !isValidEntityId("usr",owner)) return invalid();
                    const responsible = await repos.memberships.findByWorkspaceAndUser(workspaceId,owner);
                    if (!responsible || responsible.role==="viewer" || (await repos.users.findById(owner))?.disabledAt !== null) return invalid();
                  }
                  const config = {item,baseline,direction,owner:owner as UserId|null,by:user,at} as const;
                  if (action==="goalSave") {
                    if (actual!==(prior?.actual ?? null)) return conflict();
                  } else {
                    const last = tracked.at(-1);
                    if (!date(day) || day>today || actual===null || (last && day<last.date)) return invalid();
                    if (action==="correctMeasurement") {
                      if (!last || day!==last.date || !reason || actual===last.actual || !prior ||
                          goal!==prior.goal || unit!==prior.unit || target!==prior.target) return invalid();
                      // Correct the observed value against its original target and owner.
                      flow.measurements!.push({...last,actual,correctionReason:reason,by:user,at});
                    } else {
                      if (last?.date===day && last.actual!==null) return invalid();
                      (flow.measurements ??= []).push({...config,goal,unit,target,actual,date:day});
                    }
                  }
                  if (action!=="correctMeasurement") flow.goals = [...(flow.goals ?? []).filter(g=>g.item!==item),config];
                } else if (schedule.goal !== (prior?.goal ?? "") || schedule.unit !== (prior?.unit ?? "") ||
                    schedule.target !== (prior?.target ?? null) || schedule.actual !== (prior?.actual ?? null)) return conflict();
                const before = prior?.forecast ?? null;
                if (before !== schedule.forecast) {
                  if (before !== null && !reason) return invalid();
                  correction = {kind:"forecast",item:schedule.item,before,after:schedule.forecast};
                }
                flow.schedules = [...flow.schedules.filter(s => s.item !== schedule.item),schedule];
              }
            } else if (action === "rules") {
              const { lateDays, milestoneDays } = body;
              if (!(lateDays === null || cost(lateDays) && lateDays >= 1 && lateDays <= 365) ||
                  !(milestoneDays === null || cost(milestoneDays) && milestoneDays >= 1 && milestoneDays <= 365)) return invalid();
              flow.rules = { lateDays, milestoneDays };
            } else if (action === "log" || action === "correctLog") {
              const log = body.log;
              if (!validLog(log,quarter,proposal.plan.roles.length,today) || !included.includes(log.item) ||
                  !isValidEntityId("usr",log.person) || !await repos.memberships.findByWorkspaceAndUser(workspaceId,log.person) ||
                  (await repos.users.findById(log.person))?.disabledAt !== null) return invalid();
              const before = flow.logs.find(l=>l.id === log.id);
              if (action === "correctLog") {
                if (!before) return conflict();
                if (!reason || before.item !== log.item || before.person !== log.person ||
                    before.role !== log.role || before.date !== log.date) return invalid();
                correction = {kind:"log",before,after:log};
              } else if (before || flow.history.some(h=>h.correction?.kind === "log" && h.correction.before.id === log.id)) return conflict();
              const hours = flow.logs.filter(l => l.id !== log.id && l.person === log.person && l.date === log.date)
                .reduce((sum,l) => sum + Math.round(l.hours*100),Math.round(log.hours*100));
              if (hours > 2400) return invalid();
              if (before) flow.logs = flow.logs.map(l=>l.id === log.id ? log : l);
              else flow.logs.push(log);
            } else if (action === "removeLog") {
              const before = flow.logs.find(l => l.id === body.id);
              if (!before) return conflict();
              if (!reason) return invalid();
              correction = {kind:"log",before,after:null};
              flow.logs = flow.logs.filter(l => l.id !== body.id);
            } else if (action === "convert") {
              if (flow.changes?.some(c=>!c.decision)) return conflict();
              const item = proposal.plan.items.find(i => i.id === body.item);
              if (!item || !included.includes(item.id) || item.projectId || body.confirm !== true ||
                  item.name.trim().length > MAX_PROJECT_NAME_LENGTH) return invalid();
              if (flow.links.some(l => l.item === item.id)) return conflict();
              // The portfolio lock also serializes conversions of carried initiatives across quarters.
              const prior = flows.flatMap(f => f.links).find(l => l.item === item.id);
              if (prior) {
                if (!projects.has(prior.project)) return denied();
                flow.links.push(prior);
              } else {
                const links = await repos.portfolios.listPortfolioProjectLinks([target.id]);
                if (links.length >= MAX_PROJECTS_PER_PORTFOLIO) return conflict();
                const { project } = await insertProjectInTx(runtime,repos,actor,workspaceId,{
                  kind: "general", visibility: "private", name: item.name.trim(), description: item.benefit,
                });
                // A newly inserted project is empty and not in the initial permission map.
                const fresh = await resolve(repos,actor,workspaceId,{includeArchived:true,detailReadChecks:checks});
                if (!fresh.has(project.id)) throw new RollbackWorkResultError(denied());
                projects.set(project.id,project);
                const linked = await repos.portfolios.replacePortfolioProjects(target.id,workspaceId,
                  [...links.map(l => l.projectId), project.id],target.version,at);
                if (linked.kind !== "updated") throw new RollbackWorkResultError(conflict());
                flow.links.push({ item: item.id, project: project.id });
              }
            } else return invalid();
          }
          flow.version++;
          flow.history.push({ action, ...(correction && {correction}), revision: flow.revision, by: user, at, reason,
            reviewer: flow.reviewer, approver: flow.approver,
            ...(action === "approve" && flow.adopted && { scenario: flow.adopted }),
            ...(action === "convert" && { item: String(body.item) }) });
          // Narrow queue reads before decoding records. Delivery still rechecks every grant.
          const alerts = flow.stage === "approved" && (flow.rules.lateDays !== null || flow.rules.milestoneDays !== null);
          const recipient = flow.stage === "review" ? flow.reviewer : flow.stage === "decision" ? flow.approver :
            flow.stage === "returned" || alerts ? flow.applicant : null;
          if (!await repos.portfolios.saveInvestmentFlow(target.id,quarter,flow.revision,version,flow,
              recipient,alerts ? proposal!.plan.owner : null,
              flow.changes?.some(c=>!c.decision) ? flow.approver : null)) {
            throw new RollbackWorkResultError(conflict());
          }
        }
        let previous: InvestmentSnapshot | undefined;
        // Earlier submissions can have a narrower reader list than the current proposal.
        if (flow) {
          const allowed = new Set([flow.revision]);
          for (const v of new Set(flow.history.map(h => h.revision))) {
            if (allowed.has(v)) continue;
            const old = await read(target.id,quarter,v);
            if (old && grants(old,user,admin) && readable(old,projects)) {
              allowed.add(v);
              if (!previous || previous.revision < v) previous = old;
            }
          }
          flow = { ...flow, history: flow.history.filter(h => allowed.has(h.revision)) };
        }
        return { ok: true, data: { contractVersion: CONTRACT_VERSION, today, flow, proposal, previous, archived: !!target.archivedAt, editable, latest: latest.revision,
          projects: flow?.adopted && proposal ?
            await projectStats(repos,linkedProjects(flow,proposal),flow.quarter,projects,checks,user,now,timezone) : [],
          notices: !target.archivedAt && flow && proposal ? await notices(repos,target,flow,proposal,user,today,timezone,seen) : [] } };
      };
      return change ? runWorkTx(trackedUow,execute) : (deps.uow.runReadOnly ? deps.uow.runReadOnly(execute) : deps.uow.run(execute));
    },
  };
}
