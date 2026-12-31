import { newOperationKey } from "./submission-key.js";
import type { ProjectDto, ReportHighlight, PlanningResponse, RequestForm, WorkloadTaskDto, WorkspaceWorkloadResponse } from "@prood/contracts";
import { REQUEST_DESCRIPTION_LIMIT, requestDescription, DEFAULT_TASK_HOURS, PROJECT_HEALTH_STATUSES, workloadHours, type UserId } from "@prood/domain";
import { apiRequest } from "./api.js";
import { listProjectSections, listCustomFields, updateTask, listProjectMembers, getWorkspaceWorkload } from "./task-api.js";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";

export function modal(title: string, i18n: I18nInstance) {
  const body = el("div", { cls: "prood-planning-body" });
  const status = el("div", { attrs: { role: "status" } });
  const close = el("button", { cls: "prood-btn-secondary", text: i18n.t("action.close"),
    on: { click: () => dialog.close() } });
  const dialog = el("dialog", { cls: "prood-planning", attrs: { "aria-label": title } },
    el("header", {}, el("h2", { text: title }), close), body, status);
  document.body.append(dialog);
  dialog.onclose = () => dialog.remove();
  dialog.onkeydown = e => e.stopPropagation();
  dialog.showModal();
  function busy(value: boolean) {
    dialog.setAttribute("aria-busy", String(value));
    body.inert = value;
    close.disabled = value;
    dialog.oncancel = value ? e => e.preventDefault() : null;
    status.textContent = "";
  }
  return { body, status, dialog, busy };
}

const label = (title: string, node: HTMLElement) => el("label", { cls: "prood-plan-field" }, title, node);
const button = (text: string, key: string, click?: () => void) => el("button", {
  cls: click ? "prood-btn-secondary" : "prood-btn-primary", text,
  type: click ? "button" : "submit", attrs: { "data-plan-action": key }, on: click ? { click } : {},
});
const input = (key: string, type = "text", value = "") => el("input", {
  cls: type === "checkbox" ? "prood-plan-check" : "prood-input", type, val: value, attrs: { "data-plan-input": key },
});
const area = (key: string, value = "") => el("textarea", {
  cls: "prood-input", val: value, attrs: { rows: 3, maxlength: 4000, "data-plan-input": key },
});

type ReportProject = Pick<ProjectDto, "id" | "workspaceId" | "name">;
type Editor = NonNullable<PlanningResponse["editor"]>;

function taskLink(project: ReportProject, item: ReportHighlight) {
  const query = new URLSearchParams({
    workspace: project.workspaceId, project: project.id, view: "list", task: item.taskId,
  });
  return el("a", { text: item.title, attrs: {
    href: location.pathname + "?" + query, target: "_blank", rel: "noopener", "data-report-task": item.taskId,
  } });
}

function highlights(project: ReportProject, editor: Editor, { t }: I18nInstance) {
  const chosen = new Map(editor.draft?.highlights?.map(item => [item.taskId, item]));
  const lists = { progress: el("div"), concerns: el("div"), next: el("div") };
  const picker = el("details", { cls: "prood-report-picker", attrs: { "data-report-picker": true } },
    el("summary", { text: t("planning.insert") }), el("small", { text: t("planning.range", editor.week) }));
  const choices = new Map<ReportHighlight["taskId"], HTMLInputElement>();
  for (const key of ["progress", "concerns", "next"] as const) {
    const items = editor.suggestions.filter(item => item.section === key);
    if (!items.length) continue;
    const group = el("section", {}, el("strong", { text: t(`planning.pick.${key}`) }));
    for (const item of items) {
      const box = input("pick", "checkbox");
      box.dataset.pickTask = item.taskId;
      choices.set(item.taskId, box);
      group.append(el("label", { cls: "prood-report-item" }, box,
        el("span", { text: item.title }), el("time", { text: item.date ?? "" })));
    }
    picker.append(group);
  }
  function render() {
    for (const list of Object.values(lists)) list.replaceChildren();
    for (const item of chosen.values()) {
      const remove = button("×", "unlink", () => { chosen.delete(item.taskId); render(); });
      remove.setAttribute("aria-label", t("planning.unlink", { name: item.title }));
      lists[item.section].append(el("div", { cls: "prood-report-item" }, taskLink(project, item), remove));
    }
    for (const [id, box] of choices) {
      box.disabled = chosen.has(id);
      box.checked = box.disabled;
    }
  }
  if (choices.size) picker.append(button(t("planning.addSelected"), "insert", () => {
    for (const item of editor.suggestions) {
      if (choices.get(item.taskId)?.checked && !chosen.has(item.taskId)) chosen.set(item.taskId, item);
    }
    render();
    picker.open = false;
    picker.querySelector("summary")?.focus();
  }));
  else picker.append(el("p", { text: t("planning.noSuggestions") }));
  render();
  return { lists, picker, read: () => Array.from(chosen.values(), ({ taskId, section }) => ({ taskId, section })) };
}

