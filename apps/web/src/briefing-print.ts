import type { Briefing } from "@prood/contracts";
import type { UserId } from "@prood/domain";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";

export function printOptions(report:Briefing,title:string,i18n:I18nInstance,name:(id:UserId)=>string,
  fresh:()=>Promise<Briefing|undefined>,status:HTMLElement) {
  const {t} = i18n;
  const controls = el("details",{},el("summary",{text:t("wf.printHeading")}),el("small",{text:t("wf.printHint")}));
  const print = el("button",{type:"button",cls:"prood-btn-secondary",text:t("wf.printPreview"),attrs:{"data-brief-print":true}});
  const checked = new Set<string>();
  const health = (value:Briefing["sources"][number]["health"])=>value ? t(`project.status.${value}`) : t("wf.missingReport");
  function fields(r:Briefing) {
    const notes = [
      {id:"changes",caption:t("pf.changes"),text:r.notes.changes},
      {id:"concerns",caption:t("pf.concerns"),text:r.notes.concerns},
      {id:"decisions",caption:t("wf.briefDecision"),text:r.notes.decisions},
      {id:"owner",caption:t("wf.owner"),text:r.owner ? name(r.owner) : ""},
      {id:"due",caption:t("wf.briefDue"),text:r.due ?? ""},
    ];
    const projects = r.sources.map(s=>({title:s.name,fields:[
      {id:s.project+".name",caption:t("wf.printProject"),text:s.name},
      {id:s.project+".prior",caption:t("wf.printCompare"),text:health(s.prior)},
      {id:s.project+".status",caption:t("wf.printStatus"),text:[health(s.health),s.date].filter(Boolean).join(" · ")},
      {id:s.project+".progress",caption:t("wf.printProgress"),text:s.progress},
      {id:s.project+".concerns",caption:t("pf.concerns"),text:s.concerns},
      {id:s.project+".next",caption:t("wf.briefNext"),text:s.next},
    ]}));
    return [{title:t("wf.briefNotes"),fields:notes},...projects];
  }
  for (const group of fields(report)) {
    const row = el("div",{cls:"inv-row"});
    for (const item of group.fields) {
      if (!item.text) continue;
      const box = el("input",{type:"checkbox",val:item.id});
      box.onchange = ()=>{ if (box.checked) checked.add(item.id); else checked.delete(item.id); };
      row.append(el("label",{cls:"pf-check"},box,item.caption));
    }
    if (row.childElementCount) controls.append(el("strong",{text:group.title}),row);
  }
  const selected = (r:Briefing)=>fields(r).map(g=>g.fields.filter(f=>checked.has(f.id))).filter(g=>g.length);
  print.onclick = async ()=>{
    if (!checked.size) {status.textContent=t("wf.noSummary");return;}
    const popup = window.open("","_blank");
    if (!popup) {status.textContent=t("wf.printBlocked");return;}
    const current = await fresh();
    if (!current || popup.closed || !controls.isConnected) {popup.close();return;}
    const parts = selected(current);
    if (JSON.stringify(parts)!==JSON.stringify(selected(report))) {
      popup.close();status.textContent=t("wf.printChanged");return;
    }
    // The isolated page contains only the approved fields and the report heading.
    const doc = popup.document;
    doc.title = title;
    doc.body.style.cssText = "margin:0;color:#202433;font:11pt/1.45 sans-serif";
    const sheet = doc.createElement("main");
    sheet.style.cssText = "width:170mm;max-width:100%;margin:auto;white-space:pre-wrap;overflow-wrap:anywhere";
    const confirm = doc.createElement("button");
    confirm.textContent = t("wf.printSelected");
    confirm.style.cssText = "display:block;margin:16px auto;padding:10px 24px;cursor:pointer";
    doc.body.append(confirm,sheet);
    const heading = doc.createElement("h2");
    heading.textContent = title;
    sheet.append(heading);
    for (const group of parts) {
      const section = doc.createElement("section");
      section.style.cssText = "padding:10px 0;border-top:1px solid #ccd0d6";
      for (const field of group) {
        const line = doc.createElement("div");
        const label = doc.createElement("strong");
        label.textContent = field.caption+" · ";
        line.append(label,field.text);
        section.append(line);
      }
      sheet.append(section);
    }
    const fits = ()=>sheet.scrollHeight<=900;
    if (!fits()) {confirm.disabled=true;confirm.textContent=t("wf.printLimit");}
    confirm.onclick = async ()=>{
      confirm.disabled = true;
      const latest = await fresh();
      if (!latest || !controls.isConnected || JSON.stringify(parts)!==JSON.stringify(selected(latest))) {
        popup.close();status.textContent=t("wf.printChanged");return;
      }
      if (!fits()) {confirm.textContent=t("wf.printLimit");return;}
      confirm.remove();
      popup.onafterprint = ()=>popup.close();
      popup.print();
    };
  };
  controls.append(print);
  return controls;
}
