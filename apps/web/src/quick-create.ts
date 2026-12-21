import type { NoteResponse, ProjectDto } from "@prood/contracts";
import type { ProjectId, UserId, WorkspaceId } from "@prood/domain";
import { addDaysToIsoDate, getTaskDueWeekBounds, isValidIsoDate, matchesTaskDueFilter } from "@prood/domain";
import type { MyTasksState } from "./workbench-view.js";
import { apiRequest, createTask } from "./api.js";
import { el, fieldGroup } from "./dom.js";
import { isImeComposing } from "./ime.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import { createNavIcon } from "./nav-icons.js";
import { canWriteProject } from "./project-permissions.js";
import { bindSidebarPopover } from "./sidebar-footer.js";
import type { ProjectSidebarOptions } from "./project-sidebar.js";

export type QuickKind = "task" | "note";

export function renderCreateMenu(opts: ProjectSidebarOptions) {
  const { t } = opts.i18n;
  const workspaceWrite = opts.role === "admin" || opts.role === "member";
  const task = opts.projects.some(canWriteProject);
  if (!opts.onQuickCreate || (!workspaceWrite && !task)) return [];
  const id = "prood-create-menu";
  const button = el("button", {
    cls: opts.sidebarCollapsed ? "prood-sidebar-nav-btn" : "prood-create-btn",
    attrs: {
      "data-quick-create": true, popovertarget: id, "aria-controls": id,
      "aria-expanded": "false", "aria-label": t("quick.create"), title: t("quick.create"),
    },
  }, createNavIcon("plus", 16), !opts.sidebarCollapsed && t("quick.create"));
  const menu = el("div", {
    id, cls: "prood-create-menu",
    attrs: { popover: "auto", role: "group", "aria-label": t("quick.create") },
  });
  for (const kind of ["task", "project", "note"] as const) {
    if ((kind === "task" && !task) || (kind === "project" && !workspaceWrite)) continue;
    menu.append(el("button", {
      cls: "prood-sidebar-nav-btn",
      attrs: { "data-quick-kind": kind, "aria-haspopup": "dialog" },
      on: { click: () => kind === "project" ? opts.onToggleNewProject(true) : opts.onQuickCreate?.(kind) },
    }, createNavIcon(kind === "task" ? "my-tasks" : kind === "project" ? "projects" : "notes"), t(`quick.${kind}`)));
  }
  bindSidebarPopover(button, menu);
  return [button, menu];
}

interface QuickCreateOptions {
  kind: QuickKind;
  host: HTMLElement;
  i18n: I18nInstance;
  workspaceId: WorkspaceId;
  userId: UserId;
  projects: ProjectDto[];
  workspaceWrite: boolean;
  activeProjectId: ProjectId | null;
  assignToMe: boolean;
  dueOn?: string;
  origin?: "home" | "my-tasks" | "inbox" | "calendar";
  sourceHref?: string;
  noticeId?: string;
  myTasks?: Pick<MyTasksState, "due" | "completion"> & { asOfDate: string };
  onReveal?: (id: string) => void;
  onCreated: (projectId: ProjectId | null, id: string) => void;
  onOpen: (projectId: ProjectId | null, id: string) => void;
}

// Mount outside the workspace's render root. A realtime refresh must not
// replace the active field while the user is typing or composing text.
export class QuickCreate {
  private dialog?: HTMLDialogElement;
  private notice?: HTMLElement;
  private timer?: ReturnType<typeof setTimeout>;

  reset(): void {
    this.dialog?.close();
    this.dialog?.remove();
    this.dialog = undefined;
    this.notice?.remove();
    this.notice = undefined;
    clearTimeout(this.timer);
  }

