import { createCopyControl } from "../clipboard.js";
import type { TaskDto } from "@prood/contracts";
import type { TaskPublicId } from "@prood/domain";
import { listProjectTasks } from "../api.js";
import { el } from "../dom.js";
import type { MessageKey } from "../i18n/messages.js";
import { updateTask } from "../task-api.js";
import { isListStateCurrent, type ListViewLocalState, type ReparentDraft, type RunListMutation, type TaskListViewOptions } from "./state.js";

function eligibleParents(tasks: TaskDto[], source: TaskDto): TaskDto[] {
  const children = new Map<TaskPublicId, TaskPublicId[]>();
  for (const task of tasks) {
    if (!task.parentTaskId) continue;
    const siblings = children.get(task.parentTaskId) ?? [];
    siblings.push(task.id);
    children.set(task.parentTaskId, siblings);
  }
  const excluded = new Set([source.id]);
  for (const id of excluded) {
    for (const child of children.get(id) ?? []) excluded.add(child);
  }
  return tasks.filter((t) => !excluded.has(t.id) && t.id !== source.parentTaskId);
}

export interface SiblingMoves {
  up?: () => void;
  down?: () => void;
}

export function createReparentControls(
  container: HTMLElement,
  state: ListViewLocalState,
  opts: TaskListViewOptions,
  runMutation: RunListMutation,
  toggleSelection: ((id: TaskPublicId) => void) | null,
  moves: ReadonlyMap<TaskPublicId, SiblingMoves>,
) {
  const { t } = opts.i18n;
  const current = (draft: ReparentDraft) => isListStateCurrent(state) && state.reparentDraft === draft;
  async function start(task: TaskDto) {
    const draft: ReparentDraft = { task, candidates: null, parentId: "", busy: false, error: "" };
    state.reparentDraft = draft;
    state.rerenderLatest?.();
    // A filtered view may omit the destination or an intermediate ancestor.
    const result = await listProjectTasks(opts.project.id);
    if (!current(draft)) return;
    if (result.ok) draft.candidates = eligibleParents(result.data.tasks, task);
    else draft.error = t((result.messageKey as MessageKey) || "error.generic");
    state.rerenderLatest?.();
  }

  function close(draft: ReparentDraft) {
    if (!current(draft) || draft.busy) return;
    state.reparentDraft = null;
    state.rerenderLatest?.(`[data-list-row-actions="${draft.task.id}"]`);
  }

  function renderDialog(draft: ReparentDraft) {
    const options = draft.candidates ?? [];
    const submit = el("button", {
      type: "submit", cls: "prood-btn-primary", text: t("list.convert"), disabled: draft.busy || !draft.parentId,
    });
    const select = el("select", {
      cls: "prood-select", disabled: draft.busy || !options.length,
      attrs: { "aria-label": t("list.selectParent"), "data-list-parent-select": true },
      on: { change: () => {
        draft.parentId = select.value as TaskPublicId | "";
        submit.disabled = !draft.parentId;
      } },
    }, el("option", { val: "", text: t("list.selectParent") }),
    ...options.map((item) => el("option", { val: item.id, text: item.issueKey ? `${item.title} (${item.issueKey})` : item.title })));
    select.value = draft.parentId;
    const dialog = el("dialog", {
      cls: "prood-shortcuts-dialog", attrs: { "aria-label": t("list.convertSubtask"), "data-list-reparent": draft.task.id },
      on: { cancel: (event) => { event.preventDefault(); close(draft); } },
    }, el("h2", { cls: "prood-view-subtitle", text: t("list.convertSubtask") }),
    el("span", { text: draft.task.title }), el("form", {
      cls: "prood-reparent-form",
      on: { submit: (event) => {
        event.preventDefault();
        const parentId = draft.parentId;
        if (!parentId || draft.busy || !current(draft)) return;
        draft.busy = true;
        draft.error = "";
        state.rerenderLatest?.();
        void runMutation(async () => {
          const result = await updateTask(draft.task.id, { parentTaskId: parentId, expectedVersion: draft.task.version });
          if (!current(draft)) return result;
          draft.busy = false;
          if (!result.ok) {
            draft.error = t((result.messageKey as MessageKey) || "error.generic");
            if (result.status === 409) opts.onRefresh?.();
            return result;
          }
          const byId = new Map(options.map((item) => [item.id, item]));
          let parent = byId.get(parentId);
          while (parent) {
            byId.delete(parent.id);
            state.expandedParents.add(parent.id);
            state.collapsedParents.delete(parent.id);
            state.collapsedGroups.delete(`section:${parent.sectionId ?? "none"}`);
            parent = parent.parentTaskId ? byId.get(parent.parentTaskId) : undefined;
          }
          state.reparentDraft = null;
          await opts.onRefresh?.();
          state.rerenderLatest?.(`[data-task-row="${draft.task.id}"]`);
          return result;
        }, false);
      } },
    }, select,
    draft.error ? el("p", { attrs: { role: "alert" }, text: draft.error }) :
      !options.length ? el("p", { attrs: { role: "status" }, text: t(draft.candidates ? "list.noParents" : "admin.loading") }) : null,
    el("div", { cls: "prood-reparent-actions" },
      el("button", { cls: "prood-btn-secondary", text: t("action.cancel"), disabled: draft.busy, on: { click: () => close(draft) } }),
      submit)));
    container.append(dialog);
    queueMicrotask(() => { if (dialog.isConnected && current(draft)) dialog.showModal(); });
  }

  function changeParent(task: TaskDto, parent: TaskDto | null) {
    if (!isListStateCurrent(state)) return;
    void runMutation(async () => {
      const result = await updateTask(task.id, { parentTaskId: parent?.id ?? null, expectedVersion: task.version });
      if (!isListStateCurrent(state)) return result;
      if (result.ok && parent) {
        state.expandedParents.add(parent.id);
        state.collapsedParents.delete(parent.id);
        state.collapsedGroups.delete(`section:${parent.sectionId ?? "none"}`);
      }
      if (result.ok || result.code === "VERSION_CONFLICT") await opts.onRefresh?.();
      if (result.ok && isListStateCurrent(state)) state.rerenderLatest?.(`[data-task-row="${task.id}"]`);
      return result;
    }, false);
  }

  function beginPaneDrop(task: TaskDto, row: HTMLElement) {
    const root = container.getRootNode() as Document | ShadowRoot;
    const zone = root.querySelector<HTMLElement>("[data-subtask-drop]");
    const parent = opts.tasks.find(item => item.id === zone?.dataset.subtaskDrop);
    if (!zone || !parent || parent.id !== opts.selectedTaskId ||
        !eligibleParents(opts.tasks, task).includes(parent)) return;

    const controller = new AbortController();
    const signal = controller.signal;
    zone.classList.add("is-drop-available");
    const hint = el("div", { cls: "prood-subtask-drop-hint", text: t("list.dropSubtask", { title: parent.title }) });
    zone.closest("[data-task-pane]")?.querySelector(".prood-task-pane-head")?.after(hint);
    function finish() {
      controller.abort();
      zone?.classList.remove("is-drop-available", "is-drop-target");
      hint.remove();
    }
    row.addEventListener("dragend", finish, { signal });
    for (const target of [zone, hint]) {
      target.addEventListener("dragover", event => {
        if (!row.isConnected || !isListStateCurrent(state)) return;
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
        target.classList.add("is-drop-target");
      }, { signal });
      target.addEventListener("dragleave", event => {
        if (!(event.relatedTarget instanceof Node && target.contains(event.relatedTarget))) target.classList.remove("is-drop-target");
      }, { signal });
      target.addEventListener("drop", event => {
        event.preventDefault();
        event.stopPropagation();
        finish();
        if (row.isConnected && zone.isConnected) changeParent(task, parent);
      }, { signal });
    }
  }

  function openMenu(task: TaskDto, x: number, y: number, trigger?: HTMLButtonElement) {
    container.querySelector("[data-list-context-menu]")?.remove();
    const action = el("button", {
      cls: "prood-popover-item", attrs: { role: "menuitem", "data-list-convert": true }, text: t("list.convertSubtask"),
      on: { click: () => { menu.remove(); void start(task); } },
    });
    const siblings = state.searchOpen ? undefined : moves.get(task.id);
    const moveItem = (direction: "up" | "down") => siblings ? el("button", {
      cls: "prood-popover-item",
      attrs: { role: "menuitem", ["data-list-move-" + direction]: task.id },
      text: t(direction === "up" ? "board.card.moveUp" : "board.card.moveDown"),
      disabled: !siblings[direction],
      on: { click: () => { menu.remove(); siblings[direction]?.(); } },
    }) : null;
    const menu = el("div", {
      cls: "prood-reparent-menu", attrs: { popover: "auto", role: "menu", "aria-label": t("list.rowActions"), "data-list-context-menu": task.id },
      on: { toggle: () => {
        if (!menu.matches(":popover-open")) menu.remove();
      } },
    }, toggleSelection ? el("button", {
      cls: "prood-popover-item",
      attrs: { role: "menuitem", "data-list-edit-title": task.id },
      text: t("list.editTitle"),
      on: { click: () => {
        menu.remove();
        container.querySelector<HTMLElement>(`[data-inline-edit-title="${task.id}"]`)?.dispatchEvent(
          new CustomEvent("prood-edit-title"),
        );
      } },
    }) : null, toggleSelection ? action : null, toggleSelection && container.querySelector(`[data-inline-add-subtask="${task.id}"]`) ? el("button", {
      cls: "prood-popover-item", attrs: { role: "menuitem", "data-list-add-child": true },
      text: t("taskPane.addSubtask"), on: { click: () => {
        menu.remove();
        container.querySelector<HTMLElement>(`[data-inline-add-subtask="${task.id}"]`)?.click();
      } },
    }) : null, toggleSelection && task.parentTaskId ? el("button", {
      cls: "prood-popover-item", attrs: { role: "menuitem", "data-list-promote": true },
      text: t("list.promoteTask"), on: { click: () => { menu.remove(); changeParent(task, null); } },
    }) : null,
      toggleSelection ? el("button", {
        cls: "prood-popover-item", attrs: { role: "menuitem", "data-list-select-action": task.id },
        text: state.selectedTaskIds.has(task.id) ? t("list.tools.unselect") : t("list.tools.select"),
        on: { click: () => { menu.remove(); toggleSelection(task.id); } },
      }) : null,
      moveItem("up"), moveItem("down"),
      el("code", {
        id: `id-${task.id}`, cls: "prood-mono", text: task.id,
        attrs: { "data-task-public-id": task.id, title: t("task.col.publicId") },
      }),
      createCopyControl({ targetId: `id-${task.id}`, buttonText: t("action.copyId"), screenReaderSuffix: task.id, copyKind: "id" }),
    );
    container.append(menu);
    // Treat another click on the trigger as a native popover toggle.
    if (trigger) trigger.popoverTargetElement = menu;
    menu.addEventListener("beforetoggle", event => {
      if ((event as ToggleEvent).newState === "closed" && trigger?.popoverTargetElement === menu) {
        trigger.popoverTargetElement = null;
      }
    });
    menu.showPopover();
    menu.style.left = Math.max(0, Math.min(x, window.innerWidth - menu.offsetWidth)) + "px";
    menu.style.top = Math.max(0, Math.min(y, window.innerHeight - menu.offsetHeight)) + "px";
    menu.addEventListener("keydown", event => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        menu.remove();
        container.querySelector<HTMLElement>(`[data-list-row-actions="${task.id}"]`)?.focus();
      } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const buttons = Array.from(menu.querySelectorAll<HTMLButtonElement>("button:enabled"));
        const index = buttons.indexOf(event.target as HTMLButtonElement);
        buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
      }
    });
    menu.querySelector("button")?.focus();
  }
  if (state.reparentDraft) renderDialog(state.reparentDraft);
  return { openMenu, beginPaneDrop, trigger(task: TaskDto) {
    const button = el("button", {
      cls: "prood-icon-btn",
      attrs: { "aria-label": t("list.rowActions"), title: t("list.rowActions"), "aria-haspopup": "menu", "data-list-row-actions": task.id },
      on: { click: event => {
        if (button.popoverTargetElement?.matches(":popover-open")) return;
        event.preventDefault();
        const bounds = button.getBoundingClientRect();
        openMenu(task, bounds.left, bounds.bottom, button);
      } },
    });
    return button;
  } };
}