// Both the preview and the submission use only the published request schema.
function requestFields(config: Omit<RequestForm,"token"|"name">, t:I18nInstance["t"]) {
  const title = input("title");
  title.required = true;
  title.maxLength = 200;
  const description = area("description");
  const due = input("due", "date");
  description.required = config.descriptionRequired;
  due.required = config.dueRequired;
  const kind = el("select", { cls: "prood-select", attrs: { "data-plan-input": "requestType" } },
    el("option",{val:"",text:t("planning.chooseType")}),
    ...(config.typeLabels ?? []).map(value=>el("option",{val:value,text:value})));
  kind.required = !!config.typeLabels?.length;
  const branch = el("div",{cls:"request-branch"});
  let controls: HTMLInputElement[] = [];
  const counter = el("small",{attrs:{"data-request-length":true,role:"status"}});
  const questions = () => (config.questions ?? []).filter(q=>q.when===kind.value);
  const count = () => {
    const text = requestDescription(description.value,questions(),controls.map(c=>c.value));
    const remaining = REQUEST_DESCRIPTION_LIMIT - text.length;
    counter.textContent = t(remaining < 0 ? "planning.exceeded" : "planning.remaining",{count:Math.abs(remaining)});
    counter.classList.toggle("wf-warning",remaining < 0);
    description.setCustomValidity(remaining < 0 ? counter.textContent : "");
    return remaining >= 0;
  };
  kind.onchange = () => {
    branch.replaceChildren();
    controls = questions().map(q=>{
      const node = input("answer",q.kind);
      node.required = q.required;
      node.maxLength = 400;
      branch.append(label(q.label + (q.required ? " *" : ""),node));
      return node;
    });
    count();
  };
  const node = el("div",{cls:"prood-request-questions"},
    label(t("planning.title")+" *",title),kind.required && label(t("planning.type")+" *",kind),branch,
    label(t("taskPane.description")+(description.required ? " *" : ""),description),counter,
    label(t("taskPane.dueOn")+(due.required ? " *" : ""),due));
  node.oninput = count;
  count();
  return { node,title,count, read:()=>({title:title.value,description:description.value,dueOn:due.value || null,
    ...(kind.required && {requestType:kind.value}), ...(controls.length && {answers:controls.map(c=>c.value)})}) };
}

function questionEditor(editor:Editor, t:I18nInstance["t"]) {
  const rows = el("div",{cls:"request-branch"});
  const add = button(t("planning.addQuestion"),"addQuestion",()=>append());
  const area = el("section",{attrs:{"data-question-editor":true}},el("strong",{text:t("planning.branch")}),
    el("small",{text:t("planning.publicHint")}),rows,add);
  area.hidden = true;
  let labels: string[] = [];
  const entries = new Map<HTMLElement,()=>NonNullable<RequestForm["questions"]>[number]>();
  const read = () => Array.from(entries.values(),readQuestion=>readQuestion());
  function append(q?: NonNullable<RequestForm["questions"]>[number]) {
    const when = el("select",{cls:"prood-select",attrs:{"data-plan-input":"when"}},
      ...labels.map(value=>el("option",{val:value,text:value,selected:q?.when===value})));
    when.required = true;
    if (q && !labels.includes(q.when)) when.prepend(el("option",{val:"",text:t("planning.chooseType"),selected:true}));
    const title = input("question","text",q?.label);
    title.maxLength = 100;
    title.required = true;
    const kind = el("select",{cls:"prood-select",attrs:{"data-plan-input":"answerKind"}},
      el("option",{val:"text",text:t("planning.shortText")}),
      el("option",{val:"date",text:t("planning.dateAnswer"),selected:q?.kind==="date"}));
    const required = input("required","checkbox");
    required.checked = q?.required ?? true;
    const row = el("div",{cls:"request-question",attrs:{"data-question-row":true}},
      label(t("planning.type"),when),label(t("planning.question"),title),label(t("planning.answerKind"),kind),
      el("label",{},required,t("planning.required")),button(t("planning.removeQuestion"),"removeQuestion",()=>{
        entries.delete(row);row.remove();add.disabled=false;
      }));
    entries.set(row,()=>({when:when.value,label:title.value.trim(),
      kind:kind.value === "date" ? "date" : "text",required:required.checked}));
    rows.append(row);
    add.disabled = rows.childElementCount >= 30;
    if (!q) title.focus();
  }
  const drafts = new Map<string,ReturnType<typeof read>>();
  if (editor.routing?.fieldId) drafts.set(editor.routing.fieldId,editor.form?.questions ?? []);
  let current: string|undefined;
  return {area,read,labels:()=>labels,update:(id:string,values:string[])=>{
    if (current===id) return;
    if (current) drafts.set(current,read());
    current = id;
    entries.clear();
    rows.replaceChildren();
    labels = values;
    area.hidden = !labels.length;
    add.disabled = false;
    if (labels.length) for (const q of drafts.get(id) ?? []) append(q);
  }};
}

