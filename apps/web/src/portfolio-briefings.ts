import type { Briefing, BriefingResponse, PortfolioDto } from "@prood/contracts";
import type { ProjectId, UserId } from "@prood/domain";
import { listWorkspaceMembers } from "./admin-api.js";
import { apiRequest } from "./api.js";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";
import { printOptions } from "./briefing-print.js";
import { modal } from "./planning.js";

const keys = ["changes","concerns","decisions"] as const;
const field = (title:string,input:HTMLElement)=>el("label",{cls:"prood-plan-field"},title,input);
const check = (value:string,checked=false)=>el("input",{type:"checkbox",val:value,checked});
const label = (input:HTMLInputElement,text:string)=>el("label",{cls:"pf-check"},input,text);
const note = (text:string)=>el("small",{text});

export async function briefings(p:PortfolioDto,user:UserId,i18n:I18nInstance,
  selected:ProjectId[],draft:string[]) {
  const {t} = i18n;
  const {dialog,body,status,busy} = modal(t("wf.briefings")+" · "+p.name,i18n);
  dialog.classList.add("pf-brief");
  const url = "/api/v1/workspaces/"+p.workspaceId+"/portfolios/"+p.id+"/briefings";
  const read = ()=>apiRequest<BriefingResponse>(url);
  status.textContent = t("auth.loading");
  const [result,people] = await Promise.all([read(),listWorkspaceMembers(p.workspaceId)]);
  if (!dialog.open) return;
  if (!result.ok) {status.textContent=t("wf.denied");return;}
  status.textContent = "";
  const members = people.ok ? people.data.members.filter(m=>!m.disabledAt && m.role!=="viewer") : [];
  const name = (id:UserId)=>members.find(m=>m.userId===id)?.displayName ?? t("inv.inactive");
  let data = result.data;
  const {week} = data;
  const current = ()=>data.reports.find(r=>r.week===week && r.author===user);
  const version = ()=>data.own.find(r=>r.week===week);
  let mine = current();
  let revision = version()?.revision ?? 0;
  const readers = members.filter(m=>m.userId!==user).map(m=>check(m.userId,mine?.readers.includes(m.userId)));
  const sources = data.available.map(r=>check(r.project,mine ? mine.sources.some(s=>s.project===r.project) : selected.includes(r.project)));
  const areas = keys.map(key=>el("textarea",{cls:"prood-input",val:mine?.notes[key] ?? "",
    attrs:{rows:2,maxlength:2000,"data-brief-note":key}}));
  const owner = el("select",{cls:"prood-select",attrs:{"data-brief-owner":true}},el("option",{text:"—",val:""}),
    ...members.map(m=>el("option",{text:m.displayName,val:m.userId,selected:m.userId===mine?.owner})));
  const due = el("input",{cls:"prood-input",type:"date",val:mine?.due ?? "",attrs:{"data-brief-due":true}});
  const names = [t("pf.changes"),t("pf.concerns"),t("wf.briefDecision")];
  const button = (key:string,text:string,primary=false)=>el("button",{type:"button",text,
    cls:primary ? "prood-btn-primary" : "prood-btn-secondary",attrs:{["data-brief-"+key]:true}});
  const review = button("preview",t("wf.briefPreview"),true);
  const shared = el("div",{attrs:{"data-brief-list":true}});
  const copy = button("copy",t("wf.copyNotes"));
  copy.onclick = ()=>{
    if (areas.some(a=>a.value) && !window.confirm(t("inv.discard"))) return;
    areas.forEach((a,i)=>a.value=draft[i] ?? "");
  };
  const mode = el("select",{cls:"prood-select",attrs:{"data-brief-mode":true}},
    el("option",{val:"audience",text:t("wf.briefAudienceOnly")}),el("option",{val:"content",text:t("wf.briefRefresh")}));
  const choices = el("section",{},el("strong",{text:t("wf.briefSource")}),note(t("wf.briefSourceHelp")),
    ...sources.map((n,i)=>{
      n.dataset.briefSource = n.value;
      const project = data.available[i]!;
      return label(n,project.name+" · "+(project.date && project.date>=week ? project.date : t("wf.missingReport")));
    }));
  const notes = el("section",{},el("strong",{text:t("wf.briefNotes")}),draft.some(Boolean) && copy,
    ...areas.map((a,i)=>field(names[i]!,a)),
    el("div",{cls:"inv-row"},field(t("wf.owner"),owner),field(t("wf.briefDue"),due)));
  const audienceHint = note(t("wf.briefAudienceHint"));
  const content = el("div",{},choices,notes);
  function switchMode() {
    mode.hidden = !mine;
    content.hidden = mode.value==="audience";
    audienceHint.hidden = !content.hidden;
  }
  mode.onchange = switchMode;
  mode.value = mine ? "audience" : "content";
  switchMode();
  const editor = el("details",{attrs:{open:!data.reports.length}},el("summary",{text:t("wf.publishBrief")+" · "+week}),
    note(t("wf.briefHelp")),mode,audienceHint,content,
    el("section",{},el("strong",{text:t("wf.audience")}),...readers.map(n=>{
      n.dataset.briefReader = n.value;
      return label(n,name(n.value as UserId));
    })),note(t("wf.briefRequired")),review);
  const preview = el("div",{attrs:{"data-brief-review":true}});
  const blocked = el("div",{});
  const recovery = el("div",{});
  body.append(note(t("wf.weekBoundary")),blocked,recovery,editor,preview,el("strong",{text:t("wf.sharedReports")}),shared);
  function sections(r:Briefing) {
    const parts = keys.flatMap((key,i)=>r.notes[key] ? [{title:names[i]!,
      text:r.notes[key]}] : []);
    if (r.owner) parts.push({title:t("wf.owner"),text:name(r.owner)});
    if (r.due) parts.push({title:t("wf.briefDue"),text:r.due});
    const health = (h:Briefing["sources"][number]["health"])=>h ? t(`project.status.${h}`) : t("wf.missingReport");
    const items = r.sources.map(s=>({title:s.name,
      text:[t("wf.priorWeek")+" · "+health(s.prior)+" → "+health(s.health),s.date,s.progress,
        s.concerns && t("pf.concerns")+" · "+s.concerns,s.next && t("wf.briefNext")+" · "+s.next].filter(Boolean).join("\n")}));
    return [...parts,...items];
  }
  let generation = 0;
  function resetPreview() {
    preview.replaceChildren();
    editor.hidden = false;
  }
  function present(r:Briefing) {
    return el("section",{},el("strong",{text:t("wf.thisWeek")+" · "+r.week+" · "+name(r.author)+" · v"+r.revision}),
      note(t("wf.audience")+" · "+r.readers.map(name).join("、")),
      ...sections(r).map(part=>el("div",{},el("strong",{text:part.title}),el("p",{text:part.text}))));
  }
  function render() {
    shared.replaceChildren();
    blocked.replaceChildren();
    if (!data.reports.length) shared.append(note(t("wf.noBrief")));
    for (const state of data.own) {
      if (state.state==="hidden") blocked.append(el("section",{},note(state.week+" · "+t("wf.briefHidden")),withdraw(state)));
    }
    for (const r of data.reports) {
      const card = present(r);
      const title = [p.name,r.week,name(r.author),"v"+r.revision].join(" · ");
      card.append(printOptions(r,title,i18n,name,async ()=>{
        if (!dialog.open || body.inert) return;
        generation++;
        busy(true);
        const latest = await read();
        busy(false);
        const same = latest.ok && latest.data.reports.find(x=>x.week===r.week && x.author===r.author && x.revision===r.revision);
        if (!dialog.open || !same) {
          shared.replaceChildren();
          status.textContent=t("wf.reportSuperseded");
          void revalidate(true);
          return;
        }
        return same;
      },status));
      if (r.author===user) card.append(withdraw(r));
      shared.append(card);
    }
  }
  function withdraw(state:{week:string;revision:number}) {
    const node = button("withdraw",t("wf.briefWithdraw"));
    node.onclick = ()=>{
      if (window.confirm(t("wf.briefWithdrawConfirm"))) void send({action:"withdraw",week:state.week,revision:state.revision});
    };
    return node;
  }
  function invalidate() {
    resetPreview();
    editor.remove();
    const reload = button("reload",t("inv.reload"));
    reload.onclick = ()=>{
      dialog.close();
      void briefings(p,user,i18n,selected,draft);
    };
    recovery.replaceChildren(reload);
    status.textContent = t("wf.reportSuperseded");
  }
  async function send(payload:Record<string,unknown>) {
    if (body.inert || !dialog.open) return;
    generation++;
    busy(true);
    const response = await apiRequest<BriefingResponse>(url,"PUT",payload);
    busy(false);
    if (!dialog.open) return;
    if (!response.ok) {
      resetPreview();
      status.textContent=t(response.status===409 ? "wf.briefChanged" : response.status===404 ? "wf.briefDenied" :
        response.status===400 ? "wf.briefRequired" : "planning.failed");
      if ([401,403,404,409].includes(response.status)) void revalidate();
      return;
    }
    if (response.data.preview) {
      const {report,pins} = response.data.preview;
      const back = button("back",t("wf.briefBack"));
      const confirm = button("publish",t("wf.briefConfirm"),true);
      back.onclick = ()=>{resetPreview();review.focus();};
      confirm.onclick = ()=>void send({...payload,action:"publish",pins});
      editor.hidden = true;
      preview.replaceChildren(el("strong",{text:t("wf.briefPreview")}),present(report),
        ...pins.map(pin=>note(pin.name+" · "+t("wf.briefRevision")+" "+(pin.current ? "v"+pin.current : t("wf.missingReport")))),
        el("div",{cls:"inv-row"},back,confirm));
      preview.scrollIntoView({block:"start"});
      return;
    }
    data = response.data;
    resetPreview();
    if (payload.week===week) {
      mine = current();
      revision = version()?.revision ?? 0;
      mode.value = mine ? "audience" : "content";
      switchMode();
      editor.open = false;
      if (!mine) {
        for (const box of [...readers,...sources]) box.checked=false;
        for (const a of areas) a.value="";
        owner.value=due.value="";
      }
    }
    render();
    status.textContent = t(payload.action==="withdraw" ? "wf.briefWithdrawn" : "wf.saved");
    body.scrollIntoView({block:"start"});
    window.dispatchEvent(new Event("prood:portfolios-refresh"));
  }
  review.onclick = ()=>{
    const audience = readers.filter(n=>n.checked).map(n=>n.value);
    const ids = sources.filter(n=>n.checked).map(n=>n.value);
    const contentMode = mode.value==="content";
    const responsible = contentMode ? owner.value : mine?.owner;
    if (!audience.length || (responsible && responsible!==user && !audience.includes(responsible)) ||
        contentMode && (!ids.length || areas.some(a=>a.value.length>2000) ||
        areas[2]!.value.trim() && (!owner.value || !due.value))) {
      status.textContent=t("wf.briefRequired");return;
    }
    void send({action:"preview",mode:mode.value,week,revision,readers:audience,
      ...(contentMode && {projects:ids,notes:Object.fromEntries(keys.map((key,i)=>[key,areas[i]!.value])),
        owner:owner.value||null,due:due.value||null})});
  };
  render();
  const lifetime = new AbortController();
  dialog.addEventListener("close",()=>lifetime.abort());
  const scope = (d:BriefingResponse)=>JSON.stringify(d.available.map(item=>[item.project,item.name]).sort());
  async function revalidate(force=false) {
    if (!dialog.open || body.inert) return;
    const request = ++generation;
    const updated = await read();
    if (!dialog.open || body.inert || generation!==request) return;
    if (!updated.ok) {body.replaceChildren();status.textContent=t("wf.denied");return;}
    const next = updated.data;
    const changed = next.week!==week || scope(next)!==scope(data) ||
      (next.own.find(s=>s.week===week)?.revision ?? 0)!==revision;
    const refresh = changed || force || JSON.stringify(next.reports)!==JSON.stringify(data.reports);
    data = next;
    if (refresh) render();
    if (changed) invalidate();
  }
  for (const event of ["focus","prood:portfolios-refresh"]) {
    window.addEventListener(event,()=>void revalidate(),{signal:lifetime.signal});
  }
}
