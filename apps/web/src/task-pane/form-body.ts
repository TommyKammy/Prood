import { businessToday } from "../business-clock.js";
import type { TaskDto } from "@prood/contracts";
import { el, fieldGroup } from "../dom.js";
import { renderExtraGroups, type ExtraGroups } from "./extra-groups.js";
import type { TaskPaneOptions } from "./types.js";

interface TaskFormBody extends ExtraGroups {
  opts: Pick<TaskPaneOptions, "onOpenRelated" | "onOpenTask" | "getTasks" | "today">;
  deleted: boolean;
  isEffectivelyComplete: () => boolean;
  description: HTMLElement;
  reactions: HTMLElement;
  priority: HTMLElement | null;
  subtaskForm: HTMLFormElement | null;
}

function parentLink({ task, opts, t }: TaskFormBody) {
  const id = task.parentTaskId;
  if (!id) return null;
  const parent = opts.getTasks?.().find(item => item.id === id);
  return el("button", {
    cls: "prood-parent-crumb",
    attrs: { "data-task-pane-parent-crumb": id, "aria-label": t("taskPane.parentTask") },
    text: parent ? `← ${parent.issueKey ? `${parent.issueKey} ` : ""}${parent.title}` : `← ${id}`,
    on: { click: () => (opts.onOpenRelated ?? opts.onOpenTask)(id) },
  });
}

function renderDueField({ fields, properties, readOnly, fieldsLocked, isEffectivelyComplete, opts, t }: TaskFormBody) {
  const { due, completedAt } = fields;
  const dueField = properties.dateField(
    "due",
    due,
    t("taskPane.dueOn"),
    t("taskPane.clearDue"),
    readOnly,
    fieldsLocked,
  );
  const overdue = el("span", {
    id: "prood-task-pane-overdue",
    cls: "prood-task-pane-overdue",
    attrs: { "aria-hidden": "true", hidden: true },
    text: t("filter.due.overdue"),
  });
  dueField.querySelector("label")?.append(overdue);
  const syncDue = () => {
    const today = opts.today?.() ?? businessToday();
    const isOverdue = Boolean(due.value && due.value < today && !isEffectivelyComplete());
    dueField.dataset.overdue = String(isOverdue);
    overdue.hidden = !isOverdue;
    if (isOverdue) {
      overdue.textContent = t("taskPane.quick.overdue", {
        days: Math.round((Date.parse(today) - Date.parse(due.value)) / 86400000),
      });
      due.setAttribute("aria-describedby", overdue.id);
    } else {
      due.removeAttribute("aria-describedby");
    }
  };
  for (const control of [due, completedAt]) {
    control.addEventListener("input", syncDue);
    control.addEventListener("change", syncDue);
  }

  return { dueField, syncDue };
}

// Replace only the form. The header, timeline and comment draft have separate lifetimes.
export function renderTaskFormBody(input: TaskFormBody) {
  const { task, formBody, fields, canWrite, deleted, description, subtaskForm, reactions, priority, t } = input;
  const { dueField, syncDue } = renderDueField(input);
  const quickLinks = el("div", { attrs: { "data-quick-links": true } });
  const subtaskList = el("div", {
    cls: "prood-task-pane-subtasks",
    attrs: { "data-task-pane-subtasks": true },
  });
  const formNodes: Array<Node | null> = [
    deleted && canWrite
      ? el("p", {
          cls: "prood-notice",
          attrs: { "data-task-pane-readonly": true },
          text: t("taskPane.deleted"),
        })
      : null,
    canWrite
      ? null
      : el("p", {
          cls: "prood-notice",
          attrs: { "data-task-pane-viewer": true },
          text: t("taskPane.viewerNotice"),
        }),
    el("div", { attrs: { "data-task-pane-banners": true } }),
    parentLink(input),
    task.triageState !== "none"
      ? el("span", {
          cls: "prood-triage-badge",
          attrs: { "data-task-pane-triage-badge": task.triageState },
          text: t(`devFlow.triage.state.${task.triageState}`),
        })
      : null,
    el("div", {
      attrs: { "data-task-pane-ai-summary-host": true, hidden: true },
    }),
    el(
      "div",
      {
        cls: "prood-pane-properties",
        attrs: { "data-task-pane-primary-grid": "true" },
      },
      fieldGroup(
        "prood-task-pane-assignee",
        t("taskPane.assignee"),
        fields.assignee,
      ),
      dueField,
      priority,
    ),
    el("div", { attrs: { "data-quick-alerts": true } }),
    description,
    el("section", {
      cls: "prood-task-pane-section prood-inline-subtasks",
      attrs: { "data-subtask-drop": subtaskForm ? task.id : undefined, "aria-label": t("taskPane.subtasks") },
    },
      el("div", { cls: "prood-subtask-heading" },
        el("h2", { cls: "prood-view-subtitle", text: t("taskPane.subtasks") }),
        subtaskForm ? el("button", {
          type: "button", cls: "prood-icon-btn", text: "＋",
          attrs: { "aria-label": t("taskPane.addSubtask"), "data-subtask-add": true },
          on: { click: () => subtaskForm.querySelector<HTMLInputElement>("[data-task-pane-subtask-title]")?.focus() },
        }) : null,
      ),
      subtaskList, subtaskForm,
    ),
    el("div", { cls: "prood-task-social" },
      reactions,
      el("div", {
        cls: "prood-pane-followers",
        attrs: {
          "data-task-pane-followers": true,
          role: "region",
          "aria-label": t("taskPane.followers"),
        },
      }),
    ),
    quickLinks,
    renderExtraGroups(input),
  ];
  formBody.replaceChildren(...formNodes.filter((node): node is Node => node !== null));

  // Autosave retains the form, including the active editor and its selection.
  let source: HTMLAnchorElement | undefined;
  const syncDisplay = (saved: TaskDto) => {
    syncDue();
    const text = saved.description;
    if (typeof location === "undefined" || !text?.startsWith(location.origin + "/?workspace=")) {
      source?.remove();
      source = undefined;
      return;
    }
    // A task created from the inbox may have notes after the original URL.
    const href = text.split(/\s/, 1)[0]!;
    if (!source) {
      source = el("a", {
        text: t("personal.source"),
        attrs: { target: "_blank", rel: "noopener noreferrer", "data-task-source": true },
      });
      quickLinks.after(source);
    }
    if (source.getAttribute("href") !== href) source.href = href;
  };
  syncDisplay(task);
  return syncDisplay;
}
