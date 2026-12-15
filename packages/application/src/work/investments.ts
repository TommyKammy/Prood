import type { InvestmentFlow, InvestmentSnapshot } from "@prood/contracts";
import { isValidEntityId, type InvestmentPlan, type ProjectId } from "@prood/domain";
import type { TransactionRepositories } from "../persistence.js";
import { isPlainObject } from "./shared.js";

// A draft can change after submission. Both versions must stay available until the decision.
export async function pendingSources(repos: TransactionRepositories, flow: InvestmentFlow) {
  const read = async (revision?: number) =>
    await repos.portfolios.investment(flow.portfolio,flow.quarter,revision) as InvestmentSnapshot | null;
  const latest = await read();
  const frozen = latest?.revision === flow.revision ? latest : await read(flow.revision);
  return new Set([...flow.links.map(link=>link.project),...[latest,frozen].flatMap(s => s?.plan.items.flatMap(i => i.projectId ? [i.projectId] : []) ?? [])]);
}

// Serialize with project deletion, including when a new revision changes the sources.
export async function lockSources(repos: TransactionRepositories, plan: InvestmentPlan, additional: ProjectId[] = []) {
  const ids = new Set<ProjectId>([...additional,...plan.items.flatMap(i => i.projectId ? [i.projectId] : [])]);
  for (const id of [...ids].sort()) {
    const project = await repos.projects.findByIdIncludingLifecycle(id,true);
    if (!project || project.deletedAt) return false;
  }
  return true;
}

const text = (x: unknown, limit: number) => typeof x === "string" && x.length <= limit;
const label = (x: unknown) => typeof x === "string" && !!x.trim() && x.length <= 100;
const key = (x: unknown): x is string => typeof x === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(x);
const unique = (list: unknown[]) => new Set(list).size === list.length;
const ids = (x: unknown, max: number): x is string[] =>
  Array.isArray(x) && x.length <= max && unique(x) && x.every(key);
const amount = (x: unknown) => x === null ||
  (typeof x === "number" && Number.isSafeInteger(x) && x >= 0 && x <= 10_000_000_000_000);
const months = (x: unknown) => Array.isArray(x) && x.length === 3 && x.every(day =>
  day === null || (typeof day === "number" && day >= 0 && day <= 1_000_000 && Number(day.toFixed(2)) === day));
const shape = (x: unknown, fields: string): x is Record<string, unknown> =>
  isPlainObject(x) && Object.keys(x).every(k => fields.split(" ").includes(k));

export function validInvestment(p: unknown): p is InvestmentPlan {
  if (!shape(p, "owner readers budget roles items scenarios visible baseline recommended rationale") ||
      typeof p.owner !== "string" || !isValidEntityId("usr", p.owner) ||
      !ids(p.readers, 100) || p.readers.includes(p.owner) || !p.readers.every(id => isValidEntityId("usr", id)) ||
      !amount(p.budget) || !text(p.rationale, 4000) || !Array.isArray(p.roles) || p.roles.length > 20 ||
      !p.roles.every(r => shape(r, "name capacity") && label(r.name) && months(r.capacity)) ||
      !unique(p.roles.map(r => r.name.trim()))) return false;
  const roles = p.roles.length;
  if (!Array.isArray(p.items) || p.items.length > 100 || !p.items.every(i =>
    shape(i, "id name proposer benefit projectId fixed cost days sharedKey") && key(i.id) &&
    (i.sharedKey === undefined || key(i.sharedKey)) && label(i.name) &&
    text(i.proposer, 100) && text(i.benefit, 1000) && typeof i.fixed === "boolean" && amount(i.cost) &&
    (i.projectId === null || (typeof i.projectId === "string" && isValidEntityId("prj", i.projectId))) &&
    Array.isArray(i.days) && i.days.length === roles && i.days.every(months)) ||
    !unique(p.items.map(i => i.id)) ||
      !unique(p.items.map(i => JSON.stringify([i.projectId,i.sharedKey ?? i.id])))) return false;
  const candidates = new Set(p.items.filter(i => !i.fixed).map(i => i.id));
  if (!Array.isArray(p.scenarios) || p.scenarios.length < 2 || p.scenarios.length > 40 ||
      !p.scenarios.every(s => shape(s, "id name selected") && key(s.id) && label(s.name) &&
        ids(s.selected, 100) && s.selected.every(i => candidates.has(i))) ||
      !unique(p.scenarios.map(s => s.name.trim()))) return false;
  const scenarios = p.scenarios.map(s => s.id);
  return unique(scenarios) && ids(p.visible, 5) && p.visible.length >= 2 &&
    p.visible.every(id => scenarios.includes(id)) && key(p.baseline) && p.visible.includes(p.baseline) &&
    (p.recommended === null || (key(p.recommended) && p.visible.includes(p.recommended)));
}