function routingFields(project: ReportProject, editor: Editor, { t }: I18nInstance, submit: HTMLButtonElement) {
  const section = el("select", { cls: "prood-select", attrs: { "data-plan-input": "section" } },
    el("option", { val: "", text: t("planning.noSection") }));
  const field = el("select", { cls: "prood-select", attrs: { "data-plan-input": "field" } },
    el("option", { val: "", text: t("planning.noField") }));
  const help = el("small", { text: t("auth.loading") });
  const node = el("div", { cls: "prood-request-routing" },
    label(t("planning.section"), section), label(t("planning.field"), field), help);
  const questions = questionEditor(editor,t);
  const versions = new Map<string, number>();
  let started = false;
  submit.disabled = true;
  async function load() {
    if (started) return;
    started = true;
    const [sections, fields] = await Promise.all([listProjectSections(project.id), listCustomFields(project.id)]);
    if (!node.isConnected) return;
    if (!sections.ok || !fields.ok) {
      started = false;
      help.replaceChildren(t("planning.failed"), button(t("planning.reload"), "retryRouting", () => void load()));
      return;
    }
    for (const s of sections.data.sections) section.append(el("option", { val: s.id, text: s.name }));
    const options = fields.data.fields.filter(f => f.fieldType === "single_select" && f.options.some(o => !o.archived));
    for (const f of options) {
      versions.set(f.id, f.version);
      field.append(el("option", { val: f.id, text: f.name }));
    }
    function initial(select: HTMLSelectElement, id?: string) {
      if (!id) return;
      select.value = id;
      if (!select.value) select.append(el("option", { val: "missing", selected: true, disabled: true,
        text: t("planning.missing") }));
    }
    initial(section, editor.routing?.sectionId);
    initial(field, editor.routing?.fieldId);
    const refresh = () => {
      const selected = options.find(f => f.id === field.value);
      questions.update(field.value,selected?.options.filter(o=>!o.archived).map(o=>o.label) ?? []);
      help.textContent = selected ? t("planning.sharedTypes", {
        types: selected.options.filter(o => !o.archived).map(o => o.label).join(" / "),
      }) : t("planning.routingHelp");
      submit.disabled = field.value === "missing" || section.value === "missing";
    };
    section.onchange = field.onchange = refresh;
    refresh();
  }
  return { node, load, questions, read: () => ({ questions:questions.read(), sectionId: section.value || null, fieldId: field.value || null, fieldVersion: versions.get(field.value) }) };
}