  open(opts: QuickCreateOptions): void {
    const { host, kind, workspaceId, userId, i18n: { t } } = opts;
    const task = kind === "task";
    const projects = opts.projects.filter(canWriteProject);
    const allowWorkspace = !task && opts.workspaceWrite;
    if (this.dialog || (!projects.length && !allowWorkspace)) return;
    this.reset();
    const title = el("input", {
      cls: "prood-input", type: "text", id: "quick-title", required: true,
      attrs: { autofocus: true, maxlength: task ? 500 : 200, "data-quick-title": true },
    });
    const destination = el("select", {
      cls: "prood-select", id: "quick-destination", attrs: { "data-quick-destination": true },
    }, ...projects.map(p => el("option", {
      val: p.id, text: p.name, selected: p.id === opts.activeProjectId,
    })), allowWorkspace && el("option", {
      val: "", text: t("project.visibility.workspace"), selected: !opts.activeProjectId,
    }));
    const due = el("input", { id: "quick-due", type: "date", cls: "prood-input", val: opts.dueOn ?? "" });
    const self = el("input", { type: "checkbox", checked: opts.assignToMe, attrs: { "data-quick-self": true } });
    const mine = task && opts.myTasks;
    const hint = el("p", { cls: "prood-count", attrs: { role: "status", "data-quick-hint": true, hidden: true } });
    const choices = el("div", { cls: "prood-quick-week", attrs: { role: "group", hidden: true } });
    const explain = () => {
      if (!mine) return "";
      if (!self.checked) return t("quick.notAssigned");
      if (mine.completion === "completed" || mine.completion === "completedWeek") return t("quick.incomplete");
      if (!mine.due || (due.value && !isValidIsoDate(due.value)) ||
          matchesTaskDueFilter(due.value || null, mine.asOfDate, mine.due)) return "";
      return t(due.value ? "quick.outsideDue" : "quick.noDueMatch", { filter: t(`filter.due.${mine.due}`) });
    };
    const updateHint = () => {
      hint.textContent = explain();
      hint.hidden = !hint.textContent;
      for (const button of choices.querySelectorAll("button")) {
        button.setAttribute("aria-pressed", String(button.dataset.quickDate === due.value));
      }
    };
    if (mine && (mine.due === "this_week" || mine.due === "next_week")) {
      const { start } = getTaskDueWeekBounds(mine.asOfDate, mine.due);
      const format = new Intl.DateTimeFormat(opts.i18n.getLocale(), { weekday: "short", timeZone: "UTC" });
      choices.hidden = false;
      choices.setAttribute("aria-label", t(`filter.due.${mine.due}`));
      for (let i = 0; i < 7; i++) {
        const value = addDaysToIsoDate(start, i);
        const date = new Date(value + "T00:00:00Z");
        const weekday = format.format(date);
        choices.append(el("button", {
          attrs: { "data-quick-date": value, "aria-label": weekday + " " + value },
          on: { click: () => { due.value = value; updateHint(); } },
        }, el("span", { text: weekday }), date.getUTCMonth() + 1 + "/" + date.getUTCDate()));
      }
    }
    due.oninput = self.onchange = updateHint;
    updateHint();
    const error = el("p", { cls: "prood-auth-feedback", attrs: { role: "alert", hidden: true } });
    const submit = el("button", {
      type: "submit", cls: "prood-btn-primary", text: t("quick.create"), attrs: { "data-quick-submit": true },
    });
    const cancel = el("button", { cls: "prood-btn-secondary", text: t("action.cancel") });
    const close = el("button", { cls: "prood-icon-btn", text: "×", attrs: { "aria-label": t("action.close") } });
    const form = el("form", {},
      fieldGroup(title.id, t(task ? "task.titleLabel" : "quick.noteTitle"), title),
      opts.sourceHref && el("a", { text: t("personal.source"),
        attrs: { href: opts.sourceHref, target: "_blank", rel: "noopener noreferrer", "data-quick-source": true } }),
      fieldGroup(destination.id, t("quick.destination"), destination),
      task && el("div", { cls: "prood-quick-details" },
        fieldGroup(due.id, t("taskPane.dueOn"), due),
        el("label", { cls: "prood-checkbox-row" }, self, t("quick.assignMe"))),
      mine && choices,
      mine && hint,
      error,
      el("div", { cls: "prood-actions" }, cancel, submit),
    );
    const dialog = el("dialog", {
      cls: "prood-project-dialog prood-quick-dialog",
      attrs: { "aria-labelledby": "quick-heading", "data-quick-dialog": kind },
    }, el("div", { cls: "prood-dialog-head" },
      el("h2", { id: "quick-heading", text: t(task ? "action.createTask" : "knowledge.newNote") }), close),
      form);
    this.dialog = dialog;
    let composing = false;
    let lastBody = "";
    let key = "";
    const dismiss = () => {
      dialog.close();
      dialog.remove();
      this.dialog = undefined;
      // Realtime updates can replace the original opener while this modal stays mounted.
      const opener = opts.origin === "calendar" ? `[data-calendar-add="${opts.dueOn}"]`
        : opts.origin === "inbox"
          ? (opts.noticeId ? `[data-inbox-follow="${opts.noticeId}"]` : "[data-inbox-empty-create-task]")
          : opts.origin === "home" ? "[data-home-create-task]"
            : opts.origin === "my-tasks" ? "[data-my-add]" : "[data-quick-create]";
      host.querySelector<HTMLElement>(opener)?.focus({ preventScroll: true });
    };
    close.onclick = cancel.onclick = dismiss;
    dialog.oncancel = event => {
      event.preventDefault();
      if (!submit.disabled) dismiss();
    };
    form.addEventListener("compositionstart", () => { composing = true; });
    form.addEventListener("compositionend", () => { composing = false; });
    dialog.onkeydown = event => {
      event.stopPropagation();
      if (event.key === "Enter" && (composing || isImeComposing(event))) event.preventDefault();
    };
    form.onsubmit = async event => {
      event.preventDefault();
      if (submit.disabled || composing) return;
      const name = title.value.trim();
      if (!name) {
        error.textContent = t("error.validation");
        error.hidden = false;
        title.focus();
        return;
      }
      const projectId = projects.find(p => p.id === destination.value)?.id ?? null;
      if (!projectId && !allowWorkspace) return;
      const signature = JSON.stringify([name, projectId, due.value, self.checked]);
      if (lastBody !== signature) {
        key = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        lastBody = signature;
      }
      const reason = explain();
      const controls = [title, destination, due, self, submit, cancel, close, ...choices.querySelectorAll("button")];
      controls.forEach(control => { control.disabled = true; });
      submit.textContent = t("workspace.creating");
      error.hidden = true;
      const result = task && projectId
        ? await createTask(projectId, {
            title: name, idempotencyKey: key,
          ...(opts.sourceHref && { description: opts.sourceHref }),
            ...(due.value && { dueOn: due.value }),
            ...(self.checked && { assigneeId: userId }),
          })
        : await apiRequest<NoteResponse>(`/api/v1/workspaces/${workspaceId}/notes`, "POST",
            { title: name, projectId }, key);
      if (this.dialog !== dialog || !dialog.isConnected) return;
      if (!result.ok) {
        controls.forEach(control => { control.disabled = false; });
        submit.textContent = t("quick.create");
        const translated = t(result.messageKey as MessageKey);
        error.textContent = translated === result.messageKey ? t("error.generic") : translated;
        error.hidden = false;
        title.focus();
        return;
      }
      const id = "task" in result.data ? result.data.task.id : result.data.note.id;
      dismiss();
      opts.onCreated(projectId, id);
      const notice = el("div", { cls: "prood-quick-notice", attrs: { role: "status", "data-quick-success": kind } },
        el("span", { text: t(task ? "task.created" : "quick.noteCreated") }),
        reason && el("span", { text: reason }),
        reason && self.checked && opts.onReveal && el("button", {
          cls: "prood-btn-secondary prood-btn-compact", text: t("quick.reveal"),
          attrs: { "data-quick-reveal": true },
          on: { click: () => { notice.remove(); opts.onReveal?.(id); } },
        }),
        el("button", { cls: "prood-btn-secondary prood-btn-compact", text: t("action.open"),
          on: { click: () => { notice.remove(); opts.onOpen(projectId, id); } } }),
        el("button", { cls: "prood-icon-btn", text: "×", attrs: { "aria-label": t("action.close") },
          on: { click: () => notice.remove() } }));
      this.notice = notice;
      host.append(notice);
      this.timer = setTimeout(() => { if (!notice.matches(":focus-within, :hover")) notice.remove(); }, 8000);
    };
    host.append(dialog);
    dialog.showModal();
  }
}
