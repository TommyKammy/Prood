import type { ProjectDependenciesResponse, TaskDto } from "@prood/contracts";
import {
  computeCriticalPath, dependencyEdgeKey, isValidTaskDateRange, MAX_BULK_TASK_IDS,
  shiftScheduleDates, type ProjectId,
} from "@prood/domain";
import { apiRequest, listProjectTasks } from "../api.js";
import { bulkEditProjectTasks } from "../task-api.js";
import { el } from "../dom.js";
import type { I18nInstance } from "../i18n/messages.js";
import { isListStateCurrent, type ListViewLocalState, type RunListMutation } from "./state.js";

export function schedulePreview(project: ProjectId, selected: TaskDto[], state: ListViewLocalState,
  t: I18nInstance["t"], run: RunListMutation, refresh?: () => void | Promise<void>) {
  if (state.scheduleDialog?.open) return;
  const mode = el("select",{cls:"prood-select",attrs:{"data-schedule-mode":true,"aria-label":t("bulk.schedule")}},
    el("option",{val:"shift",text:t("bulk.shift")}),el("option",{val:"same",text:t("bulk.same")}));
  const days = el("input",{type:"number",cls:"prood-input",val:"3",attrs:{min:-36500,max:36500,step:1,"data-shift-days":true}});
  const date = el("input",{type:"date",cls:"prood-input",attrs:{"data-same-due":true}});
  const offset = el("label",{},t("bulk.days"),days);
  const deadline = el("label",{},t("taskPane.dueOn"),date);
  deadline.hidden = true;
  const preview = el("div",{cls:"shift-rows"});
  const status = el("small",{text:t("auth.loading"),attrs:{role:"status"}});
  const cancel = el("button",{cls:"prood-btn-secondary",text:t("action.cancel")});
  const apply = el("button",{cls:"prood-btn-primary",text:t("planning.apply"),disabled:true,attrs:{"data-shift-apply":true}});
  const dialog = el("dialog",{cls:"shift-dialog",attrs:{"aria-label":t("bulk.schedule")}},
    el("strong",{text:t("bulk.schedule")}),el("div",{cls:"inv-row"},mode,offset,deadline),preview,status,
    el("footer",{},cancel,apply));
  let saving = false;
  state.scheduleDialog = dialog;
  dialog.onkeydown = event => event.stopPropagation();
  dialog.oncancel = event => { if (saving) event.preventDefault(); };
  cancel.onclick = () => dialog.close();
  dialog.onclose = () => {
    if (state.scheduleDialog === dialog) state.scheduleDialog = undefined;
    dialog.remove();
    if (isListStateCurrent(state)) document.querySelector<HTMLButtonElement>("[data-bulk-schedule]")?.focus({preventScroll:true});
  };
  document.body.append(dialog);
  dialog.showModal();
  days.focus();
  days.select();
  const lifetime = new AbortController();
  dialog.addEventListener("close",()=>lifetime.abort(),{once:true});
  window.addEventListener("popstate",()=>dialog.close(),{signal:lifetime.signal});
  void load();
  async function load() {
    const [tasks, edges] = await Promise.all([listProjectTasks(project),
      apiRequest<ProjectDependenciesResponse>("/api/v1/projects/" + project + "/dependencies")]);
    if (!dialog.open || !isListStateCurrent(state)) return dialog.close();
    if (!tasks.ok || !edges.ok) { status.textContent = t("planning.failed"); return; }
    const latest = tasks.data.tasks;
    const dependencies = edges.data.dependencies;
    const versions = new Map(latest.map(task=>[task.id,task.version]));
    const selectedIds = new Set(selected.map(task=>task.id));
    const parents = new Set(selected.map(task=>task.parentTaskId));
    const span = (start:string|null, end:string|null) => [start,end].filter(Boolean).join(" – ") || "—";
    function render() {
      const relative = mode.value === "shift";
      offset.hidden = !relative;
      deadline.hidden = relative;
      const delta = days.valueAsNumber;
      const valid = relative ? days.validity.valid && Number.isInteger(delta) && delta !== 0 : !!date.value;
      const targets = selected.filter(task=>!relative || task.startOn || task.dueOn);
      const dates = new Map(targets.map(task=>[task.id,relative
        ? shiftScheduleDates(task,valid ? delta : 0) : {startOn:task.startOn,dueOn:date.value || null}]));
      const schedule = latest.map(task=>{
        const next = dates.get(task.id);
        return next && isValidTaskDateRange(next.startOn,next.dueOn) ? {...task,...next} : task;
      });
      const violations = computeCriticalPath(schedule,dependencies).violatedEdgeKeys;
      let blocked = !valid || !targets.length || targets.length > MAX_BULK_TASK_IDS;
      preview.replaceChildren(...selected.map(task=>{
        const after = dates.get(task.id);
        const stale = versions.get(task.id) !== task.version || (state.latestTaskVersions.get(task.id) ?? 0) > task.version;
        const invalid = after && !isValidTaskDateRange(after.startOn,after.dueOn);
        const links = dependencies.filter(edge=>edge.blockedTaskId===task.id || edge.blockerTaskId===task.id);
        const overlap = links.some(edge=>violations.has(dependencyEdgeKey(edge.blockerTaskId,edge.blockedTaskId)));
        if (after && (stale || invalid)) blocked = true;
        const notes = [!after && t("bulk.skipped"),stale && t("bulk.stale"),invalid && t("error.invalidDateRange"),
          (parents.has(task.id) || task.parentTaskId && selectedIds.has(task.parentTaskId)) && t("bulk.family"),
          links.length > 0 && t(overlap ? "bulk.overlap" : "bulk.linked")].filter(Boolean);
        if (!versions.has(task.id)) return el("div",{cls:"wf-warning",text:t("bulk.stale")});
        return el("div",{attrs:{"data-shift-task":task.id}},el("strong",{text:task.title}),
          el("span",{text:span(task.startOn,task.dueOn) + (after && valid ? " → " + span(after.startOn,after.dueOn) : "")}),
          notes.length > 0 && el("small",{cls:stale || invalid || overlap ? "wf-warning" : "",text:notes.join(" · ")}));
      }));
      status.textContent = t(targets.length > MAX_BULK_TASK_IDS ? "bulk.limitDates" : "bulk.preview");
      apply.disabled = blocked;
      apply.onclick = async () => {
        if (saving || blocked || !isListStateCurrent(state)) return;
        saving = cancel.disabled = apply.disabled = mode.disabled = days.disabled = date.disabled = true;
        const expectedVersions = Object.fromEntries(targets.map(task=>[task.id,task.version]));
        const change = relative ? {days:delta} : {dueOn:date.value};
        const ok = await run(()=>bulkEditProjectTasks(project,{ action:"shiftSchedule",taskIds:targets.map(task=>task.id),
          scheduleShift:{...change,expectedVersions} }),false);
        saving = cancel.disabled = false;
        if (!ok) { status.textContent = state.errorText || t("bulk.stale"); return; }
        await refresh?.();
        dialog.close();
      };
    }
    mode.onchange = days.oninput = date.oninput = render;
    render();
  }
}
