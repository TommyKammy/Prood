import type { InvestmentPlan } from "@prood/domain";

// A reload checkpoint is private to this tab. Never write approval actions or a
// serialized server response. Re-authorize the base revision before restoring it.
export interface Checkpoint {
  plan:InvestmentPlan;
  revision:number;
  expires:number;
}

const id = (value:unknown)=>typeof value==="string" && /^[a-zA-Z0-9_-]{1,64}$/.test(value);
const text = (value:unknown)=>typeof value==="string";
const amount = (value:unknown)=>value===null || (typeof value==="number" && Number.isFinite(value) && value>=0);
const months = (value:unknown)=>Array.isArray(value) && value.length===3 && value.every(amount);

// Unlike a submitted plan, a draft can contain blank names and unfinished inputs.
const unique = (keys:string[])=>new Set(keys).size===keys.length;
function readable(plan:InvestmentPlan) {
  const optional = new Set(plan.items.filter(item=>!item.fixed).map(item=>item.id));
  return id(plan.owner) && plan.readers.every(id) && text(plan.rationale) && amount(plan.budget) &&
    plan.roles.length<=20 && plan.roles.every(role=>text(role.name) && months(role.capacity)) &&
    plan.items.length<=100 && unique(plan.items.map(i=>i.id)) && plan.items.every(item=>id(item.id) && text(item.name) && text(item.benefit) &&
      text(item.proposer) && amount(item.cost) && typeof item.fixed==="boolean" &&
      (item.sharedKey===undefined || text(item.sharedKey)) && (item.projectId===null || id(item.projectId)) &&
      item.days.length===plan.roles.length && item.days.every(months)) &&
    plan.scenarios.length<=40 && unique(plan.scenarios.map(s=>s.id)) &&
    plan.scenarios.every(s=>id(s.id) && text(s.name) && unique(s.selected) &&
      s.selected.every(key=>optional.has(key))) &&
    plan.visible.length>=2 && plan.visible.length<=5 && unique(plan.visible) &&
    plan.visible.every(key=>plan.scenarios.some(s=>s.id===key)) &&
    plan.visible.includes(plan.baseline) && (plan.recommended===null || plan.visible.includes(plan.recommended));
}

export function investmentDraft(user:string,workspace:string,portfolio:string,quarter:string) {
  const key = ["prood","investment","v1",user,workspace,portfolio,quarter].join(":");
  const clear = ()=>{
    try { sessionStorage.removeItem(key); } catch { /* Storage is optional. */ }
  };
  return {
    clear,
    save(plan:InvestmentPlan,revision:number) {
      try {
        const draft:Checkpoint = {plan,revision,expires:Date.now()+86400000};
        sessionStorage.setItem(key,JSON.stringify(draft));
      } catch { clear(); }
    },
    read():Checkpoint|undefined {
      try {
        const raw = sessionStorage.getItem(key);
        if (!raw) return;
        const value:Checkpoint = JSON.parse(raw);
        if (Number.isSafeInteger(value.revision) && value.revision>=0 &&
            Number.isFinite(value.expires) && value.expires>Date.now() && readable(value.plan)) return value;
      } catch { /* Corrupt or unavailable storage must not block the shared plan. */ }
      clear();
      return;
    },
  };
}
