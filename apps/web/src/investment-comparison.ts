import type { InvestmentReview } from "@prood/contracts";
import { investmentBudget, type InvestmentPlan, type InvestmentResults, type InvestmentScenario } from "@prood/domain";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";

type TableOptions = {
  plan: InvestmentPlan;
  results: InvestmentResults;
  i18n: I18nInstance;
  money: (amount:number|null)=>string;
  month: (index:number)=>string;
  editable:boolean;
  highlight?:string;
  rename:(scenario:InvestmentScenario,index:number)=>HTMLElement;
  pick:(scenario:InvestmentScenario,id:string,included:boolean,fixed:boolean)=>HTMLInputElement;
  commands:(scenario:InvestmentScenario,index:number)=>HTMLElement;
};

const note = (text:string)=>el("small",{text});
const strong = (text:string)=>el("strong",{text});
const badge = (text:string,cls="")=>el("span",{cls:"inv-tag "+cls,text});
const cell = (cls:string,...children:(Node|string|false|null|undefined)[])=>el("div",{cls:"inv-cell "+cls},...children);

// Each column shares its row tracks with the criteria column. Long names, missing
// estimates and multi-line warnings grow the same row in every scenario.
export function comparisonTable(options:TableOptions) {
  const {plan,results,i18n,money,month,editable,highlight} = options;
  const {t} = i18n;
  const base = plan.scenarios.find(s=>s.id===plan.baseline)!;
  const caption = t("inv.compare")+" · "+t("compare.criteria");
  const criteria = el("div",{cls:"inv-column inv-criteria"},
    cell("inv-col-heading",strong(t("compare.criteria"))),
    cell("",t("inv.total")),cell("",t("compare.balance")),
    ...plan.roles.flatMap(role=>role.capacity.map((_,i)=>
      cell("inv-role",strong(role.name+" · "+month(i)),note(t("inv.days"))))),
    ...plan.items.map(item=>cell("inv-item-label"+(item.id===highlight ? " inv-highlight" : ""),
      strong(item.name || t("inv.name")),
      note([item.fixed && t("inv.fixed"),item.cost===null ? t("compare.missing") : money(item.cost)].filter(Boolean).join(" · ")),
      item.benefit && note(item.benefit))),
    editable && cell("",t("compare.more")));
  const table = el("div",{cls:"inv-grid",attrs:{"data-count":results.length}},criteria);
  table.style.setProperty("--cols",String(results.length));
  table.style.setProperty("--rows",String(criteria.childElementCount));
  for (const [index,result] of results.entries()) {
    const scenario = plan.scenarios.find(s=>s.id===result.id)!;
    const baseline = base===scenario, recommended = scenario.id===plan.recommended;
    const budget = investmentBudget(plan,result.included);
    const limited = !!budget.excess || result.months.some(m=>(m.balance ?? 0)<0);
    const incomplete = result.remaining===null || !plan.roles.length || !plan.items.length ||
      result.months.some(m=>m.capacity===null || m.missing>0);
    const rename = editable ? options.rename(scenario,index) : undefined;
    const heading = cell("inv-col-heading",
      rename ?? strong(scenario.name),
      el("div",{cls:"inv-flags"},baseline && badge(t("inv.base")),recommended && badge(t("inv.rec"),"inv-blue"),
        limited && badge(t("inv.adjust"),"inv-red"),incomplete && badge(t("inv.unknown"),"inv-amber"),
        !limited && !incomplete && !recommended && !baseline && badge(t("inv.ready"),"inv-green")));
    const delta = result.delta===null ? "—" : (result.delta>0 ? "+" : "")+money(result.delta);
    const total = cell("inv-estimate",strong(!plan.items.length ? "—" :
      result.cost===null ? t("wf.minimum")+" "+money(budget.known) : money(result.cost)),
      !!budget.missing.length && note(t("wf.missing")+" "+budget.missing.length+" · "+budget.missing.join(", ")),
      !baseline && !!plan.items.length && el("small",{},i18n.getLocale()!=="ja" && t("inv.vs")+" ",
        el("span",{cls:"inv-base-name",text:base.name}),i18n.getLocale()==="ja" && t("inv.vs")," "+delta));
    const balance = cell(budget.excess ? "inv-negative" : "",!plan.items.length ? "—" :
      budget.excess ? t("inv.over")+" "+(budget.missing.length ? t("wf.minimum")+" " : "")+money(budget.excess) :
      plan.budget===null ? t("wf.unsetBudget") : result.remaining===null ? t("wf.estimatePending") : money(result.remaining));
    const months = result.months.map(m=>{
      const short = m.balance!==null && m.balance<0;
      const availability = short ? t("inv.short")+" "+Math.abs(m.balance!) :
        m.balance===null || m.missing ? "" : m.balance===0 ? t("inv.zero") : t("inv.free")+" "+m.balance;
      return cell(short ? "inv-negative" : "",availability && strong(availability),
        note(m.demand+(m.missing ? "+?" : "")+" / "+(m.capacity ?? "—")),
        !!(m.missing || m.capacity===null) && note(t("inv.unknown")));
    });
    const items = plan.items.map(item=>{
      const included = result.included.includes(item.id);
      const pick = options.pick(scenario,item.id,included,item.fixed);
      const selected = item.id===highlight;
      return el("label",{cls:"inv-cell inv-selection"+(included ? " is-included" : "")+(selected ? " inv-highlight" : ""),
        attrs:selected ? {"data-comparison-item":item.id,tabindex:-1} : {}},
        pick,el("span",{text:t(included ? "inv.include" : "inv.skip")}));
    });
    const labelItems = ()=>items.forEach((label,i)=>{
      label.title = scenario.name+" · "+plan.items[i]!.name;
      label.control?.setAttribute("aria-label",label.title);
      if (label.dataset.comparisonItem) label.setAttribute("aria-label",t("outlook.selected")+" · "+label.title);
    });
    labelItems();
    rename?.addEventListener("change",labelItems);
    table.append(el("article",{cls:"inv-column inv-scenario"+(baseline ? " inv-baseline" : "")+(recommended ? " inv-rec" : ""),
      attrs:{"data-card":scenario.id,"aria-label":scenario.name}},heading,total,balance,...months,...items,
      editable && cell("inv-commands",options.commands(scenario,index))));
  }
  return el("div",{cls:"inv-cards",attrs:{role:"region",tabindex:0,"aria-label":caption}},table);
}

