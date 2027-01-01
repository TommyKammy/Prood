import { CONTRACT_VERSION, type InvestmentFlow, type InvestmentSummary, type InvestmentSnapshot, type OutlookRow,
  type PortfolioOutlook, type Briefing, type BriefingResponse } from "@prood/contracts";
import { aggregateInvestmentCosts, addDaysToIsoDate, completionWeek, DEFAULT_WORKSPACE_TIMEZONE, formatDateInTimezone,
  isValidEntityId, isValidIsoDate, overlapsQuarters, quarterRange, MAX_PROJECTS_PER_PORTFOLIO,
  type AuditActorContext, type PortfolioId, type ProjectId, type UserId, type WorkspaceId } from "@prood/domain";
import { fail, isPlainObject, runWorkTx, type WorkRuntime, type WorkUseCaseResult } from "./shared.js";
import { projectStats, scheduleDates, type Checks, type ResolveProjects } from "./investment-workflow.js";
import type { Reports } from "./planning.js";
import type { TransactionRepositories } from "../persistence.js";

const invalid = () => fail(400,"VALIDATION_ERROR","error.validation");
const denied = () => fail(404,"NOT_FOUND","error.notFound");
const conflict = () => fail(409,"VERSION_CONFLICT","error.versionConflict");
async function member(repos: TransactionRepositories, workspace: WorkspaceId, user: UserId) {
  const m = await repos.memberships.findByWorkspaceAndUser(workspace,user);
  return m && m.role !== "viewer" && (await repos.users.findById(user))?.disabledAt === null ? m : null;
}

type Publication = Omit<Briefing,"sources"> & {
  withdrawn?:boolean;
  sources:{project:ProjectId; current:number; previous:number}[];
};
function validIds(ids:unknown,kind:"usr"|"prj",limit:number): ids is string[] {
  return Array.isArray(ids) && ids.length > 0 && ids.length <= limit && new Set(ids).size === ids.length &&
    ids.every(id=>typeof id==="string" && isValidEntityId(kind,id));
}

// The overview and outlook must use the same visibility checks and the same
// decision snapshot. null means absent, false means unavailable.
async function readQuarter(repos:TransactionRepositories, portfolio:PortfolioId, quarter:string,
  flow:InvestmentFlow|undefined, admin:boolean, user:UserId, getProjects:()=>Promise<ReadonlyMap<ProjectId,unknown>>,
  outsideBudget=false) {
  const readable = (s:InvestmentSnapshot|null):s is InvestmentSnapshot => !!s &&
    (admin || s.plan.owner===user || s.plan.readers.includes(user));
  const latest = await repos.portfolios.investment(portfolio,quarter) as InvestmentSnapshot|null;
  if (!latest) return null;
  if (!readable(latest)) return false;
  const frozen = flow && flow.revision !== latest.revision ?
    await repos.portfolios.investment(portfolio,quarter,flow.revision) as InvestmentSnapshot|null : latest;
  if (!readable(frozen)) return false;
  // An empty plan or one with no project sources needs no workspace-wide project scan.
  const sources = new Set((flow?.links ?? []).map(l=>l.project));
  for (const snapshot of [latest,frozen]) {
    for (const item of snapshot.plan.items) if (item.projectId) sources.add(item.projectId);
  }
  if (sources.size) {
    const projects = await getProjects();
    for (const source of sources) if (!projects.has(source)) return false;
  }
  const stage: InvestmentFlow['stage'] | "draft" = flow && (flow.revision===latest.revision || ["review","decision","approved"].includes(flow.stage))
    ? flow.stage : "draft";
  const snapshot = stage==="draft" ? latest : frozen;
  const included = snapshot.results.find(r=>r.id===flow?.adopted)?.included ?? [];
  const rows: OutlookRow[] = [];
  const adoptedName = stage==="approved" ? snapshot.plan.scenarios.find(s=>s.id===flow?.adopted)?.name : undefined;
  // A forecast reason belongs only to the last correction for that item and decision.
  const reasons = new Map<string,string>();
  if (stage==="approved") for (const event of flow?.history ?? []) {
    if (event.revision===snapshot.revision && event.correction?.kind==="forecast")
      reasons.set(event.correction.item,event.reason);
  }
  for (const item of snapshot.plan.items) {
    if (stage==="approved" && !included.includes(item.id)) continue;
    const project = item.projectId ?? flow?.links.find(l=>l.item===item.id)?.project ?? null;
    const s = stage==="approved" ? flow?.schedules.find(s=>s.item===item.id) : undefined;
    const changes = stage==="approved" ? flow?.changes?.filter(c=>c.item===item.id) ?? [] : [];
    const requested = changes.find(c=>!c.decision);
    rows.push({portfolio,quarter,stage,project,name:item.name,item:item.id,sharedKey:item.sharedKey,
      outsideBudget,cost:item.cost,forecast:s?.forecast ?? null,
      original:changes[0]?.before ?? (s && scheduleDates(s)),current:s && scheduleDates(s),
      revision:snapshot.revision,adoptedName,forecastReason:reasons.get(item.id) || undefined,
      scheduleReason:changes.slice().reverse().find(c=>c.decision?.action==="acceptChange")?.reason,
      requested:requested?.after,requestReason:requested?.reason});
  }
  return { snapshot, stage, rows, latest:latest.revision };
}

