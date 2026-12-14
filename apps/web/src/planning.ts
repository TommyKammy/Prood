import type { PlanningResponse, RequestForm, WorkloadTaskDto, WorkspaceWorkloadResponse } from "@prood/contracts";
import { DEFAULT_TASK_HOURS, PROJECT_HEALTH_STATUSES, workloadHours, type UserId } from "@prood/domain";
import { apiRequest } from "./api.js";
import { updateTask, listProjectMembers, getWorkspaceWorkload } from "./task-api.js";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";

function modal(title: string, i18n: I18nInstance) {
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
  cls: "prood-input", type, val: value, attrs: { "data-plan-input": key },
});
const area = (key: string, value = "") => el("textarea", {
  cls: "prood-input", val: value, attrs: { rows: 3, maxlength: 4000, "data-plan-input": key },
});

export async function reports(projectId: string, name: string, i18n: I18nInstance, changed?: () => void) {
  const { t } = i18n;
  const { body, status, dialog, busy } = modal(t("planning.reports") + " · " + name, i18n);
  const url = "/api/v1/projects/" + projectId + "/planning";
  async function load(change?: object) {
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
    const keys = ["progress", "concerns", "next"] as const;
    body.replaceChildren();
    if (editor) {
      const { draft, form } = editor;
      const health = el("select", { cls: "prood-select", attrs: { "data-plan-input": "health" } },
        ...PROJECT_HEALTH_STATUSES.map(value => el("option", { val: value, text: t(`project.status.${value}`),
          selected: value === (draft?.health ?? published[0]?.health) })));
      const progress = area("progress", draft?.progress);
      const concerns = area("concerns", draft?.concerns);
      const next = area("next", draft?.next);
      progress.required = true;
      const save = (action: "draft" | "publish") => void load({ action, revision: editor.reportRevision,
        health: health.value, progress: progress.value, concerns: concerns.value, next: next.value });
      body.append(el("details", { attrs: { open: !!draft || !published.length } },
        el("summary", { text: t(draft ? "planning.draftNote" : "planning.reportTitle") }),
        el("form", { on: { submit: e => { e.preventDefault(); save("publish"); } } },
          label(t("projectHeader.status"), health), label(t("planning.progress") + " *", progress),
          label(t("planning.concerns"), concerns), label(t("planning.next"), next),
          el("footer", {}, button(t("planning.draft"), "draft", () => save("draft")),
            button(t("planning.publish"), "publish")))));
      const title = input("name", "text", form?.name);
      title.required = true;
      title.maxLength = 100;
      const description = input("descriptionRequired", "checkbox");
      const due = input("dueRequired", "checkbox");
      description.checked = !!form?.descriptionRequired;
      due.checked = !!form?.dueRequired;
      const configure = (enabled: boolean) => void load({ action: "form", revision: editor.formRevision, enabled,
        name: title.value, descriptionRequired: description.checked, dueRequired: due.checked });
      body.append(el("details", { attrs: { "data-request-config": true } },
        el("summary", { text: t("planning.form") + (form ? " · " + t("planning.enabled") : "") }),
        el("form", { on: { submit: e => { e.preventDefault(); configure(true); } } },
          el("small", { text: t("planning.help") }), label(t("planning.name"), title),
          el("label", {}, description, t("planning.requiredDescription")),
          el("label", {}, due, t("planning.requiredDue")),
          el("footer", {}, form && button(t("planning.remove"), "stop", () => configure(false)),
            button(t("planning.publishForm"), "form")))));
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
          el("p", { text: report[key] || "—" })))));
    });
  }
  await load();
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
  const title = input("title");
  title.required = true;
  title.maxLength = 200;
  const description = area("description");
  const due = input("due", "date");
  const key = Array.from(crypto.getRandomValues(new Uint32Array(4))).map(n => n.toString(16).padStart(8, "0")).join("");
  const fields = el("div");
  select.onchange = () => {
    const config = forms[select.selectedIndex]!;
    description.required = config.descriptionRequired;
    due.required = config.dueRequired;
    fields.replaceChildren(label(t("taskPane.description") + (description.required ? " *" : ""), description),
      label(t("taskPane.dueOn") + (due.required ? " *" : ""), due));
  };
  select.dispatchEvent(new Event("change"));
  const form = el("form", {}, label(t("planning.choose"), select), label(t("planning.title") + " *", title), fields,
    button(t("planning.request"), "request"));
  form.onsubmit = async event => {
    event.preventDefault();
    if (body.inert || !title.value.trim()) return;
    busy(true);
    const res = await apiRequest(url, "POST", { key, token: select.value, title: title.value,
      description: description.value, dueOn: due.value || null });
    busy(false);
    if (res.ok) body.replaceChildren();
    status.textContent = t(res.ok ? "planning.sent" : "planning.failed");
  };
  body.append(form);
  title.focus();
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
    for (const snapshot of snapshots) {
      const oldHours = portion(snapshot, task.startOn ?? null, task.dueOn);
      const newHours = portion(snapshot, start.value || null, due.value || null);
      if (snapshot !== workload && snapshot.period !== "all" && !oldHours && !newHours) continue;
      preview.append(el("strong", { text: t(`workload.${snapshot.period}`) }));
      for (const m of new Set([from, to])) {
        if (!m) continue;
        const member = snapshot.members.find(value => value.userId === m.userId);
        if (!member) continue;
        const before = member.estimatedHours;
        const after = before - (from === m ? oldHours : 0) + (to === m ? newHours : 0);
        preview.append(el("div", { text: m.displayName + "   " + before + " → " + Math.round(after * 100) / 100 + unit }));
      }
    }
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
  const periods = (["this_week", "next_week", "all"] as const).filter(p => p !== workload.period);
  const extras = await Promise.all(periods.map(period => getWorkspaceWorkload(workload.workspaceId, {
    period, asOfDate: workload.asOfDate, allocation: workload.allocation, includeSubtasks: workload.includeSubtasks,
    portfolioId: workload.portfolioId ?? undefined,
  })));
  if (!section.isConnected || body.inert) return;
  for (const response of extras) if (response.ok) snapshots.push(response.data);
  update();
}
