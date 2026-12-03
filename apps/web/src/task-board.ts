import type { ProjectDto, TaskDto } from "@prood/contracts";
import type { StatusId, TaskPublicId } from "@prood/domain";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";
import { isImeComposing } from "./ime.js";
import { getTask, reorderTask, updateTask } from "./task-api.js";

export interface BoardViewOptions {
  project: ProjectDto;
  tasks: TaskDto[];
  i18n: I18nInstance;
  loadError?: string;
  selectedTaskId: TaskPublicId | null;
  onSelectTask: (taskId: TaskPublicId) => void;
  onRefresh: () => void;
}

export interface BoardColumn {
  statusId: StatusId | null;
  tasks: TaskDto[];
}

export interface BoardNeighbors {
  beforeTaskId: TaskPublicId | null;
  afterTaskId: TaskPublicId | null;
}

function compareBoardTasks(a: TaskDto, b: TaskDto): number {
  if (a.sortOrder !== b.sortOrder) {
    return a.sortOrder < b.sortOrder ? -1 : 1;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Groups tasks into position-ordered status columns plus an optional no-status column. */
export function groupBoardColumns(
  project: ProjectDto,
  tasks: readonly TaskDto[],
): BoardColumn[] {
  const statusIds = new Set<string>(project.statuses.map((status) => status.id));
  const sorted = [...tasks].sort(compareBoardTasks);
  const columns: BoardColumn[] = [...project.statuses]
    .sort((a, b) => a.position - b.position)
    .map((status) => ({
      statusId: status.id,
      tasks: sorted.filter((task) => task.statusId === status.id),
    }));
  const orphaned = sorted.filter(
    (task) => task.statusId === null || !statusIds.has(task.statusId),
  );
  if (orphaned.length > 0) {
    columns.push({ statusId: null, tasks: orphaned });
  }
  return columns;
}

/**
 * Computes the reorder neighbors for an accessible up/down move inside one
 * status column. `beforeTaskId` is the preceding sibling and `afterTaskId` the
 * following sibling in shared `sort_order` space.
 */
export function computeBoardReorder(
  columnTasks: readonly TaskDto[],
  taskId: TaskPublicId,
  direction: "up" | "down",
): BoardNeighbors | null {
  const index = columnTasks.findIndex((task) => task.id === taskId);
  if (index < 0) return null;
  if (direction === "up") {
    if (index === 0) return null;
    return {
      beforeTaskId: index > 1 ? columnTasks[index - 2]!.id : null,
      afterTaskId: columnTasks[index - 1]!.id,
    };
  }
  if (index >= columnTasks.length - 1) return null;
  return {
    beforeTaskId: columnTasks[index + 1]!.id,
    afterTaskId:
      index + 2 < columnTasks.length ? columnTasks[index + 2]!.id : null,
  };
}

/**
 * Computes insertion neighbors for a drop onto a target card (before/after) or
 * the end of a column. The dragged task is removed from the sibling list first
 * so same-column moves use the post-removal index.
 */
export function computeBoardDropNeighbors(
  columnTasks: readonly TaskDto[],
  draggedTaskId: TaskPublicId,
  targetTaskId: TaskPublicId | null,
  position: "before" | "after" | "end",
): BoardNeighbors | null {
  const siblings = columnTasks.filter((task) => task.id !== draggedTaskId);
  let insertAt = siblings.length;
  if (position !== "end") {
    const targetIndex = siblings.findIndex((task) => task.id === targetTaskId);
    if (targetIndex < 0) return null;
    insertAt = position === "before" ? targetIndex : targetIndex + 1;
  }
  return {
    beforeTaskId: insertAt > 0 ? siblings[insertAt - 1]!.id : null,
    afterTaskId: insertAt < siblings.length ? siblings[insertAt]!.id : null,
  };
}

function approvalBadge(
  task: TaskDto,
  t: I18nInstance["t"],
): HTMLElement | null {
  const status = task.approvalStatus;
  if (!status || status === "cancelled") return null;
  const key =
    status === "pending"
      ? "approval.badge.pending"
      : status === "approved"
        ? "approval.badge.approved"
        : status === "expired"
          ? "approval.badge.expired"
          : "approval.badge.rejected";
  return el("span", {
    cls: `prood-approval-badge is-${status}`,
    attrs: { "data-approval-badge": status },
    text: t(key),
  });
}

export function renderBoardView(opts: BoardViewOptions): HTMLElement {
  const { project, i18n } = opts;
  const { t, formatTaskCount } = i18n;
  const canWrite = project.myRole !== "viewer";
  let boardTasks = opts.tasks
    .filter((task) => task.parentTaskId === null)
    .sort(compareBoardTasks);
  let dragTaskId: TaskPublicId | null = null;
  let busy = false;

  const conflictText = el("span");
  const conflict = el(
    "div",
    {
      cls: "prood-auth-feedback",
      attrs: { role: "alert", "data-board-conflict": true },
    },
    conflictText,
  );
  conflict.hidden = true;
  const error = el("p", {
    cls: "prood-auth-feedback",
    attrs: { role: "alert", "data-board-error": true },
  });
  error.hidden = true;

  const columnsWrap = el("div", { cls: "prood-board-columns" });

  const applyTask = (task: TaskDto) => {
    if (task.parentTaskId !== null) return;
    const index = boardTasks.findIndex((item) => item.id === task.id);
    if (index >= 0) boardTasks[index] = task;
    else boardTasks.push(task);
    boardTasks.sort(compareBoardTasks);
  };

  const showError = (message: string) => {
    error.textContent = message;
    error.hidden = false;
  };

  async function refreshConflictCard(taskId: TaskPublicId): Promise<void> {
    const res = await getTask(taskId);
    if (res.ok) {
      applyTask(res.data.task);
      renderColumns();
    }
  }

  async function runMutation(
    taskId: TaskPublicId,
    action: () => Promise<
      { ok: true; data: { task: TaskDto } } | { ok: false; code: string; messageKey: string; currentVersion?: number }
    >,
  ): Promise<void> {
    if (busy || !canWrite) return;
    busy = true;
    try {
      const res = await action();
      if (res.ok) {
        error.hidden = true;
        conflict.hidden = true;
        applyTask(res.data.task);
        renderColumns();
        opts.onRefresh();
      } else if (res.code === "VERSION_CONFLICT") {
        conflictText.textContent = t("board.conflict");
        conflict.hidden = false;
        void refreshConflictCard(taskId);
      } else {
        showError(t("error.generic"));
      }
    } finally {
      busy = false;
    }
  }

  function columnTasksFor(statusId: StatusId | null): TaskDto[] {
    const statusIds = new Set<string>(project.statuses.map((s) => s.id));
    return boardTasks
      .filter((task) =>
        statusId === null
          ? task.statusId === null || !statusIds.has(task.statusId)
          : task.statusId === statusId,
      )
      .sort(compareBoardTasks);
  }

  function moveWithinColumn(
    taskId: TaskPublicId,
    statusId: StatusId | null,
    direction: "up" | "down",
  ): void {
    const neighbors = computeBoardReorder(
      columnTasksFor(statusId),
      taskId,
      direction,
    );
    if (!neighbors) return;
    void runMutation(taskId, () =>
      reorderTask(taskId, {
        beforeTaskId: neighbors.beforeTaskId,
        afterTaskId: neighbors.afterTaskId,
      }),
    );
  }

  function moveToStatus(
    task: TaskDto,
    statusId: StatusId | null,
    dropIndex: BoardNeighbors | null,
  ): void {
    void runMutation(task.id, async () => {
      const patched = await updateTask(task.id, {
        statusId,
        expectedVersion: task.version,
      });
      if (!patched.ok) return patched;
      applyTask(patched.data.task);
      if (
        !dropIndex ||
        (dropIndex.beforeTaskId === null && dropIndex.afterTaskId === null)
      ) {
        return patched;
      }
      return reorderTask(task.id, dropIndex);
    });
  }

  function card(task: TaskDto, columnTasks: TaskDto[]): HTMLElement {
    const index = columnTasks.findIndex((item) => item.id === task.id);
    const cardEl = el(
      "article",
      {
        cls:
          opts.selectedTaskId === task.id
            ? "prood-board-card is-selected"
            : "prood-board-card",
        attrs: {
          "data-board-card": task.id,
          tabindex: 0,
          role: "button",
          "aria-label": t("board.card.open", { title: task.title }),
          draggable: canWrite ? "true" : null,
        },
      },
      el(
        "div",
        { cls: "prood-board-card-head" },
        task.issueKey
          ? el("code", { cls: "prood-key-badge", text: task.issueKey })
          : null,
        el("code", { cls: "prood-mono", text: task.id }),
      ),
      el("p", { cls: "prood-board-card-title", text: task.title }),
      approvalBadge(task, t),
      el(
        "div",
        { cls: "prood-board-card-meta" },
        el("span", {
          text: task.assigneeDisplayName ?? task.assigneeId ?? t("taskPane.unassigned"),
        }),
        task.dueOn ? el("span", { text: task.dueOn }) : null,
      ),
      canWrite
        ? el(
            "div",
            { cls: "prood-board-card-actions" },
            el("button", {
              cls: "prood-btn-secondary prood-btn-compact",
              attrs: {
                "data-board-move-up": task.id,
                "aria-label": t("board.card.moveUp"),
              },
              disabled: index <= 0,
              text: "↑",
              on: { click: () => moveWithinColumn(task.id, task.statusId, "up") },
            }),
            el("button", {
              cls: "prood-btn-secondary prood-btn-compact",
              attrs: {
                "data-board-move-down": task.id,
                "aria-label": t("board.card.moveDown"),
              },
              disabled: index < 0 || index >= columnTasks.length - 1,
              text: "↓",
              on: { click: () => moveWithinColumn(task.id, task.statusId, "down") },
            }),
            el(
              "select",
              {
                cls: "prood-select prood-select-compact",
                attrs: {
                  "data-board-move-status": task.id,
                  "aria-label": t("board.card.moveStatus"),
                },
                on: {
                  change: (event) => {
                    const value = (event.target as HTMLSelectElement).value;
                    moveToStatus(
                      task,
                      value === "none" ? null : (value as StatusId),
                      null,
                    );
                  },
                },
              },
              el("option", {
                val: "none",
                text: t("taskPane.statusNone"),
                selected: task.statusId === null,
              }),
              ...project.statuses.map((status) =>
                el("option", {
                  val: status.id,
                  text: status.name,
                  selected: task.statusId === status.id,
                }),
              ),
            ),
          )
        : null,
    );

    cardEl.addEventListener("click", (event) => {
      const target = event.target as Element | null;
      if (target?.closest("button, select, input, a")) return;
      opts.onSelectTask(task.id);
    });
    cardEl.addEventListener("keydown", (event) => {
      if (isImeComposing(event) || event.target !== cardEl) return;
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        opts.onSelectTask(task.id);
      }
    });
    if (canWrite) {
      cardEl.addEventListener("dragstart", (event) => {
        dragTaskId = task.id;
        event.dataTransfer?.setData("text/plain", task.id);
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
        cardEl.classList.add("is-dragging");
      });
      cardEl.addEventListener("dragend", () => {
        dragTaskId = null;
        cardEl.classList.remove("is-dragging");
      });
    }
    return cardEl;
  }

  function renderColumns(): void {
    const columns = groupBoardColumns(project, boardTasks);
    const next = columns.map((column) => {
      const columnTasks = column.tasks;
      const statusName =
        column.statusId === null
          ? t("board.column.noStatus")
          : (project.statuses.find((status) => status.id === column.statusId)?.name ??
            t("board.column.noStatus"));
      const cardsWrap = el("div", { cls: "prood-board-cards" });
      if (columnTasks.length === 0) {
        cardsWrap.appendChild(el("p", { cls: "prood-count", text: t("board.empty") }));
      } else {
        for (const task of columnTasks) {
          cardsWrap.appendChild(card(task, columnTasks));
        }
      }
      const columnEl = el(
        "section",
        {
          cls: "prood-board-column",
          attrs: { "data-board-column": column.statusId ?? "none" },
        },
        el(
          "header",
          { cls: "prood-board-column-head" },
          el("h2", { cls: "prood-view-subtitle", text: statusName }),
          el("span", {
            cls: "prood-badge",
            text: formatTaskCount(columnTasks.length),
          }),
        ),
        cardsWrap,
      );
      if (canWrite) {
        columnEl.addEventListener("dragover", (event) => {
          if (!dragTaskId) return;
          event.preventDefault();
          if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
          columnEl.classList.add("is-drop-target");
        });
        columnEl.addEventListener("dragleave", (event) => {
          if (event.target === columnEl) {
            columnEl.classList.remove("is-drop-target");
          }
        });
        columnEl.addEventListener("drop", (event) => {
          event.preventDefault();
          columnEl.classList.remove("is-drop-target");
          const draggedId =
            dragTaskId ?? (event.dataTransfer?.getData("text/plain") as TaskPublicId);
          dragTaskId = null;
          const dragged = boardTasks.find((item) => item.id === draggedId);
          if (!dragged) return;
          const targetCard = (event.target as Element | null)?.closest(
            "[data-board-card]",
          );
          const targetId =
            targetCard instanceof HTMLElement
              ? (targetCard.getAttribute("data-board-card") as TaskPublicId)
              : null;
          const rect = targetCard?.getBoundingClientRect();
          const position =
            targetId === null || !rect
              ? "end"
              : event.clientY < rect.top + rect.height / 2
                ? "before"
                : "after";
          if (targetId === dragged.id) return;
          const neighbors = computeBoardDropNeighbors(
            columnTasks,
            dragged.id,
            targetId,
            position,
          );
          if (!neighbors) return;
          if (dragged.statusId === column.statusId) {
            if (
              neighbors.beforeTaskId === null &&
              neighbors.afterTaskId === null
            ) {
              return;
            }
            void runMutation(dragged.id, () => reorderTask(dragged.id, neighbors));
          } else {
            moveToStatus(dragged, column.statusId, neighbors);
          }
        });
      }
      return columnEl;
    });
    columnsWrap.replaceChildren(...next);
  }

  if (canWrite) {
    conflict.append(
      el("button", {
        cls: "prood-btn-secondary prood-btn-compact",
        attrs: { "data-board-reload": true },
        text: t("taskPane.reloadLatest"),
        on: { click: () => opts.onRefresh() },
      }),
    );
  }

  if (opts.loadError) {
    return el(
      "section",
      { cls: "prood-panel prood-board", attrs: { "aria-label": project.name } },
      el(
        "div",
        { cls: "prood-view-header" },
        el("h1", { cls: "prood-view-title", text: project.name }),
      ),
      el("p", {
        cls: "prood-auth-feedback",
        attrs: { role: "alert", "data-task-load-error": true },
        text: opts.loadError,
      }),
    );
  }

  renderColumns();

  return el(
    "section",
    { cls: "prood-panel prood-board", attrs: { "aria-label": project.name } },
    el(
      "div",
      { cls: "prood-view-header" },
      el("h1", { cls: "prood-view-title", text: project.name }),
      el("p", {
        cls: "prood-count",
        attrs: { "data-task-count": String(boardTasks.length) },
        text: formatTaskCount(boardTasks.length),
      }),
    ),
    el("p", {
      cls: "prood-notice",
      text: canWrite ? t("board.dragHint") : t("board.readOnly"),
    }),
    conflict,
    error,
    columnsWrap,
  );
}