export type ComparisonState = {
  revision:number; pinned:boolean; dirty:boolean; review?:InvestmentReview;
  open:(revision:number)=>void; outlook?:()=>void; workflow:()=>void;
};

export function showReview(root:HTMLElement,state:ComparisonState,i18n:I18nInstance) {
  const {review,revision,pinned,dirty} = state;
  const {t} = i18n;
  const info = root.querySelector<HTMLElement>(".inv-version-info");
  const record = root.querySelector<HTMLElement>(".inv-record");
  if (!info || !record) return;
  const link = (key:string,text:string,click:()=>void)=>el("button",{text,cls:"prood-btn-secondary prood-btn-compact",
    attrs:{"data-inv":key},on:{click}});
  const same = review && review.revision===revision && !dirty;
  const decision = same ? review.decision : undefined;
  const approved = review?.stage==="approved";
  const name = t(approved ? "compare.approved" : "compare.proposal");
  const version = revision ? " · v"+revision : "";
  info.replaceChildren(badge(t(dirty ? "compare.draft" : pinned ? "compare.pinned" : revision ? "inv.latest" : "inv.new")+version));
  record.replaceChildren();
  for (const column of root.querySelectorAll<HTMLElement>("[data-card]")) {
    const adopted = decision?.adopted===column.dataset.card;
    column.classList.toggle("inv-adopted",adopted);
    column.querySelector(".inv-adopted-tag")?.remove();
    if (adopted) column.querySelector(".inv-flags")?.append(badge(t("compare.adopted"),"inv-green inv-adopted-tag"));
  }
  if (!review) return;
  if (!same) {
    info.append(note(t("compare.locked")),link("fixed-version",
      name+" v"+review.revision+" · "+t(`wf.${review.stage}`),()=>state.open(review.revision)));
    return;
  }
  info.append(badge(t(`wf.${review.stage}`),approved ? "inv-green" : "inv-blue"));
  if (!pinned) info.append(link("fixed-version",name+" v"+revision,()=>state.open(revision)));
  if (approved && state.outlook) info.append(link("delivery-outlook",t("compare.outlook")+" →",state.outlook));
  if (!decision) return;
  const author = [decision.by ?? t("inv.inactive"),new Date(decision.at).toLocaleString(i18n.getLocale())].join(" · ");
  record.append(el("section",{cls:"inv-decision"},
    el("div",{cls:"inv-row"},strong(t(approved ? "compare.decision" : "compare.review")+" · v"+revision),note(author)),
    (decision.reason || !decision.pendingWith) && el("p",{text:decision.reason || t("compare.noReason")}),
    decision.pendingWith && note(t("compare.awaiting")+" · "+decision.pendingWith)),
    el("div",{cls:"inv-row"},decision.changedItems!==undefined && strong(t("compare.differences")+" "+decision.changedItems),
      link("review-record",t("compare.reviewAction")+" →",state.workflow)));
}
