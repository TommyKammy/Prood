import type {
  ScheduleDates, DeliveryPlan, InvestmentAction, InvestmentFlow, InvestmentSnapshot, InvestmentWorkflowResponse,
  WorkspaceMemberDto,
} from "@prood/contracts";
import { outcomeProgress, investmentBudget, type UserId, type ProjectId } from "@prood/domain";
import { apiRequest } from "./api.js";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";

type Child = Node | string | false | null;
const row = (...children: Child[]) => el("div",{cls:"inv-row"},...children);
const section = (...children: Child[]) => el("section",{cls:"inv-section"},...children);
const strong = (text: string) => el("strong",{text});
const note = (text: string) => el("small",{text});
const badge = (text: string,tone = "inv-blue") => el("span",{text,cls:"inv-tag " + tone});
const field = (label: string,input: HTMLElement) => el("label",{cls:"inv-field"},label,input);
const btn = (key: string,text: string,click: () => void,primary = false) =>
  el("button",{cls:"prood-btn-secondary prood-btn-compact" + (primary ? " wf-primary" : ""),
    text,attrs:{"data-flow":key},on:{click}});
const input = (key: string,value: string | number | null,type = "text",max = 120) =>
  el("input",{type,cls:"prood-input",val:String(value ?? ""),attrs:{"data-flow":key,maxlength:max}});
const num = (key: string,value: number | null,step = "1",min = "0") => {
  const node = input(key,value,"number");
  node.step = step;
  node.min = min;
  return node;
};
const number = (node: HTMLInputElement) => node.value === "" ? null : node.valueAsNumber;
const select = (key: string,options: string[][],value: string | null = null) =>
  el("select",{cls:"prood-select",attrs:{"data-flow":key}},
    ...options.map(([val,text]) => el("option",{val,text,selected:val === value})));
function currency(node:HTMLInputElement) {
  const converted = note("");
  const show = () => {
    converted.textContent = !node.value || !node.validity.valid ? "—" :
      (node.valueAsNumber/10000).toLocaleString(undefined,{maximumFractionDigits:4}) +
      (document.documentElement.lang === "ja" ? "万円" : " × ¥10,000");
  };
  node.addEventListener("input",show);
  show();
  return el("span",{cls:"wf-money"},node,converted);
}
const day = (value: string) => Date.parse(value) / 86400000;
const tabs = ["proposal","roadmap","actuals","goals"] as const;