export function portfolioInsights({trackedUow,deps,appendOutbox}:WorkRuntime,resolve:ResolveProjects,
  userNames:(repos:TransactionRepositories,ids:readonly (UserId|null|undefined)[])=>Promise<Map<UserId,string>>) {
  return {
    async investmentSummary(actor:AuditActorContext,workspace:string,id:string,quarter:string):
      Promise<WorkUseCaseResult<InvestmentSummary>> {
      const user = actor.userId;
      if (!user || !isValidEntityId("wks",workspace) || !isValidEntityId("ptf",id)) return denied();
      if (!quarterRange(quarter,quarter).length) return invalid();
      const wid = workspace as WorkspaceId, portfolio = id as PortfolioId;
      const read = async (repos:TransactionRepositories):Promise<WorkUseCaseResult<InvestmentSummary>>=>{
        const m = await member(repos,wid,user);
        if (!m) return denied();
        const target = await repos.portfolios.findPortfolioById(portfolio);
        if (!target || target.workspaceId!==wid || target.archivedAt || target.deletedAt) return denied();
        const [flow] = await repos.portfolios.investmentFlows(wid,{portfolio,quarter}) as InvestmentFlow[];
        const admin = m.role==="admin";
        const result = await readQuarter(repos,portfolio,quarter,flow,admin,user,
          ()=>resolve(repos,actor,wid,{includeArchived:true}));
        const base = {contractVersion:CONTRACT_VERSION,quarter} as const;
        if (!result) {
          // Only admins can start a plan. Others cannot distinguish hidden from absent.
          if (result===false || !admin) return denied();
          return {ok:true,data:{...base,plan:null}};
        }
        const {snapshot,stage,rows} = result;
        const {plan,revision} = snapshot;
        const scenario = plan.scenarios.find(s=>s.id===(stage==="approved" ? flow?.adopted : plan.recommended));
        const totals = aggregateInvestmentCosts(rows);
        const lastQuarter = (date?:string|null) => date ? date.slice(0,4)+"-Q"+Math.ceil(Number(date.slice(5,7))/3) : null;
        const delayed = rows.filter(r=>{
          const before = lastQuarter(r.original?.end), now = lastQuarter(r.current?.end);
          return r.stage==="approved" && before && now && before<=quarter && now>quarter;
        }).length;
        type Amount = typeof totals.cost;
        const complete = (x:Amount) => x.missing || x.conflicts || x.total===null ? null : Number(x.total);
        const groups = new Map<ProjectId,OutlookRow[]>();
        for (const row of rows) if (row.stage==="approved" && row.project) {
          const group = groups.get(row.project) ?? [];
          group.push(row);
          groups.set(row.project,group);
        }
        return {ok:true,data:{...base,plan:{
          stage,revision,latest:result.latest,delayed,scenario:scenario?.name ?? null,comparisons:plan.visible.length,budget:plan.budget,
          cost:complete(totals.cost),forecast:complete(totals.forecast),
          missingCost:totals.cost.missing + totals.cost.conflicts,
          missingForecast:totals.forecast.missing + totals.forecast.conflicts,
          projects:[...groups].map(([id,items])=>{
            const {cost,forecast} = aggregateInvestmentCosts(items);
            return {id,cost:complete(cost),forecast:complete(forecast)};
          }),
        }}};
      };
      return deps.uow.runReadOnly ? deps.uow.runReadOnly(read) : deps.uow.run(read);
    },

    async portfolioOutlook(actor:AuditActorContext,workspace:string,ids:string[],from:string,to:string,
      mode="investment",includeSubtasks="true"):
      Promise<WorkUseCaseResult<PortfolioOutlook>> {
      const user = actor.userId;
      if (!user || !isValidEntityId("wks",workspace)) return denied();
      const wid = workspace as WorkspaceId;
      if (includeSubtasks!=="true" && includeSubtasks!=="false") return invalid();
      const quarters = quarterRange(from,to);
      const portfolios = [...new Set(ids)] as PortfolioId[];
      if ((mode!=="investment" && mode!=="execution") || !quarters.length || !ids.length || ids.length > 12 || ids.some(id=>!isValidEntityId("ptf",id))) return invalid();
      const read = async (repos:TransactionRepositories):Promise<WorkUseCaseResult<PortfolioOutlook>>=>{
        const m = await member(repos,wid,user);
        if (!m) return denied();
        const checks:Checks = new Map();
        const projects = await resolve(repos,actor,wid,{includeArchived:true,detailReadChecks:checks});
        const links = await repos.portfolios.listPortfolioProjectLinks(portfolios);
        const rows:OutlookRow[] = [];
        for (const portfolio of portfolios) {
          const target = await repos.portfolios.findPortfolioById(portfolio);
          if (!target || target.workspaceId!==wid || target.archivedAt || target.deletedAt) return denied();
          const flows = await repos.portfolios.investmentFlows(wid,{portfolio}) as InvestmentFlow[];
          const represented = new Set<ProjectId>();
          const targets = new Set(quarters);
          if (mode==="execution") {
            for (const flow of flows) if (flow.stage==="approved") targets.add(flow.quarter);
          }
          for (const quarter of targets) {
            const result = await readQuarter(repos,portfolio,quarter,flows.find(f=>f.quarter===quarter),
              m.role==="admin",user,async ()=>projects,!quarters.includes(quarter));
            if (!result) continue;
            for (const row of result.rows) {
              if (row.project) represented.add(row.project);
              rows.push(row);
            }
          }
          for (const link of links) {
            if (link.portfolioId !== portfolio || represented.has(link.projectId)) continue;
            const project = projects.get(link.projectId);
            if (project && !project.archivedAt) rows.push({portfolio,quarter:null,stage:"existing",project:project.id,
              name:project.name,item:null,cost:null,forecast:null});
          }
        }
        const timezone = (await repos.workspaceSettings.findByWorkspaceId(wid))?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE;
        const projectIds = [...new Set(rows.flatMap(r=>r.project ? [r.project] : []))];
        const reports = projectIds.length ? await repos.portfolios.planning(projectIds,"reports") : [];
        const stats = await projectStats(repos,projectIds,
          from,projects,checks,user,deps.clock.now(),timezone,{reports,includeSubtasks:includeSubtasks==="true"});
        const leads = new Map(reports.map(r=>[r.projectId,(r.content as Reports).profile?.leadId]));
        const names = await userNames(repos,[...leads.values()]);
        const byId = new Map(stats.map(s=>[s.project,s]));
        for (const row of rows) {
          const lead = row.project && leads.get(row.project);
          if (lead) row.leadName = names.get(lead);
          const s = row.project && byId.get(row.project);
          if (s) row.tasks = {start:s.start,end:s.end,completed:s.completed ?? 0,count:s.tasks ?? 0,partial:s.partial};
        }
        const visible = mode==="investment" ? rows : rows.filter(row=>
          [row.original,row.current,row.requested,row.tasks].some(d=>overlapsQuarters(d,from,to)));
        return {ok:true,data:{contractVersion:CONTRACT_VERSION,rows:visible}};
      };
      return deps.uow.runReadOnly ? deps.uow.runReadOnly(read) : deps.uow.run(read);
    },

    async portfolioBriefings(actor:AuditActorContext,workspace:string,id:string,change?:{body:unknown}):
      Promise<WorkUseCaseResult<BriefingResponse>> {
      const user = actor.userId;
      if (!user || !isValidEntityId("wks",workspace) || !isValidEntityId("ptf",id)) return denied();
      const wid = workspace as WorkspaceId, portfolio = id as PortfolioId;
      return runWorkTx<BriefingResponse>(trackedUow,async repos=>{
        if (!await member(repos,wid,user)) return denied();
        const target = await repos.portfolios.findPortfolioById(portfolio,{forUpdate:!!change});
        if (!target || target.workspaceId!==wid || target.archivedAt) return denied();
        const now = deps.clock.now();
        const timezone = (await repos.workspaceSettings.findByWorkspaceId(wid))?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE;
        const week = completionWeek(formatDateInTimezone(now,timezone),timezone).start;
        const projects = await resolve(repos,actor,wid,{includeArchived:false});
        const links = await repos.portfolios.listPortfolioProjectLinks([portfolio]);
        const allowed = new Set(links.map(l=>l.projectId).filter(id=>projects.has(id)));
        // Use the same Sunday–Saturday boundary as calendar, task filters and project reports.
        const entries = await repos.portfolios.planning([...allowed].sort(),"reports",!!change);
        const published = new Map(entries.map(e=>[e.projectId,(e.content as Reports).published]));
        const stored = await repos.portfolios.briefings(portfolio) as Publication[];
        const visible = (s:Publication["sources"][number])=>allowed.has(s.project) &&
          (published.get(s.project)?.length ?? 0)>=Math.max(s.current,s.previous);
        const present = ({sources,withdrawn,...record}:Publication):Briefing=>({
          ...record,sources:sources.map(({project,current,previous})=>{
            const history = published.get(project);
            const report = current ? history?.at(-current) : null;
            return {project,name:projects.get(project)!.name,health:report?.health ?? null,
              prior:previous ? history?.at(-previous)?.health ?? null : null,
              progress:report?.progress ?? "",concerns:report?.concerns ?? "",next:report?.next ?? "",date:report?.date ?? null};
          }),
        });
        // Published reports are append-only, newest first. Pin their position from the tail.
        const latestSource = (project:ProjectId)=>{
          const history = published.get(project) ?? [];
          const reference = (start:string,end:string)=>{
            const i = history.findIndex(r=>r.date>=start && r.date<end);
            return i<0 ? 0 : history.length-i;
          };
          return {project,current:reference(week,addDaysToIsoDate(week,7)),
            previous:reference(addDaysToIsoDate(week,-7),week)};
        };
        let preview:BriefingResponse["preview"];
        if (change) {
          const b = change.body;
          if (!isPlainObject(b) || typeof b.week!=="string" || !isValidIsoDate(b.week)) return invalid();
          if (typeof b.revision !== "number" || !Number.isSafeInteger(b.revision) || b.revision < 0) return invalid();
          const prior = stored.find(p=>p.week===b.week && p.author===user);
          const revision = prior?.revision ?? 0;
          if (b.revision!==revision || (b.action!=="withdraw" && b.week!==week)) return conflict();
          const meta = {week:b.week,revision:revision+1,author:user,at:now.toISOString()};
          let snapshot:Publication;
          if (b.action==="withdraw") {
            // An author can always supersede their own report without reading hidden sources.
            if (!prior || prior.withdrawn) return conflict();
            snapshot = {...meta,withdrawn:true,sources:[],readers:[],notes:{changes:"",concerns:"",decisions:""},owner:null,due:null};
          } else {
            if ((b.action!=="preview" && b.action!=="publish") || !validIds(b.readers,"usr",100) ||
                b.readers.includes(user)) return invalid();
            const readers = b.readers as UserId[];
            // Do not distinguish inaccessible projects from inaccessible recipients.
            const denyPublication = async () => {
              await appendOutbox(repos, {
                workspaceId: wid, projectId: null, actor,
                eventType: "portfolio.briefing.publish.denied", action: "portfolio.briefing.publish", outcome: "denied",
                targetType: "workspace", targetId: wid,
                reasonCode: "FORBIDDEN", payload: {},
              });
              return denied();
            };
            if (b.mode==="audience") {
              if (!prior || prior.withdrawn || !prior.sources.every(visible)) return denyPublication();
              snapshot = {...prior,...meta,readers};
            } else if (b.mode==="content") {
              if (!validIds(b.projects,"prj",MAX_PROJECTS_PER_PORTFOLIO) || !isPlainObject(b.notes)) return invalid();
              const {changes,concerns,decisions} = b.notes;
              if (typeof changes!=="string" || typeof concerns!=="string" || typeof decisions!=="string" ||
                  [changes,concerns,decisions].some(t=>t.length>2000) ||
                  !(b.owner===null || typeof b.owner==="string") ||
                  !(b.due===null || typeof b.due==="string" && isValidIsoDate(b.due)) ||
                  (decisions.trim() && (!b.owner || !b.due))) return invalid();
              const selected = b.projects as ProjectId[];
              if (selected.some(id=>!allowed.has(id))) return denyPublication();
              snapshot = {...meta,readers,notes:{changes,concerns,decisions},owner:b.owner as UserId|null,due:b.due,
                sources:selected.map(latestSource)};
            } else return invalid();
            if (snapshot.owner!==null && snapshot.owner!==user && !readers.includes(snapshot.owner)) return invalid();
            for (const reader of readers) {
              if (!await member(repos,wid,reader)) return denyPublication();
              const accessible = await resolve(repos,{...actor,userId:reader},wid,{includeArchived:false});
              if (snapshot.sources.some(s=>!accessible.has(s.project))) return denyPublication();
            }
            const pins = snapshot.sources.map(s=>({...s,name:projects.get(s.project)!.name}));
            if (b.action==="preview") {
              preview = {report:present(snapshot),pins};
            } else {
              const expected = b.pins;
              if (!Array.isArray(expected) || expected.length!==pins.length || pins.some((pin,i)=>{
                const seen:unknown = expected[i];
                return !isPlainObject(seen) || pin.project!==seen.project || pin.name!==seen.name ||
                  pin.current!==seen.current || pin.previous!==seen.previous;
              })) return conflict();
            }
          }
          if (!preview) {
            if (!await repos.portfolios.publishBriefing(portfolio,snapshot.week,user,snapshot.revision,snapshot)) return conflict();
            stored.unshift(snapshot);
          }
        }
        const reports:Briefing[] = [];
        const own:BriefingResponse["own"] = [];
        const seen = new Set<string>();
        for (const record of stored) {
          const key = record.author+"/"+record.week;
          if (seen.has(key)) continue;
          seen.add(key);
          if (record.author!==user && !record.readers.includes(user)) continue;
          const state = record.withdrawn ? "withdrawn" : record.sources.every(visible) ? "published" : "hidden";
          if (record.author===user) own.push({week:record.week,revision:record.revision,state});
          if (state==="published") reports.push(present(record));
        }
        const available = [...allowed].map(project=>({project,name:projects.get(project)!.name,
          date:published.get(project)?.[0]?.date ?? null}));
        return {ok:true,data:{contractVersion:CONTRACT_VERSION,week,reports,own,available,preview}};
      });
    },
  };
}
