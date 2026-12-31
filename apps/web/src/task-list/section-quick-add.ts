import { submissionKey } from "../submission-key.js";
import type { TaskDto } from "@prood/contracts";
import { createTask } from "../api.js";
import { el } from "../dom.js";
import { isImeComposing } from "../ime.js";
import type { MessageKey } from "../i18n/messages.js";
import type { TaskViewGroup } from "../workspace/task-view-model.js";
import { buildRequiredTaskFields } from "./required-fields.js";
import { isListStateCurrent, type ListInsertion, type ListViewLocalState, type SectionSubmission, type TaskListViewOptions } from "./state.js";

export function insertionKey(target: Omit<ListInsertion, "draft">): string {
  // The parent's "+" stays the same draft even if its first child changes.
  const anchor = target.originId === target.parentId ? null : target.beforeId;
  return [target.groupKey, target.originId, target.parentId, anchor].join("/");
}

export function appendSectionQuickAdd(
  tbody: HTMLElement,
  group: TaskViewGroup,
  colSpan: number,
  state: ListViewLocalState,
  opts: TaskListViewOptions,
  insertion: ListInsertion,
  footer: HTMLTableRowElement | null,
  parent?: TaskDto,
): void {
  const { t } = opts.i18n;
  const { parentId, originId } = insertion;
  const active = insertion === state.insertion;
  if (active && !originId && footer) footer.hidden = true;

  const parentRow = parentId ? tbody.querySelector<HTMLElement>(`[data-task-row="${parentId}"]`) : null;
  const indent = `${(Number(parentRow?.dataset.taskDepth ?? 0) + 1) * 1.25}rem`;
  const fields = active && opts.customFields?.some(f => f.required && f.deletedAt === null)
    ? buildRequiredTaskFields(opts, insertion.fields ??= new Map(), "prood-quick")
    : null;

  function close(restoreFocus: boolean) {
    if (state.insertion !== insertion) return;
    state.insertion = null;
    if (!originId && footer) footer.hidden = false;
    formRow.remove();
    if (restoreFocus) {
      const target = originId
        ? tbody.querySelector<HTMLElement>(`[data-task-row="${originId}"]`)
        : footer?.querySelector("button");
      target?.focus({ preventScroll: true });
    }
  }
  const input = el("input", {
    type: "text",
    cls: "prood-input prood-input-compact",
    val: insertion.draft,
    placeholder: t(parentId ? "taskPane.subtaskPlaceholder" : "sections.quickAddPlaceholder"),
    attrs: {
      ...(originId ? { "data-list-insertion": originId }
        : parentId ? { "data-subtask-quick-add": parentId } : { "data-section-quick-add": group.key }),
      ...(parentId ? {
        "data-inline-subtask-input": parentId,
        "aria-label": t("list.addSubtaskTo", { title: parent?.title ?? "" }),
      } : {}),
    },
    on: {
      input: () => { insertion.draft = input.value; },
      paste: (raw) => {
        const event = raw as ClipboardEvent;
        const lines = event.clipboardData?.getData("text/plain").split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);
        if (!lines || lines.length < 2 || input.value.trim() || !isListStateCurrent(state)) return;
        event.preventDefault();
        if (fields && !input.form?.reportValidity()) return;
        for (const title of lines) submit(title);
      },
      keydown: (raw) => {
        const event = raw as KeyboardEvent;
        if (isImeComposing(event)) return;
        if (event.key === "Enter" && event.repeat) {
          event.preventDefault();
          return;
        }
        if (event.key === "Enter" && !input.value.trim()) {
          event.stopPropagation();
          event.preventDefault();
          close(true);
        }
      },
    },
  });
  const formRow = el("tr", { cls: parentId ? "prood-subtask-quick-row prood-inline-quick-add-row" : "prood-section-quick-row prood-inline-quick-add-row" },
    el("td", { attrs: { colspan: colSpan } },
      el("form", {
        cls: "prood-inline-form",
        attrs: parentId ? { "data-inline-subtask-form": parentId } : originId ? {} : { "data-section-quick-add-form": group.key },
        on: {
          keydown: (raw) => {
            const event = raw as KeyboardEvent;
            if (event.key !== "Escape" || isImeComposing(event)) return;
            event.stopPropagation();
            event.preventDefault();
            close(true);
          },
          submit: (event) => {
            event.preventDefault();
            const title = input.value.trim();
            if (!title || !isListStateCurrent(state)) return;
            submit(title);
          },
        },
      }, input, el("button", {
        type: "submit",
        cls: "prood-btn-secondary prood-btn-compact",
        attrs: originId || parentId ? {} : { "data-section-quick-add-submit": group.key },
        text: t(parentId ? "taskPane.addSubtaskSubmit" : "sections.quickAddSubmit"),
      }), el("button", {
        cls: "prood-icon-btn", text: "×", attrs: { "aria-label": t("action.cancel") },
        on: { click: () => close(true) },
      }), fields ? el("div", { cls: "prood-quick-fields" }, ...fields.nodes) : null),
    ),
  );
  if (parentId) formRow.style.setProperty("--prood-child-indent", indent);
  // Keep a stable right neighbor while successive titles are saved in input order.
  let boundary: Element | null = footer;
  if (insertion.beforeId) {
    boundary = tbody.querySelector(`[data-task-row="${insertion.beforeId}"]`) ?? footer;
  } else if (parentRow && !footer) {
    // First child, or a view with no child footer.
    boundary = parentRow.nextElementSibling;
    while (boundary && Number(boundary.getAttribute("data-task-depth")) > Number(parentRow.dataset.taskDepth)) {
      boundary = boundary.nextElementSibling;
    }
  }
  if (active) {
    const closeIfEmpty = () => {
      if (formRow.isConnected && !input.value.trim() && !insertion.fields?.size && !formRow.contains(document.activeElement)) close(false);
    };
    formRow.addEventListener("focusout", () => {
      // Removing an insertion row on mousedown would shift the click target up a row.
      if (document.documentElement.matches(":active")) {
        document.addEventListener("pointerup", () => requestAnimationFrame(closeIfEmpty), { once: true, capture: true });
      } else {
        queueMicrotask(closeIfEmpty);
      }
    });
    tbody.insertBefore(formRow, boundary);
  }

  function submit(title: string) {
    const item: SectionSubmission = {
      key: crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      groupKey: group.key, title, error: "", insertion, customFields: fields?.values(),
    };
    state.sectionSubmissions.add(item);
    insertion.draft = "";
    input.value = "";
    input.focus({ preventScroll: true });
    enqueue(item);
    input.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }

  function renderSubmission(item: SectionSubmission) {
    const row = el("tr", { attrs: { "data-section-submission": item.key } },
      el("td", { attrs: { colspan: colSpan } },
        el("span", { cls: "prood-task-title", text: item.title }),
        el("span", { cls: "prood-badge prood-badge-muted prood-ml-xs", attrs: { role: item.error ? "alert" : "status" },
          text: item.error || t("taskPane.saving") }),
        item.error ? el("button", {
          cls: "prood-btn-secondary prood-btn-compact",
          text: t("dashboard.retry"),
          on: { click: () => enqueue(item) },
        }) : null,
      ),
    );
    if (parentId) row.style.setProperty("--prood-child-indent", indent);
    if (item.row?.parentNode === tbody) item.row.replaceWith(row);
    else tbody.insertBefore(row, formRow.parentNode === tbody ? formRow : boundary);
    item.row = row;
    item.redraw = () => renderSubmission(item);
  }

  function enqueue(item: SectionSubmission) {
    item.error = "";
    renderSubmission(item);
    const save = async () => {
      if (!isListStateCurrent(state)) return;
      const payload = {
        title: item.title, sectionId: insertion.sectionId,
        ...(item.customFields ? { customFields: item.customFields } : {}),
        ...(parentId ? { parentTaskId: parentId } : {}),
        ...(insertion.beforeId ? { insertBeforeTaskId: insertion.beforeId } : {}),
      };
      // Allocate only when the queue dispatches. Identical pasted rows are
      // independent operations, even if an earlier row still awaits retry.
      if (!item.submission) {
        const active = new Set(Array.from(state.sectionSubmissions, row => row.submission?.key));
        let index = 0;
        do {
          item.submission = submissionKey("list-add", [
            opts.currentUserId, opts.project.workspaceId, opts.project.id, payload, index++,
          ]);
        } while (active.has(item.submission.key));
      }
      const result = await createTask(opts.project.id, { ...payload, idempotencyKey: item.submission.key });
      item.submission.settle(result);
      if (!result.ok && (result.code === "REPLAY_EXPIRED" || result.code === "REPLAY_INVALIDATED")) {
        delete item.submission;
      }
      if (!isListStateCurrent(state)) return;
      if (!result.ok) {
        item.error = t((result.messageKey as MessageKey) || "error.generic");
        item.redraw?.();
        return;
      }
      state.sectionSubmissions.delete(item);
      item.row?.remove();
      if (opts.onListTaskSaved) opts.onListTaskSaved(result.data.task);
      else opts.onRefresh?.();
    };
    // Persist in entry order while the input stays available for the next title.
    state.mutationQueue = state.mutationQueue.then(save, save);
  }

  for (const item of state.sectionSubmissions) {
    if (item.groupKey === group.key && item.insertion === insertion) renderSubmission(item);
  }
}