export function reports(project: ReportProject, i18n: I18nInstance, formOnly = false, changed?: () => void) {
  const { id: projectId, name } = project;
  const { t } = i18n;
  const { body, status, dialog, busy } = modal(t(formOnly ? "planning.form" : "planning.reports") + " · " + name, i18n);
  const url = "/api/v1/projects/" + projectId + "/planning";
  function requestConfig(editor: Editor) {
    const { form } = editor;
    const title = input("name", "text", form?.name);
    title.required = true;
    title.maxLength = 100;
    const description = input("descriptionRequired", "checkbox");
    const due = input("dueRequired", "checkbox");
    description.checked = !!form?.descriptionRequired;
    due.checked = !!form?.dueRequired;
    const publish = button(t("planning.publishForm"), "form");
    const routing = routingFields(project, editor, i18n, publish);
    const configure = (enabled: boolean) => void load({ action: "form", revision: editor.formRevision, enabled,
      ...routing.read(), name: title.value, descriptionRequired: description.checked, dueRequired: due.checked });
    const preview = button(t("planning.publicPreview"),"previewForm",()=>{
      if (publish.disabled) return;
      const sample = modal(title.value.trim() || t("planning.publicPreview"),i18n);
      sample.body.append(requestFields({
        descriptionRequired:description.checked,dueRequired:due.checked,typeLabels:routing.questions.labels(),
        questions:routing.questions.read().map(q=>({...q,label:q.label || t("planning.untitled")})),
      },t).node);
    });
    const formBody = el("form", { on: { submit: e => { e.preventDefault(); configure(true); } } },
      el("small", { text: t("planning.help") }), label(t("planning.name"), title),
      routing.node, routing.questions.area, el("div", { cls: "prood-request-required" },
        el("label", {}, description, t("planning.requiredDescription")),
        el("label", {}, due, t("planning.requiredDue"))),
      el("footer", {}, form && button(t("planning.remove"), "stop", () => configure(false)),
        preview,publish));
    const state = editor.routing?.stale ? t("planning.routingStale") : t("planning.enabled");
    if (formOnly) {
      if (form) formBody.prepend(el("strong", { cls: editor.routing?.stale ? "" : "prood-request-live", text: state }));
      void routing.load();
      return formBody;
    }
    const config = el("details", { attrs: { "data-request-config": true } },
      el("summary", { text: t("planning.form") + (form ? " · " + state : "") }), formBody);
    config.ontoggle = () => { if (config.open) void routing.load(); };
    return config;
  }
  async function load(change?: { action: "form" | "draft" | "publish"; [key: string]: unknown }) {
    if (body.inert) return;
    busy(true);
    const result = await apiRequest<PlanningResponse>(url, change ? "PUT" : "GET", change);
    if (!dialog.open) return;
    busy(false);
    if (!result.ok) {
      if (result.status === 404 || result.status === 403) body.replaceChildren();
      status.replaceChildren(t(result.status === 409 ? "planning.conflict" : "planning.failed"),
        button(t("planning.reload"), "reload", () => void load()));
      return;
    }
    if (change) { status.textContent = t("planning.saved"); changed?.(); }
    const { editor, published } = result.data;
    // Reports and forms have independent revisions. Keep the other editor's
    // unsaved inputs and its original revision until an explicit reload.
    const config = change && body.querySelector<HTMLElement>("[data-request-config]");
    if (editor && config && change?.action === "form") {
      config.replaceWith(requestConfig(editor));
      return;
    }
    body.replaceChildren();
    if (formOnly) {
      if (editor) body.append(requestConfig(editor));
      else status.textContent = t("error.forbidden");
      return;
    }
    const keys = ["progress", "concerns", "next"] as const;
    if (editor) {
      const { draft } = editor;
      const links = highlights(project, editor, i18n);
      const health = el("select", { cls: "prood-select", attrs: { "data-plan-input": "health" } },
        ...PROJECT_HEALTH_STATUSES.map(value => el("option", { val: value, text: t(`project.status.${value}`),
          selected: value === (draft?.health ?? published[0]?.health) })));
      const progress = area("progress", draft?.progress);
      const concerns = area("concerns", draft?.concerns);
      const next = area("next", draft?.next);
      progress.required = true;
      const save = (action: "draft" | "publish") => void load({ action, revision: editor.reportRevision,
        highlights: links.read(), health: health.value, progress: progress.value, concerns: concerns.value, next: next.value });
      body.append(el("details", { attrs: { open: !!draft || !published.length } },
        el("summary", { text: t(draft ? "planning.draftNote" : "planning.reportTitle") }),
        el("form", { on: { submit: e => { e.preventDefault(); save("publish"); } } },
          label(t("projectHeader.status"), health), links.picker,
          label(t("planning.progress") + " *", progress), links.lists.progress,
          label(t("planning.concerns"), concerns), links.lists.concerns,
          label(t("planning.next"), next), links.lists.next,
          el("footer", {}, button(t("planning.draft"), "draft", () => save("draft")),
            button(t("planning.publish"), "publish")))));
      body.append(config ?? requestConfig(editor));
    }
    body.append(el("h3", { text: t("planning.history") }));
    if (!published.length) body.append(el("p", { text: t("planning.none") }));
    published.forEach((report, i) => {
      const previous = published[i + 1];
      const prefix = i === 0 ? t("planning.latest") : i === 1 ? t("planning.prior") : "";
      body.append(el("details", { attrs: { open: i === 0, "data-published-report": i } },
        el("summary", { text: [prefix, report.date, t(`project.status.${report.health}`),
          previous && previous.health !== report.health ? t("planning.changed") : ""].filter(Boolean).join(" · ") }),
        ...keys.map(key => el("section", {}, el("strong", { text: t(`planning.${key}`) +
          (previous && previous[key] !== report[key] ? " · " + t("planning.changed") : "") }),
          el("p", { text: report[key] || "—" }),
          ...(report.highlights ?? []).filter(h => h.section === key).map(h => taskLink(project, h))))));
    });
  }
  void load();
  return dialog;
}