export function workflowPanel(url: string, snapshot: InvestmentSnapshot, user: UserId,
  members: WorkspaceMemberDto[], i18n: I18nInstance, money: (n:number|null)=>string,
  month: (index:number)=>string, uid: ()=>string, open: (version:number)=>void,
  busy: (saving:boolean)=>void, status: HTMLElement, focusItem?: string,
  onDelivery?: (project:ProjectId,create:boolean)=>void) {
  const { t } = i18n;
  const root = el("div",{cls:"inv-stack wf-panel"},note(t("auth.loading")));
  let tab: typeof tabs[number] = focusItem ? "roadmap" : "proposal";
  let data: InvestmentWorkflowResponse;
  let pending = false;
  let seq = 0;
  let edited: HTMLElement | null = null;
  const discard = () => !edited || window.confirm(t("inv.discard"));
  const name = (id: UserId) => members.find(m=>m.userId === id)?.displayName ?? t("inv.inactive");
  root.oninput = e => {
    if (e.target instanceof HTMLElement) edited = e.target.closest("section");
    if (edited) {
      for (const area of root.querySelectorAll("section")) {
        if (area !== edited) area.querySelectorAll<HTMLInputElement>("input,select,button,textarea").forEach(n=>n.disabled = true);
      }
      if (!edited.querySelector("[data-flow=cancel]")) {
        const actions = edited.querySelector("button")?.parentElement ?? edited;
        actions.append(btn("cancel",t("action.cancel"),()=>{
          status.textContent = "";
          render();
        }));
      }
      const convert = edited.querySelector<HTMLButtonElement>("[data-flow=convert]");
      if (convert) convert.disabled = true;
    }
    status.textContent = t("inv.dirty");
  };
  async function refresh() {
    if (pending) return;
    const request = ++seq;
    const res = await apiRequest<InvestmentWorkflowResponse>(url);
    if (!root.isConnected || request !== seq || pending) return;
    if (!res.ok) {
      if (!data || [401,403,404].includes(res.status)) {
        edited = null;
        const message = [401,403,404].includes(res.status) ? "inv.disabled" : "inv.loadFailed";
        root.replaceChildren(note(t(message)),btn("retry",t("inv.reload"),()=>void refresh()));
      }
      return;
    }
    if (edited && data?.editable === res.data.editable) {
      if (data.flow?.version !== res.data.flow?.version) status.textContent = t("planning.conflict");
      return;
    }
    data = res.data;
    render();
  }
  async function save(action: InvestmentAction,fields = {}) {
    if (pending) return;
    const invalid = root.querySelector<HTMLInputElement>("input:invalid");
    if (invalid) return invalid.reportValidity();
    pending = true;
    seq++;
    busy(true);
    status.textContent = t("auth.loading");
    const res = await apiRequest<InvestmentWorkflowResponse>(url,"PUT",{
      action,version:data.flow?.version ?? data.handoffVersion ?? 0,revision: action === "submit" ? snapshot.revision : data.flow?.revision,...fields,
    });
    pending = false;
    busy(false);
    if (!root.isConnected) return;
    if (res.ok) {
      data = res.data;
      status.textContent = t("wf.saved");
      render();
      window.dispatchEvent(new Event("prood:investment-change"));
      if (action === "convert" || action === "submit") window.dispatchEvent(new Event("prood:portfolios-refresh"));
    } else {
      status.textContent = t(res.status === 409 ? "planning.conflict" : res.status === 400 ? "wf.invalid" :
        [401,403,404].includes(res.status) ? "wf.denied" : "planning.failed");
      if (res.status === 409) status.append(btn("reload",t("inv.reload"),()=>{ if (discard()) { edited = null; void refresh(); } }));
      if ([401,403,404].includes(res.status)) void refresh();
    }
  }

  function render() {
    edited = null;
    const flow = data.flow;
    const fresh = !flow || flow.stage === "returned" || flow.stage === "withdrawn" || flow.stage === "deferred";
    const proposal = fresh ? snapshot : data.proposal!;
    const { plan } = proposal;
    if (!flow?.adopted) tab = "proposal";
    // A closed review belongs to the submitted version, not its successor.
    const stage = flow?.revision===proposal.revision ? flow.stage : "draft";
    const title = row(strong(t("wf.proposal") + " · v" + proposal.revision),
      badge(t(`wf.${stage}`),stage==="approved" ? "inv-green" : stage==="returned" ? "inv-amber" : "inv-blue"),
      flow?.adopted ? strong(plan.scenarios.find(s=>s.id === flow.adopted)!.name) : null,
      btn("open",t("inv.compare") + " ↗",()=>open(proposal.revision)));
    root.replaceChildren(title);
    if (data.handoffVersion) root.append(note(t("wf.handoff")));
    if (flow?.adopted) {
      root.append(row(...tabs.map(key=>{
        const node = btn(key,t(`wf.${key}`),()=>{
          if (!discard()) return;
          status.textContent = "";
          tab = key;
          render();
        });
        node.setAttribute("aria-pressed",String(key === tab));
        return node;
      })));
      if (tab !== "proposal") { delivery(flow,proposal); return; }
    }
    const prior = data.proposal && data.proposal.revision < proposal.revision ? data.proposal : data.previous;
    const scenarioName = (version: InvestmentSnapshot,id: string|null) =>
      version.plan.scenarios.find(s=>s.id === id)?.name ?? "—";
    const approving = flow?.stage === "decision" && user === flow.approver;
    const scenario = select("scenario",plan.visible.map(id=>[id,scenarioName(proposal,id)]),flow?.adopted ?? plan.recommended);
    const reason = el("textarea",{cls:"prood-input",attrs:{"data-flow":"reason",maxlength:2000,rows:3}});
    const drafts = new Map<string,string>();
    let selected = scenario.value;
    const cards = el("div",{cls:"wf-options"});
    const detail = el("div",{cls:"wf-summary",attrs:{"aria-live":"polite"}});
    const summaries = proposal.results.map(result=>{
      const {known,missing,excess} = investmentBudget(plan,result.included);
      const minimum = missing.length ? t("wf.minimum") + " " : "";
      const amount = minimum + money(known);
      const balance = excess ? t("inv.over") + " " + minimum + money(excess) :
        plan.budget === null ? t("wf.unsetBudget") : result.remaining === null ? t("wf.estimatePending") : t("inv.balance") + " " + money(result.remaining);
      const shortages = result.months.filter(m=>m.balance !== null && m.balance < 0)
        .map(m=>month(m.month) + " " + m.role + " · " + t("inv.short") + " " + Math.abs(m.balance!) + " " + t(m.balance === -1 ? "wf.personDay" : "wf.personDays"));
      const incomplete = result.months.some(m=>m.missing || m.capacity === null) || !plan.roles.length;
      const capacity = [...shortages,...(incomplete ? [t("inv.unknown")] : [])].join(" / ") || t("wf.within");
      const missingNames = missing.length ? t("wf.missing") + " " + missing.length + " · " + missing.join(", ") : "";
      const label = scenarioName(proposal,result.id);
      const delta = result.delta === null ? "—" : (result.delta > 0 ? "+" : "") + money(result.delta);
      const card = el("button",{cls:"wf-option",attrs:{"data-option":result.id}},
        row(strong(label),result.id === plan.baseline && badge(t("inv.base"),""),
          result.id === plan.recommended && badge(t("inv.rec")),flow?.adopted === result.id && badge(t("wf.approved"),"inv-green")),
        el("b",{cls:"wf-amount",text:amount}),
        note(result.id === plan.baseline ? t("inv.total") : t("inv.base") + " " + scenarioName(proposal,plan.baseline) + " · " + delta),
        badge(balance,excess ? "inv-red" : result.remaining === null ? "inv-amber" : "inv-green"),
        el("span",{cls:shortages.length ? "wf-warning" : "",text:capacity}),missingNames && note(missingNames));
      card.onclick = () => {
        scenario.value = result.id;
        choose();
        if (approving) scenario.dispatchEvent(new Event("input",{bubbles:true}));
      };
      cards.append(card);
      return {result,card,label,amount,balance,capacity,missingNames,
        warn:!!excess || shortages.length > 0 || incomplete || result.remaining === null};
    });
    const choice = () => summaries.find(o=>o.result.id === selected)!;
    function choose() {
      drafts.set(selected,reason.value);
      selected = scenario.value;
      reason.value = drafts.get(selected) ?? "";
      for (const opt of summaries) opt.card.setAttribute("aria-pressed",String(opt.result.id === selected));
      const {result,label,warn} = choice();
      const outcome = (ids:string[])=>plan.items.filter(i=>ids.includes(i.id)).map(i=>i.name + (i.benefit ? " · " + i.benefit : "")).join(" / ") || "—";
      detail.replaceChildren(row(strong(t("wf.selected") + " · " + label),
        selected !== plan.recommended && !!plan.recommended && badge(t("inv.rec") + " " + scenarioName(proposal,plan.recommended))),
        row(strong(t("inv.include")),outcome(result.included)),
        row(strong(t("inv.skip")),outcome(result.deferred)),
        row(strong(t("inv.reason")),plan.rationale || "—"));
      if (prior && prior.revision < proposal.revision) {
        const was = prior.results.find(r=>r.id === result.id);
        const added = plan.items.filter(i=>result.included.includes(i.id) && !was?.included.includes(i.id));
        const removed = prior.plan.items.filter(i=>was?.included.includes(i.id) && !result.included.includes(i.id));
        const changes = (title:string,names:string[]) => names.length ? title + " " + names.join(", ") : "";
        detail.append(el("div",{cls:"wf-diff"},strong(t("wf.changes") + " · v" + prior.revision + " → v" + proposal.revision),
          note(t("inv.rec") + " " + scenarioName(prior,prior.plan.recommended) + " → " + scenarioName(proposal,plan.recommended)),
          note([t("inv.total") + " " + money(was?.cost ?? null) + " → " + choice().amount,
            changes(t("wf.added"),added.map(i=>i.name)),changes(t("wf.removed"),removed.map(i=>i.name))].filter(Boolean).join(" · "))));
      }
      if (approving && selected !== plan.recommended) detail.append(note(t("wf.different")));
      if (approving && warn) detail.append(el("strong",{cls:"wf-warning",text:t("wf.exception")}));
    }
    scenario.onchange = choose;
    choose();
    const reviewPanel = el("div",{cls:"wf-review"},detail);
    root.append(row(strong(t("wf.limit") + " · " + money(plan.budget))),cards,reviewPanel);
    if (flow) {
      const actors = row(note("v" + flow.revision),stage==="draft" && badge(t(`wf.${flow.stage}`)),
        note(t("wf.applicant") + " · " + name(flow.applicant)), "→",
        note(t("wf.reviewer") + " · " + name(flow.reviewer)), "→",
        note(t("wf.approver") + " · " + name(flow.approver)));
      root.insertBefore(actors,reviewPanel);
      const latest = flow.history.slice().reverse().find(event=>event.revision===flow.revision &&
        (flow.stage!=="approved" || event.action==="approve"));
      if (latest?.reason) root.insertBefore(note(name(latest.by) + " · " + latest.reason),reviewPanel);
      const reviewing = flow.stage === "review" && user === flow.reviewer;
      const deciding = flow.stage === "decision" && user === flow.approver;
      if (reviewing || deciding) {
        function decide(action: "review"|"return"|"approve"|"defer") {
          if (action !== "review" && !reason.value.trim()) {
            status.textContent = t("wf.reasonRequired");
            reason.focus();
            return;
          }
          if (action === "approve") {
            const c = choice();
            const summary = [t("wf.final"),proposal.quarter + " · v" + proposal.revision + " · " + c.label,
              c.amount,c.balance,c.capacity,c.missingNames,
              selected !== plan.recommended && t("wf.different")].filter(Boolean).join("\n");
            if (!window.confirm(summary)) return;
          }
          if (action === "defer" && !window.confirm(t("wf.deferAsk"))) return;
          void save(action,{reason:reason.value,...(action === "approve" && {scenario:selected})});
        }
        reviewPanel.append(section(deciding && field(t("wf.adopt"),scenario),field(t("wf.reason"),reason),
          row(btn("return",t("wf.return"),()=>decide("return")),
            deciding && btn("defer",t("wf.defer"),()=>decide("defer")),
            reviewing ? btn("review",t("wf.reviewAction"),()=>decide("review"),true) :
              btn("approve",t("wf.approve"),()=>decide("approve"),true))));
      }
    }
    const admin = members.some(m=>m.userId === user && m.role === "admin");
    const assign = flow && ["review","decision"].includes(flow.stage) && (flow.applicant === user || admin);
    if (flow?.stage === "deferred" && data.editable && flow.revision === snapshot.revision)
      root.append(note(t("wf.newVersion")));
    else if (fresh && data.editable && snapshot.revision !== data.latest) root.append(note(t("wf.latest")));
    else if (fresh && data.editable && (!snapshot.plan.recommended || !snapshot.plan.rationale.trim()))
      root.append(note(t("wf.need")));
    else if (fresh && data.editable || assign) {
      const applicant = fresh ? user : flow!.applicant;
      const eligible = members.filter(m=>m.userId !== applicant &&
        (m.role === "admin" || plan.owner === m.userId || plan.readers.includes(m.userId)));
      const options = [["","—"],...eligible.map(m=>[m.userId,m.displayName])];
      const reviewer = select("reviewer",options,flow?.reviewer);
      const approver = select("approver",options,flow?.approver);
      const action = fresh ? "submit" : "reassign";
      const send = btn(action,t(`wf.${action}`),()=>void save(action,{reviewer:reviewer.value,approver:approver.value}),true);
      const validate = () => {
        send.disabled = !reviewer.value || !approver.value || reviewer.value === approver.value ||
          (!!assign && reviewer.value === flow!.reviewer && approver.value === flow!.approver);
        for (const option of approver.options) option.disabled = !!option.value && option.value === reviewer.value;
      };
      reviewer.onchange = () => {
        if (reviewer.value === approver.value) approver.value = "";
        validate();
      };
      approver.onchange = validate;
      validate();
      root.append(section(strong(t(`wf.${action}`) + " · v" + proposal.revision),note(t("wf.people")),
        eligible.length < 2 && note(t("wf.addReaders")),
        row(field(t("wf.reviewer"),reviewer),field(t("wf.approver"),approver)),
        row(send,!!assign && btn("withdraw",t("wf.withdraw"),()=>void save("withdraw")))));
    }
    if (flow) root.append(el("details",{},el("summary",{text:t("wf.history")}),
      ...flow.history.slice().reverse().map(event=>row(badge(t(event.action === "review" ? "wf.reviewAction" : `wf.${event.action}`)),
        btn("version","v" + event.revision,()=>open(event.revision)),
        note(new Date(event.at).toLocaleString() + " · " + name(event.by)),
        event.reason))));
  }

  function delivery(flow: InvestmentFlow,proposal: InvestmentSnapshot) {
    const { plan } = proposal;
    const result = proposal.results.find(r=>r.id === flow.adopted)!;
    const items = plan.items.filter(i=>result.included.includes(i.id));
    const entries = items.map(item=>{
      const schedule: DeliveryPlan = flow.schedules.find(s=>s.item === item.id) ?? {
        item:item.id,start:null,end:null,milestone:"",milestoneOn:null,reached:false,dependsOn:null,
        forecast:null,goal:"",unit:"",target:null,actual:null,
      };
      const id = item.projectId ?? flow.links.find(l=>l.item === item.id)?.project;
      return {item,schedule,project:data.projects.find(p=>p.project === id)};
    });
    const editable = data.editable;
    const savePlan = (schedule: DeliveryPlan) => void save("schedule",{schedule});
    if (!entries.length) root.append(note(t("wf.noItems")));
    if (tab === "roadmap") {
      const dates = entries.flatMap(({schedule:s,project:p})=>[s.start,s.end,p?.start,p?.end,s.milestoneOn])
        .filter((d): d is string=>!!d).sort();
      if (dates.length) {
        const first = day(dates[0]!);
        const span = day(dates.at(-1)!) - first + 1;
        const chart = section(row(strong(dates[0]! + "  —  " + dates.at(-1)!),badge(t("wf.plan")),badge(t("wf.tasks"),"inv-green")));
        for (const {item,schedule:s,project:p} of entries) {
          const track = el("div",{cls:"wf-track"});
          for (const range of [s,p]) {
            if (!range?.start || !range.end) continue;
            const bar = el("div",{cls:range === s ? "wf-plan" : "wf-live",
              attrs:{title:range.start + " – " + range.end}});
            bar.style.left = (day(range.start)-first)*100/span + "%";
            bar.style.width = (day(range.end)-day(range.start)+1)*100/span + "%";
            track.append(bar);
          }
          if (s.milestoneOn) {
            const marker = el("span",{text:"◆",attrs:{title:s.milestone + " · " + s.milestoneOn}});
            marker.style.left = (day(s.milestoneOn)-first+.5)*100/span + "%";
            track.append(marker);
          }
          chart.append(el("div",{cls:"wf-lane"},strong(item.name),track));
        }
        root.append(chart);
      }
      for (const {item,schedule:s,project:p} of entries) {
        const dependencies = entries.find(e=>e.item.id === s.dependsOn);
        const overlap = entries.filter(e=>e.item !== item && s.start && s.end && e.schedule.start && e.schedule.end &&
          e.schedule.start <= s.end && s.start <= e.schedule.end);
        const area = section(row(strong(item.name),p ? badge(p.name === item.name ? t("wf.linked") : p.name,"inv-green") : note(t("wf.unlinked"))),
          row(note(t("wf.plan") + " · " + (s.start ?? "—") + " – " + (s.end ?? "—")),
            !!p && note(t("wf.tasks") + " · " + (p.start ?? "—") + " – " + (p.end ?? "—")),
            !!p?.partial && badge(t("wf.partial"),"inv-amber")),
          s.milestone && note("◆ " + s.milestone + " · " + s.milestoneOn + (s.reached ? " ✓" : "")),
          ...(p?.milestones ?? []).map(m=>note("◇ " + m.name + " · " + m.date)),
          !!dependencies && row(note(t("wf.after") + " · " + dependencies.item.name),
            !!s.start && !!dependencies.schedule.end && s.start <= dependencies.schedule.end && badge(t("wf.blocked"),"inv-red")),
          !!overlap.length && note(t("wf.overlap") + " · " + overlap.map(e=>e.item.name).join(", ")));
        area.dataset.roadmapItem = item.id;
        if (item.id === focusItem) {
          area.tabIndex = -1;
          area.classList.add("wf-target");
          requestAnimationFrame(()=>{
            if (!area.isConnected) return;
            area.focus({preventScroll:true});
            area.scrollIntoView({block:"nearest"});
            focusItem = undefined;
          });
        }
        if (p && onDelivery && !p.archived) area.append(row(
          btn("open-project",t("wf.openProject"),()=>onDelivery(p.project,false)),
          p.canCreate && !data.archived && btn("create-task",t("wf.firstTask"),()=>onDelivery(p.project,true))));
        const requests = flow.changes?.filter(c=>c.item===item.id) ?? [];
        const awaiting = requests.find(c=>!c.decision);
        const describe = (d:ScheduleDates) => [(d.start ?? "—")+" – "+(d.end ?? "—"),
          d.milestone && d.milestone+" "+d.milestoneOn,
          d.dependsOn && t("wf.after")+" "+items.find(i=>i.id===d.dependsOn)?.name].filter(Boolean).join(" · ");
        if (requests.length) area.append(note(t("wf.original")+" · "+describe(requests[0]!.before)));
        for (const change of requests.slice().reverse()) {
          const decision = change.decision;
          area.append(row(badge(decision ? t(`wf.${decision.action}`) :
            t("wf.pendingPlan"),decision ? "" : "inv-amber"),note(name(change.by)+" · "+new Date(change.at).toLocaleString()),
            change.reason),note(describe(change.before)+" → "+describe(change.after)));
          if (change.reachedBefore && !change.reachedAfter) area.append(note(t("wf.resetOnApproval")));
          if (decision) area.append(note(name(decision.by)+" · "+new Date(decision.at).toLocaleString()+" · "+decision.reason));
        }
        const reason = input("changeReason","","text",2000);
        if (awaiting && !data.archived && (user===flow.approver || user===awaiting.by ||
            members.some(m=>m.userId===user && m.role==="admin"))) {
          const decide = (action:"acceptChange"|"rejectChange"|"cancelChange")=>{
            if (!reason.value.trim()) { status.textContent=t("wf.reasonRequired"); reason.focus(); return; }
            void save(action,{item:item.id,reason:reason.value});
          };
          area.append(field(t("wf.changeReason"),reason),row(
            user===flow.approver && btn("acceptChange",t("wf.acceptChange"),()=>decide("acceptChange"),true),
            user===flow.approver && btn("rejectChange",t("wf.rejectChange"),()=>decide("rejectChange")),
            (user===awaiting.by || members.some(m=>m.userId===user && m.role==="admin")) &&
              btn("cancelChange",t("wf.cancelChange"),()=>decide("cancelChange"))));
        }
        if (editable && !awaiting) {
          const start = input("start",s.start,"date"), end = input("end",s.end,"date");
          const milestone = input("milestone",s.milestone), on = input("milestoneOn",s.milestoneOn,"date");
          const reached = el("input",{type:"checkbox",checked:s.reached,attrs:{"data-flow":"reached"}});
          const after = select("after",[["","—"],...items.filter(i=>i!==item).map(i=>[i.id,i.name])],s.dependsOn);
          const established = !!(s.start || s.end || s.milestoneOn || s.dependsOn);
          const revised = () => ({...s,start:start.value||null,end:end.value||null,
            milestone:milestone.value.trim(),milestoneOn:on.value||null,reached:reached.checked,dependsOn:after.value||null});
          const changed = () => established && (start.value!==(s.start??"") || end.value!==(s.end??"") ||
            milestone.value.trim()!==s.milestone || on.value!==(s.milestoneOn??"") || after.value!==(s.dependsOn??""));
          const submit = btn("schedule",t("wf.schedule"),()=>{
            if (!changed()) return savePlan(revised());
            if (!reason.value.trim()) { status.textContent=t("wf.reasonRequired"); reason.focus(); return; }
            void save("requestChange",{schedule:revised(),reason:reason.value});
          },true);
          const why = field(t("wf.changeReason"),reason);
          why.hidden = true;
          const inputs = [start,end,milestone,on,after];
          for (const control of inputs) {
            control.disabled = established && user===flow.approver;
            control.oninput = ()=>{
              why.hidden = !changed();
              submit.textContent = t(changed() ? "wf.requestChange" : "wf.schedule");
              const same = milestone.value.trim()===s.milestone && !!on.value;
              reached.disabled = changed() && !(s.reached && same);
              reached.checked = s.reached && same;
            };
          }
          area.append(row(field(t("wf.start"),start),field(t("wf.end"),end),field(t("wf.after"),after)),
            row(field(t("wf.mark"),milestone),field(t("wf.date"),on),el("label",{cls:"inv-check"},reached,t("wf.reached"))),
            established ? note(t("wf.changeHint")) : "",s.reached ? note(t("wf.milestoneHint")) : "",why,row(submit,
              !p && !flow.changes?.some(c=>!c.decision) && btn("convert",t("wf.convert"),()=>{
                const participants = [...new Set([flow.applicant,flow.reviewer,flow.approver,plan.owner,...plan.readers])];
                const check = participants.filter(id=>id !== user && !members.some(m=>m.userId === id && m.role === "admin"));
                const impact = [item.name,t("wf.confirm"),t("wf.accessImpact"),
                  check.length && t("wf.checkAccess") + " · " + check.map(name).join(", ")].filter(Boolean);
                if (window.confirm(impact.join("\n"))) void save("convert",{item:item.id,confirm:true});
              })));
        }
        root.append(area);
      }
    } else if (tab === "goals") {
      const late = num("lateDays",flow.rules.lateDays,"1","1");
      const milestone = num("milestoneDays",flow.rules.milestoneDays,"1","1");
      late.max = milestone.max = "365";
      late.disabled = milestone.disabled = !editable;
      root.append(section(strong(t("wf.goals")),note(t("wf.ruleHint")),
        row(field(t("wf.lateDays"),late),field(t("wf.milestoneDays"),milestone)),
        ...data.notices.map(n=>row(badge(t(`wf.${n.type}`),"inv-amber"),
          n.item ?? data.projects.find(p=>p.project === n.project)?.name ?? "")),
        editable && row(btn("rules",t("wf.rules"),()=>void save("rules",{
          lateDays:number(late),milestoneDays:number(milestone),
        }),true))));
      for (const {item,schedule:s,project:p} of entries) {
        const goal = input("goal",s.goal,"text",200), unit = input("unit",s.unit,"text",32);
        const target = num("target",s.target,"any",""), actual = num("actual",s.actual,"any","");
        const history = flow.measurements?.filter(m=>m.item===item.id) ?? [];
        const last = history.at(-1);
        const config = flow.goals?.find(g=>g.item===item.id) ?? last;
        const baseline = num("baseline",config?.baseline ?? null,"any","");
        const direction = select("direction",[["increase",t("wf.increase")],["decrease",t("wf.decrease")]],config?.direction);
        const owner = select("owner",[["","—"],...members.map(m=>[m.userId,m.displayName])],config?.owner);
        if (config?.owner && !owner.value) owner.append(el("option",{val:config.owner,text:name(config.owner),selected:true}));
        const date = input("measured",last?.date ?? (editable ? data.today ?? null : null),"date");
        date.max = data.today ?? "";
        date.min = last?.date ?? "";
        const correction = input("measurementReason","","text",2000);
        const why = field(t("wf.measurementReason"),correction);
        const correcting = ()=>!!last && last.actual!==null && date.value===last.date;
        const record = btn("measure",t("wf.measure"),()=>{
          if (number(actual)===null || !date.value) { status.textContent=t("wf.needActual"); actual.focus(); return; }
          if (correcting() && !correction.value.trim()) { status.textContent=t("wf.reasonRequired"); correction.focus(); return; }
          void save(correcting() ? "correctMeasurement" : "measure",{...values(),date:date.value,
            reason:correcting() ? correction.value : ""});
        },true);
        const values = ()=>({schedule:{...s,goal:goal.value,unit:unit.value,target:number(target),actual:number(actual)},
          baseline:number(baseline),direction:direction.value,owner:owner.value||null});
        const settings = btn("goalSave",t("wf.goalSave"),()=>void save("goalSave",values()));
        const percent = note("");
        const meter = el("progress",{attrs:{max:100,"aria-label":t("wf.outcome")}});
        const progress = () => {
          const base = number(baseline), end = number(target);
          settings.disabled = s.actual!==number(actual);
          const configChanged = goal.value!==s.goal || unit.value!==s.unit || end!==s.target ||
            base!==(config?.baseline ?? null) || direction.value!==(config?.direction ?? "increase") ||
            owner.value!==(config?.owner ?? "");
          why.hidden = !correcting() || !editable || number(actual)===last?.actual;
          record.disabled = correcting() && (configChanged || number(actual)===last?.actual);
          record.textContent = t(correcting() ? "wf.correctMeasurement" : "wf.measure");
          const result = outcomeProgress({baseline:base,target:end,actual:number(actual),
            direction:direction.value==="increase" ? "increase" : "decrease"});
          meter.hidden = result===null;
          meter.value = Math.max(0,Math.min(100,result ?? 0));
          percent.textContent = result===null ? t(base!==null && end!==null &&
            (direction.value==="increase" ? base>=end : base<=end) ? "wf.badDirection" : "wf.needBaseline") :
            t("wf.outcome")+" · "+result+"%";
        };
        for (const n of [goal,unit,target,actual,baseline,direction,owner,date]) {
          n.disabled = !editable;
          n.oninput = progress;
        }
        progress();
        root.append(section(strong(item.name),note(t("inv.benefit") + " · " + (item.benefit || "—")),
          !!p && row(note(t("wf.reported") + " · " + (p.reported ?? "—")),
            p.tasks ? badge(t("wf.autoTasks")+" · "+(p.completed ?? 0)+"/"+p.tasks,"inv-green") : note(t(p.partial ? "wf.tasks" : "wf.noTasks")),
            p.partial && badge(t("wf.partial"),"inv-amber")),
          field(t("wf.goal"),goal),row(field(t("wf.direction"),direction),field(t("wf.unit"),unit),
            field(t("wf.owner"),owner),field(t("wf.measured"),date)),
          row(field(t("wf.baseline"),baseline),field(t("wf.target"),target),field(t("wf.value"),actual)),
          row(meter,percent,last ? note(t("wf.lastMeasurement")+" · "+last.date) : null,
            config ? note(t("wf.lastSettings")+" · "+new Date(config.at).toLocaleDateString(i18n.getLocale(),{year:"numeric",month:"2-digit",day:"2-digit"})) : null),
          editable && why,editable && note(t("wf.measureHint")),
          editable && row(settings,record),
          !!history.length && el("details",{},el("summary",{text:t("wf.trend")+" ("+history.length+")"}),
            ...history.slice().reverse().map(m=>{
              const ratio = outcomeProgress(m);
              return row(strong(m.date),m.goal,badge((m.actual ?? "—")+" "+m.unit),
                note((m.baseline ?? "—")+" → "+(m.target ?? "—")),
                ratio!==null && el("progress",{attrs:{max:100,value:Math.max(0,Math.min(100,ratio)),"aria-label":t("wf.outcome")}}),
                ratio!==null && badge(ratio+"%",ratio>=100 ? "inv-green" : "inv-blue"),
                note(m.owner ? name(m.owner) : "—"),
                m.correctionReason ? note(t("wf.measurementReason")+" · "+m.correctionReason+" · "+name(m.by)) : null);
            }))));
      }
    } else {
      const {logs} = flow;
      const forecast = entries.every(e=>e.schedule.forecast !== null) ?
        entries.reduce((sum,e)=>sum + e.schedule.forecast!,0) : null;
      const costs = (list: typeof logs) => !list.some(l=>l.cost !== null) ? "—" :
        money(list.reduce((sum,l)=>sum+(l.cost ?? 0),0)) + (list.some(l=>l.cost === null) ? " · " + t("wf.partial") : "");
      const days = (list: typeof logs) => list.length ?
        (list.reduce((sum,l)=>sum+l.hours,0)/8).toLocaleString(undefined,{maximumFractionDigits:4}) : "—";
      const diff = (base:number|null,estimate:number|null) => base === null || estimate === null ? "—" :
        (estimate > base ? "+" : "") + money(estimate-base);
      const absent = items.filter(item=>!logs.some(l=>l.item === item.id && l.cost !== null));
      const total = entries.reduce((sum,e)=>sum+(e.schedule.forecast ?? 0),0);
      const label = (key:string,value:string) => el("div",{},note(key),strong(value));
      root.append(section(strong(t("wf.budget") + " · " + money(plan.budget)),
        el("div",{cls:"wf-costs",attrs:{"data-cost-summary":true}},
          label(t("wf.adopted"),money(result.cost)),
          label(t("wf.forecast"),forecast === null && entries.some(e=>e.schedule.forecast !== null)
            ? t("wf.minimum")+" "+money(total) : money(forecast)),
          label(t("wf.logged"),costs(logs)), label(t("wf.variance"),diff(result.cost,forecast)),
          label(t("wf.noCost"),absent.map(i=>i.name).join(" / ") || "—")),
        note(t("wf.explain"))));
      const line = (title:string,values:string[])=>el("tr",{},el("th",{text:title}),...values.map(text=>el("td",{text})));
      const months = [0,1,2];
      const byMonth = months.map(index=>logs.filter(log=> (Number(log.date.slice(5,7))-1)%3 === index));
      const table = el("table",{cls:"wf-table"},el("thead",{},line(t("inv.role"),months.map(month))),
        el("tbody",{},...plan.roles.map((r,index)=>line(r.name,byMonth.map((list,m)=>{
          const cell = result.months[index*3+m]!;
          return cell.demand + (cell.missing ? " + ?" : "") + " / " + days(list.filter(l=>l.role === index));
        }))),line(t("wf.unassigned"),byMonth.map(list=>"— / " + days(list.filter(l=>l.role === null)))),
        line(t("wf.datedTasks"),months.map(index=>{
          const hours = data.projects.reduce((sum,p)=>sum+p.monthlyHours[index]!,0);
          return hours ? "— / " + Number((hours/8).toFixed(5)) : "—";
        })),
        line(t("wf.totalDays"),byMonth.map((list,index)=>{
          const hours = data.projects.reduce((sum,p)=>sum+p.monthlyHours[index]!,0);
          return hours || list.length ? String(Number(((hours+list.reduce((n,l)=>n+l.hours,0))/8).toFixed(5))) : "—";
        })),line(t("wf.logged"),byMonth.map(costs))));
      const undated = data.projects.reduce((sum,p)=>sum + p.undatedHours,0);
      root.append(section(strong(t("wf.days")),el("div",{cls:"wf-scroll"},table),
        !!undated && note(t("wf.undated") + " · " + Number(undated.toFixed(2)) + " h"),
        data.projects.some(p=>p.partial) && note(t("wf.partial"))));
      if (editable && items.length) {
        const item = select("item",items.map(i=>[i.id,i.name]));
        const date = input("date",null,"date");
        const person = select("person",members.map(m=>[m.userId,m.displayName]),user);
        const role = select("role",[["",t("wf.unassigned")],...plan.roles.map((r,i)=>[String(i),r.name])]);
        const hours = num("hours",null,"0.01"), cost = num("cost",null);
        hours.max = "24";
        const id = uid();
        root.append(section(strong(t("wf.log")),note(t("wf.workHint")),
          row(field(t("inv.name"),item),field(t("wf.workDay"),date),field(t("wf.person"),person)),
          row(field(t("inv.role"),role),field(t("wf.hours"),hours),field(t("wf.cost"),currency(cost))),
          row(btn("log",t("wf.log"),()=>void save("log",{log:{id,item:item.value,date:date.value,
            person:person.value,role:role.value === "" ? null : Number(role.value),hours:number(hours),cost:number(cost)}}),true))));
      }
      for (const log of logs.slice().reverse()) {
        const area = section(row(note(log.date + " · " + name(log.person)),items.find(i=>i.id === log.item)!.name,
          badge(log.role === null ? t("wf.unassigned") : plan.roles[log.role]!.name),log.hours + " h · " + money(log.cost)));
        if (editable) {
          const edit = btn("editLog",t("wf.correctLog"),()=>{
            const hours = num("correctHours",log.hours,"0.01"), cost = num("correctCost",log.cost);
            hours.max = "24";
            hours.required = true;
            const reason = input("correction",null);
            reason.required = true;
            edit.remove();
            area.append(row(field(t("wf.hours"),hours),field(t("wf.cost"),currency(cost)),field(t("wf.why"),reason)),
              row(btn("correctLog",t("wf.correctLog"),()=> {
                if (reason.value.trim()) void save("correctLog",{reason:reason.value,log:{...log,hours:number(hours),cost:number(cost)}});
                else reason.focus();
              },true),btn("removeLog",t("wf.removeLog"),()=>{
                if (!reason.value.trim()) { reason.focus(); return; }
                if (window.confirm(t("inv.confirm"))) void save("removeLog",{id:log.id,reason:reason.value});
              }),btn("cancel",t("action.cancel"),render)));
            hours.dispatchEvent(new Event("input",{bubbles:true}));
            hours.focus();
          });
          area.append(row(edit));
        }
        root.append(area);
      }
      const changes = flow.history.filter(change=>change.correction);
      if (changes.length) root.append(el("details",{attrs:{"data-cost-history":true}},el("summary",{text:t("wf.corrections")}),
        ...changes.reverse().map(event=>{
          const c = event.correction!;
          const id = c.kind === "log" ? c.before.item : c.item;
          const values = c.kind === "log" ? [c.before,c.after].map(l=>l ? l.hours+" h · "+money(l.cost) : "—") :
            [money(c.before),money(c.after)];
          const stamp = new Date(event.at).toLocaleString(i18n.getLocale());
          const subject = c.kind === "log" ? c.before.date + " · " + name(c.before.person) : t("wf.forecast");
          return el("div",{cls:"wf-history-entry"},
            note(stamp + " · " + name(event.by)),strong(items.find(i=>i.id===id)?.name ?? ""),
            note(subject),el("span",{text:values.join(" → ")}),
            el("span",{text:event.reason || "—"}));
        })));
      for (const {item,schedule:s,project:p} of entries) {
        const amount = num("forecast",s.forecast);
        amount.disabled = !editable;
        const reason = input("forecastReason",null);
        root.append(section(row(strong(item.name),note(t("wf.adopted") + " · " + money(item.cost)),
          note(t("wf.logged") + " · " + costs(logs.filter(l=>l.item === item.id)))),
          !!p && note(t("wf.taskHours") + " · " + (p.estimateHours ?? "—") + " / " + (p.actualHours ?? "—") +
            (p.partial ? " · " + t("wf.partial") : "")),
          row(field(t("wf.forecastYen"),currency(amount)),
            editable && s.forecast !== null && field(t("wf.why"),reason),
            editable && btn("forecastSave",t("wf.schedule"),()=>{
              if (s.forecast !== null && !reason.value.trim()) {
                reason.required = true;
                reason.focus();
                reason.reportValidity();
                return;
              }
              void save("schedule",{schedule:{...s,forecast:number(amount)},reason:reason.value});
            }))));
      }
    }
  }
  void refresh();
  return {root,refresh,discard,changed:()=>!!edited};
}
