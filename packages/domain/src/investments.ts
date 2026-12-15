import type { ProjectId, UserId } from "./id.js";

// Amounts are whole JPY. Blank days are unknown, while zero means no work or no capacity.
export type InvestmentMonths = [number | null, number | null, number | null];
export interface InvestmentItem {
  sharedKey?: string;
  id: string;
  name: string;
  proposer: string;
  benefit: string;
  projectId: ProjectId | null;
  fixed: boolean;
  cost: number | null;
  days: InvestmentMonths[]; // one row per role, in the same order
}

export interface InvestmentScenario {
  id: string;
  name: string;
  selected: string[];
}

export interface InvestmentPlan {
  owner: UserId;
  readers: UserId[];
  budget: number | null;
  roles: { name: string; capacity: InvestmentMonths }[];
  items: InvestmentItem[];
  scenarios: InvestmentScenario[];
  visible: string[];
  baseline: string;
  recommended: string | null;
  rationale: string;
}

export const emptyMonths = (): InvestmentMonths => [null, null, null];
export function newInvestmentPlan(owner: UserId, nextId: () => string): InvestmentPlan {
  const scenarios = ["A", "B", "C"].map(name => ({ name, id: nextId(), selected: [] }));
  return { owner, readers: [], budget: null, roles: [], items: [], scenarios,
    visible: scenarios.map(s => s.id), baseline: scenarios[0]!.id, recommended: null, rationale: "" };
}

export function toggleComparison(plan: InvestmentPlan, id: string): boolean {
  if (!plan.scenarios.some(s => s.id === id)) return false;
  if (plan.visible.includes(id)) {
    if (plan.visible.length <= 2) return false;
    plan.visible = plan.visible.filter(key => key !== id);
    if (plan.baseline === id) plan.baseline = plan.visible[0]!;
    if (plan.recommended === id) plan.recommended = null;
  } else {
    if (plan.visible.length >= 5) return false;
    plan.visible.push(id);
  }
  return true;
}

export function carryInvestment(item: InvestmentItem, plan: InvestmentPlan): InvestmentItem {
  return { ...item, cost: null, days: plan.roles.map(emptyMonths) };
}

// Derive lower bounds from frozen inputs too, without rewriting a submitted snapshot.
export function investmentBudget(plan: InvestmentPlan, included: readonly string[]) {
  const selected = new Set(included);
  const items = plan.items.filter(item => selected.has(item.id));
  const known = items.reduce((sum,item) => sum + (item.cost ?? 0),0);
  const missing = items.filter(item => item.cost === null).map(item => item.name);
  const excess = plan.budget === null ? null : Math.max(known - plan.budget,0);
  return { known, missing, excess, total: missing.length ? null : known };
}

export function compareInvestments(plan: InvestmentPlan) {
  const results = plan.visible.map(id => {
    const selection = new Set(plan.scenarios.find(s => s.id === id)!.selected);
    const included = plan.items.filter(item => item.fixed || selection.has(item.id));
    const deferred = plan.items.filter(item => !item.fixed && !selection.has(item.id));
    const cost = investmentBudget(plan,included.map(i=>i.id)).total;
    const remaining = cost === null || plan.budget === null ? null : plan.budget - cost;
    const months = plan.roles.flatMap((role, index) => role.capacity.map((capacity, month) => {
      // Count hundredths of a person-day. Unknown estimates cannot cancel a known shortage.
      let demand = 0;
      let missing = 0;
      for (const item of included) {
        const days = item.days[index]![month];
        if (days == null) missing++;
        else demand += Math.round(days * 100);
      }
      return { role: role.name, month, capacity, demand: demand / 100, missing,
        balance: capacity === null ? null : (Math.round(capacity * 100) - demand) / 100 };
    }));
    return { id, cost, remaining, months, included: included.map(i => i.id), deferred: deferred.map(i => i.id) };
  });
  const base = results.find(r => r.id === plan.baseline)!.cost;
  return results.map(r => ({ ...r, delta: r.cost === null || base === null ? null : r.cost - base }));
}

export type InvestmentResults = ReturnType<typeof compareInvestments>;