export async function requests(workspace: string, i18n: I18nInstance) {
  const { t } = i18n;
  const { body, status, dialog, busy } = modal(t("planning.request"), i18n);
  const url = "/api/v1/workspaces/" + workspace + "/requests";
  const result = await apiRequest<{ forms: RequestForm[] }>(url);
  if (!dialog.open) return;
  if (!result.ok || !result.data.forms.length) {
    status.textContent = t(result.ok ? "planning.empty" : "planning.failed");
    return;
  }
  const forms = result.data.forms;
  const select = el("select", { cls: "prood-select" },
    ...forms.map(f => el("option", { val: f.token, text: f.name })));
  let fields = requestFields(forms[0]!,t);
  let key = newOperationKey();
  select.onchange = () => {
    const next = requestFields(forms[select.selectedIndex]!,t);
    fields.node.replaceWith(next.node);
    fields = next;
  };
  const form = el("form", {}, label(t("planning.choose"), select), fields.node, button(t("planning.request"), "request"));
  form.onsubmit = async event => {
    event.preventDefault();
    if (body.inert || !fields.title.value.trim() || !fields.count()) return;
    busy(true);
    const res = await apiRequest(url,"POST",{key,token:select.value,...fields.read()});
    busy(false);
    if (res.ok) body.replaceChildren();
    else if (res.code === "REPLAY_EXPIRED" || res.code === "REPLAY_INVALIDATED") key = newOperationKey();
    status.textContent = t(res.ok ? "planning.sent" : res.messageKey === "planning.tooLong" ? "planning.tooLong" : res.status === 409 || res.status === 404
      ? "planning.formChanged" : "planning.failed");
  };
  body.append(form);
  fields.title.focus();
}

