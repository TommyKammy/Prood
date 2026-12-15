import { CONTRACT_VERSION, type InvestmentFlow, type InvestmentSnapshot, type OutlookRow,
  type PortfolioOutlook, type Briefing, type BriefingResponse } from "@prood/contracts";
import { addDaysToIsoDate, completionWeek, DEFAULT_WORKSPACE_TIMEZONE, formatDateInTimezone,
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

export function portfolioInsights({trackedUow,deps}:WorkRuntime,resolve:ResolveProjects) {
  return {
    async portfolioOutlook(actor:AuditActorContext,workspace:string,ids:string[],from:string,to:string,mode="investment"):
      Promise<WorkUseCaseResult<PortfolioOutlook>> {
      const user = actor.userId;
      if (!user || !isValidEntityId("wks",workspace)) return denied();
      const wid = workspace as WorkspaceId;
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
        const readable = (s:InvestmentSnapshot|null):s is InvestmentSnapshot => !!s &&
          (m.role==="admin" || s.plan.owner===user || s.plan.readers.includes(user)) &&
          s.plan.items.every(i=>!i.projectId || projects.has(i.projectId));
        for (const portfolio of portfolios) {
          const target = await repos.portfolios.findPortfolioById(portfolio);
          if (!target || target.workspaceId!==wid || target.archivedAt) return denied();
          const flows = await repos.portfolios.investmentFlows(wid,{portfolio}) as InvestmentFlow[];
          const represented = new Set<ProjectId>();
          const targets = new Set(quarters);
          if (mode==="execution") {
            for (const flow of flows) if (flow.stage==="approved") targets.add(flow.quarter);
          }
          for (const quarter of targets) {
            const latest = await repos.portfolios.investment(portfolio,quarter) as InvestmentSnapshot|null;
            if (!readable(latest)) continue;
            const flow = flows.find(f=>f.quarter===quarter);
            const frozen = flow && flow.revision !== latest.revision ?
              await repos.portfolios.investment(portfolio,quarter,flow.revision) as InvestmentSnapshot|null : latest;
            if (!readable(frozen) || flow?.links.some(l=>!projects.has(l.project))) continue;
            const stage = flow && (flow.revision===latest.revision || ["review","decision","approved"].includes(flow.stage))
              ? flow.stage : "draft";
            const snapshot = stage==="draft" ? latest : frozen;
            const included = snapshot.results.find(r=>r.id===flow?.adopted)?.included ?? [];
            for (const item of snapshot.plan.items) {
              if (stage==="approved" && !included.includes(item.id)) continue;
              const project = item.projectId ?? flow?.links.find(l=>l.item===item.id)?.project ?? null;
              if (project) represented.add(project);
              const s = flow?.schedules.find(s=>s.item===item.id);
              const changes = flow?.changes?.filter(c=>c.item===item.id) ?? [];
              rows.push({portfolio,quarter,stage,project,name:item.name,item:item.id,sharedKey:item.sharedKey,
                outsideBudget:!quarters.includes(quarter),cost:item.cost,forecast:s?.forecast ?? null,
                original:changes[0]?.before ?? (s && scheduleDates(s)),current:s && scheduleDates(s),
                requested:changes.find(c=>!c.decision)?.after});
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
        const stats = await projectStats(repos,[...new Set(rows.flatMap(r=>r.project ? [r.project] : []))],
          from,projects,checks,user,deps.clock.now(),timezone);
        const byId = new Map(stats.map(s=>[s.project,s]));
        for (const row of rows) {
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
            if (b.mode==="audience") {
              if (!prior || prior.withdrawn || !prior.sources.every(visible)) return denied();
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
              if (selected.some(id=>!allowed.has(id))) return denied();
              snapshot = {...meta,readers,notes:{changes,concerns,decisions},owner:b.owner as UserId|null,due:b.due,
                sources:selected.map(latestSource)};
            } else return invalid();
            if (snapshot.owner!==null && snapshot.owner!==user && !readers.includes(snapshot.owner)) return invalid();
            for (const reader of readers) {
              if (!await member(repos,wid,reader)) return denied();
              const accessible = await resolve(repos,{...actor,userId:reader},wid,{includeArchived:false});
              if (snapshot.sources.some(s=>!accessible.has(s.project))) return denied();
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
