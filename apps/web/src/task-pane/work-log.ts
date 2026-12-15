import type { TaskWorkEntry, UpdateTaskRequest } from "@prood/contracts";
import type { TaskPublicId } from "@prood/domain";
import { el } from "../dom.js";
import type { I18nInstance, MessageKey } from "../i18n/messages.js";
import { getWorkLogDetails } from "../task-api.js";

export function showWorkLog(task: TaskPublicId, version: number, today: string, t: I18nInstance["t"],
  save: (entry: NonNullable<UpdateTaskRequest["workLog"]>) => Promise<MessageKey | null>) {
  const close = el("button",{type:"button",cls:"prood-btn-secondary",text:t("action.close")});
  const body = el("div",{cls:"work-history"});
  const status = el("small",{attrs:{role:"status"},text:t("auth.loading")});
  const dialog = el("dialog",{cls:"shift-dialog work-dialog",attrs:{"aria-label":t("workLog.details")}},
    el("strong",{text:t("workLog.details")}),body,status,el("footer",{},close));
  dialog.onkeydown = e => e.stopPropagation();
  dialog.oncancel = e => { if (body.inert) e.preventDefault(); };
  dialog.onclose = () => dialog.remove();
  close.onclick = () => dialog.close();
  document.body.append(dialog);
  dialog.showModal();

  void getWorkLogDetails(task).then(result => {
    if (!dialog.open) return;
    if (!result.ok || !result.data.workLogDetails || result.data.task.version !== version) {
      status.textContent = t(result.ok ? "planning.conflict" : "planning.failed");
      return;
    }
    const {entries,names} = result.data.workLogDetails;
    const name = (id:string) => names[id] ?? t("inv.inactive");
    const amount = (e: {date:string;hours:number} | null) => e?.hours ?
      e.date+" · "+e.hours+" "+t("workload.hoursUnit") : t("workLog.cancelled");
    const render = () => {
      status.textContent = entries.length ? "" : t("workLog.empty");
      body.replaceChildren(...entries.slice().reverse().map(entry => {
        const edit = el("button",{type:"button",cls:"prood-btn-secondary prood-btn-compact",
          text:t("wf.correctLog"),attrs:{"data-work-edit":true},on:{click:()=>correct(entry)}});
        const history = entry.history ?? [];
        return el("section",{},el("strong",{text:name(entry.person)+" · "+amount(entry)}),
          history.length > 0 && el("details",{},el("summary",{text:t("wf.corrections")}),
            ...history.map(h=>el("p",{},new Date(h.at).toLocaleString()+" · "+name(h.by),
              el("br"),amount(h.before)+" → "+amount(h.after),el("br"),h.reason))),
          entry.hours > 0 && edit);
      }));
    };
    function correct(entry:TaskWorkEntry) {
      const date = el("input",{type:"date",cls:"prood-input",val:entry.date,
        attrs:{max:today,required:true,"data-work-date":true}});
      const hours = el("input",{type:"number",cls:"prood-input",val:String(entry.hours),
        attrs:{min:.01,max:24,step:.01,required:true,"data-work-hours":true}});
      const reason = el("textarea",{cls:"prood-input",attrs:{required:true,maxlength:500,"data-work-reason":true}});
      const cancel = el("button",{type:"button",cls:"prood-btn-secondary",text:t("action.cancel"),on:{click:render}});
      const remove = el("button",{type:"button",cls:"prood-btn-danger",text:t("workLog.void"),attrs:{"data-work-void":true}});
      const submit = el("button",{type:"submit",cls:"prood-btn-primary",text:t("taskPane.save"),attrs:{"data-work-save":true}});
      const form = el("form",{cls:"work-entry"},el("strong",{text:name(entry.person)+" · "+amount(entry)}),
        el("label",{},t("wf.workDay"),date),el("label",{},t("wf.hours"),hours),
        el("label",{},t("wf.why"),reason),el("footer",{},remove,cancel,submit));
      async function send(voidEntry:boolean) {
        if (body.inert) return;
        if (!reason.value.trim()) { reason.value = ""; reason.reportValidity(); return; }
        if (voidEntry && !window.confirm(amount(entry)+"\n"+t("workLog.confirm"))) return;
        body.inert = close.disabled = true;
        status.textContent = t("auth.loading");
        const fields = {id:entry.id,reason:reason.value.trim()};
        const error = await save(voidEntry ? {...fields,action:"cancel"} :
          {...fields,action:"correct",date:date.value,hours:hours.valueAsNumber});
        if (!error) { dialog.close(); return; }
        body.inert = close.disabled = false;
        if (error === "planning.conflict") body.replaceChildren();
        status.textContent = t(error);
      }
      remove.onclick = () => void send(true);
      form.onsubmit = e => { e.preventDefault(); void send(false); };
      body.replaceChildren(form);
      hours.focus();
    }
    render();
  });
  return dialog;
}