export async function reassign(task: WorkloadTaskDto, workload: WorkspaceWorkloadResponse, i18n: I18nInstance,
  refresh: () => void) {
  const { t } = i18n;
  const { body, status, dialog, busy } = modal(t("planning.move") + " · " + task.title, i18n);
  busy(true);
  const access = await listProjectMembers(task.projectId);
  if (!dialog.open) return;
  busy(false);
  if (!access.ok) {
    status.textContent = t("planning.conflict");
    refresh();
    return;
  }
  const candidates = new Set(access.data.members.filter(m => m.assignable).map(m => m.userId));
  const from = workload.members.find(m => m.userId === task.assigneeId);
  const hours = task.estimateHours ?? from?.defaultTaskHours ?? DEFAULT_TASK_HOURS;
  const assignee = el("select", { cls: "prood-select", attrs: { "data-plan-input": "assignee" } },
    el("option", { val: "", text: t("planning.unassigned") }),
    ...workload.members.filter(m => candidates.has(m.userId) || m === from).map(m => el("option", { val: m.userId, text: m.displayName, selected: from === m })));
  const start = input("start", "date", task.startOn ?? "");
  const due = input("due", "date", task.dueOn ?? "");
  const preview = el("section", { attrs: { "data-plan-preview": true, "aria-live": "polite" } });
  const apply = button(t("planning.apply"), "apply");
  const section = el("form", {}, label(t("taskPane.assignee"), assignee), label(t("taskPane.startOn"), start),
    label(t("taskPane.dueOn"), due), preview,
    el("footer", {}, button(t("action.cancel"), "cancel", () => dialog.close()), apply));
  const snapshots = [workload];
  let loaded = false;
  const portion = (snapshot: WorkspaceWorkloadResponse, startOn: string | null, dueOn: string | null) =>
    workloadHours(hours, startOn, dueOn, snapshot.asOfDate, snapshot.period, snapshot.allocation === "workdays");
  function update() {
    const invalid = !!(start.value && due.value && start.value > due.value);
    const changed = (from?.userId ?? "") !== assignee.value;
    apply.disabled = invalid || (!changed && start.value === (task.startOn ?? "") && due.value === (task.dueOn ?? ""));
    const unit = t("workload.hoursUnit");
    const to = workload.members.find(m => m.userId === assignee.value);
    preview.replaceChildren(el("strong", { text: t("planning.preview") }));
    if (invalid) { preview.append(t("error.invalidDateRange")); return; }
    const periods = new Set(snapshots.map(s=>s.period));
    const scopes = workload.portfolioId ? [workload.portfolioId,null] : [null];
    for (const period of periods) {
      const sample = snapshots.find(s=>s.period === period)!;
      const oldHours = portion(sample, task.startOn ?? null, task.dueOn);
      const newHours = portion(sample, start.value || null, due.value || null);
      if (period !== workload.period && period !== "all" && !oldHours && !newHours) continue;
      preview.append(el("strong", { text: t(`workload.${period}`) }));
      const grid = el("div",{cls:"work-preview"});
      for (const scope of scopes) {
        const snapshot = snapshots.find(s=>s.period === period && s.portfolioId === scope);
        const column = el("div",{attrs:{"data-load-scope":scope ? "portfolio" : "visible"}},
          el("small",{text:t(scope ? "planning.inside" : "planning.visible")}));
        if (!snapshot) column.append(t(loaded ? "planning.unavailable" : "auth.loading"));
        else for (const m of new Set([from,to])) {
          if (!m) continue;
          const member = snapshot.members.find(value=>value.userId === m.userId);
          if (!member) { column.append(t("planning.unavailable")); continue; }
          const before = member.estimatedHours;
          const after = Math.round((before - (from === m ? oldHours : 0) + (to === m ? newHours : 0))*100)/100;
          const weekly = period === "this_week" || period === "next_week";
          const over = weekly && after > member.weeklyCapacityHours;
          column.append(el("div",{cls:over ? "wf-warning" : "",text:m.displayName+"   "+(after < 0 ? t("planning.unavailable") :
            before+" → "+after+unit + (weekly ? " / "+member.weeklyCapacityHours+unit : "") + (over ? " · "+t("planning.over") : ""))}));
        }
        grid.append(column);
      }
      preview.append(grid);
    }
    preview.append(el("small",{text:t("planning.coverage")}));
    preview.append(el("small", { text: t("planning.total") + " · " + hours + unit }));
    if (changed && task.estimateHours == null) preview.append(el("small", { text: t("planning.fixed") }));
  }
  section.oninput = update;
  section.onchange = update;
  section.onsubmit = async e => {
    e.preventDefault();
    if (body.inert || apply.disabled) return;
    busy(true);
    const target = (assignee.value || null) as UserId | null;
    const res = await updateTask(task.id, { expectedVersion: task.version,
      ...(target !== task.assigneeId ? { assigneeId: target, estimateHours: hours } : {}),
      startOn: start.value || null, dueOn: due.value || null });
    busy(false);
    refresh();
    if (res.ok) dialog.close();
    else {
      section.remove();
      status.textContent = t(res.status === 409 || res.status === 403 || res.status === 404
        ? "planning.conflict" : "planning.failed");
    }
  };
  body.append(section);
  update();
  assignee.focus();
  // Load adjacent periods only when someone actually opens a preview.
  const periods = new Set([workload.period,"this_week","next_week","all"] as const);
  const scopes = workload.portfolioId ? [workload.portfolioId,undefined] : [undefined];
  const extras = await Promise.all([...periods].flatMap(period=>scopes.flatMap(portfolioId=>{
    if (period === workload.period && portfolioId === (workload.portfolioId ?? undefined)) return [];
    return [getWorkspaceWorkload(workload.workspaceId, {
      period, portfolioId, asOfDate:workload.asOfDate, allocation:workload.allocation, includeSubtasks:workload.includeSubtasks,
    })];
  })));
  loaded = true;
  if (!section.isConnected || body.inert) return;
  for (const response of extras) if (response.ok) snapshots.push(response.data);
  update();
}
