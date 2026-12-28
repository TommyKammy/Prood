import { taskReorderPreconditions } from "@prood/domain";
import { columnMove } from "../workspace/board-columns.js";
import type { TaskDto } from "@prood/contracts";
import { type SectionId, type StatusId, type TaskPublicId } from "@prood/domain";
import { reorderTask, updateTask } from "../task-api.js";
import { type BoardContext } from "./context.js";
import { computeBoardReorder, computeBoardDropNeighbors, compareBoardTasks, type BoardNeighbors } from "./model.js";
import { type BoardActions } from "./actions.js";

export function createBoardMoves(ctx: BoardContext, actions: BoardActions, renderColumns: () => void) {
  const { opts, project, t, canWrite, sectionsBlocked, view, fieldForColumn, filtered, boardTasks,
    children, canMove, boardState, completion, isCurrentBoardProject, viewKey, destinations, groupSelect
    } = ctx;
  const { runMutation, applyTask, showError } = actions;

  function statusColumnTasksFor(statusId: StatusId | null): TaskDto[] {
    const statusIds = new Set<string>(project.statuses.map((s) => s.id));
    return boardTasks
      .filter((task) =>
        statusId === null
          ? task.statusId === null || !statusIds.has(task.statusId)
          : task.statusId === statusId,
      )
      .sort(compareBoardTasks);
  }

  function sectionColumnTasksFor(sectionId: SectionId | null): TaskDto[] {
    const sectionIds = new Set<string>(view.sections.map((s) => s.id));
    return boardTasks
      .filter((task) =>
        sectionId === null
          ? task.sectionId === null || !sectionIds.has(task.sectionId)
          : task.sectionId === sectionId,
      )
      .sort(compareBoardTasks);
  }

  function reorder(source: TaskDto, placement: Parameters<typeof reorderTask>[1]) {
    return reorderTask(source.id, {
      ...placement,
      ...taskReorderPreconditions(source,
        boardTasks.find(row => row.id === placement.beforeTaskId),
        boardTasks.find(row => row.id === placement.afterTaskId)),
    });
  }

  function moveWithinColumn(
    task: TaskDto,
    direction: "up" | "down",
    groupSectionId: SectionId | null,
    scopeTasks?: readonly TaskDto[],
  ): void {
    if (!canMove || (view.grouping.axis === "section" && sectionsBlocked)) return;
    const colTasks =
      scopeTasks ??
      (view.grouping.axis === "section"
        ? sectionColumnTasksFor(groupSectionId)
        : statusColumnTasksFor(task.statusId));
    const neighbors = computeBoardReorder(colTasks, task.id, direction);
    if (!neighbors) return;
    void runMutation(() =>
      reorder(task, {
        beforeTaskId: neighbors.beforeTaskId,
        afterTaskId: neighbors.afterTaskId,
        ...(view.grouping.axis === "section"
          ? { sectionId: groupSectionId }
          : {}),
      }),
    );
  }

  function moveToStatus(
    task: TaskDto,
    statusId: StatusId | null,
    dropIndex: BoardNeighbors | null,
  ): void {
    void runMutation(async () => {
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
      const reordered = await reorder(patched.data.task, dropIndex);
      if (!reordered.ok && isCurrentBoardProject()) {
        renderColumns();
        opts.onRefresh();
      }
      return reordered;
    });
  }

  function moveToSection(
    task: TaskDto,
    sectionId: SectionId | null,
    dropIndex: BoardNeighbors | null,
  ): void {
    void runMutation(() =>
      reorder(task, {
        beforeTaskId: dropIndex?.beforeTaskId ?? null,
        afterTaskId: dropIndex?.afterTaskId ?? null,
        sectionId,
      }),
    );
  }

  // A filtered board can contain parents displayed solely for matching children.
  // Never treat those parents as draggable search results.
  const matches = new Set(opts.tasks.map(task => task.id));
  const canChangeColumn = (task: TaskDto) => canWrite && !view.grouping.unavailable &&
    view.grouping.axis !== "due" && view.grouping.axis !== "none" &&
    !(view.grouping.axis === "section" && sectionsBlocked) &&
    !(view.grouping.axis === "completion" && task.approvalStatus === "pending") &&
    (!filtered || matches.has(task.id));
  const valueColumns = () => view.grouping.axis === "completion" || view.grouping.axis === "assignee" ||
    view.grouping.axis === "custom_field" || view.activeSubGroupBy !== "none" || filtered;
  const draggableCard = (task: TaskDto) => canChangeColumn(task) &&
    !(filtered && (view.grouping.axis === "status" || view.grouping.axis === "section"));

  function changeColumn(task: TaskDto, from: string, to: string, returnFocus?: HTMLElement): void {
    if (boardState.latestBoardElement !== view.boardEl || !canChangeColumn(task) || !destinations.has(to) || from === to || boardState.busy) return;
    if (opts.hasUnsavedTask?.(task.id)) return showError(t("taskPane.unsavedBlocked"));
    const move = columnMove(task, view.grouping.axis, from, to, fieldForColumn());
    if (move === "required") return showError(t("board.cf.requiredDropBlocked"));
    const save = move
      ? () => opts.feedback
        ? opts.feedback.move(task, move.patch, move.undo)
        : updateTask(task.id, { ...move.patch, expectedVersion: task.version })
      : view.grouping.axis === "completion" && completion(task).completed !== (to === "completed")
        ? completion(task).toggle : null;
    if (!save) return;
    const sourceAxis = groupSelect.value;
    const previousAction = filtered && returnFocus ? document.querySelector("[data-completion-action]") : null;
    void runMutation(save).then(() => {
      if (!returnFocus || !isCurrentBoardProject()) return;
      // Do not steal focus if the user continued working while the save ran.
      const live = boardState.latestBoardElement;
      if (!live?.isConnected || live.dataset.boardView !== viewKey ||
          live.querySelector<HTMLSelectElement>("[data-board-group-by]")?.value !== sourceAxis) return;
      // A shell redraw can restore focus to a new instance of the same
      // task/column/row trigger while the move request is still pending.
      const active = document.activeElement;
      const restored = !returnFocus.isConnected && !!returnFocus.id &&
        active?.id === returnFocus.id && live.contains(active);
      if (active !== document.body && active !== returnFocus && !restored) return;
      const destination = live.querySelector<HTMLElement>(
        `[data-board-column="${to}"] [data-board-card-menu="${task.id}"]`);
      const undo = filtered ? document.querySelector<HTMLElement>("[data-completion-action]") : null;
      const nextAction = undo !== previousAction ? undo : null;
      (nextAction ?? destination ?? live.querySelector<HTMLElement>("[data-board-group-by]"))?.focus();
    });
  }

  function bindValueDrop(column: HTMLElement, key: string): void {
    if (!canWrite || view.grouping.unavailable || view.grouping.axis === "due" || view.grouping.axis === "none") return;
    column.addEventListener("dragover", event => {
      if (!view.drag || key === view.drag.key) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      column.classList.add("is-drop-target");
    });
    column.addEventListener("dragleave", event => {
      if (!(event.relatedTarget instanceof Node && column.contains(event.relatedTarget))) {
        column.classList.remove("is-drop-target");
      }
    });
    column.addEventListener("drop", event => {
      column.classList.remove("is-drop-target");
      if (!view.drag) return;
      const { task, key: from } = view.drag;
      view.drag = null;
      event.preventDefault();
      changeColumn(task, from, key);
    });
  }

  function bindColumnDrop(
    columnEl: HTMLElement,
    columnTasks: TaskDto[],
    targetStatusId: StatusId | null,
    targetSectionId: SectionId | null,
  ): void {
    if (!canMove) return;
    columnEl.addEventListener("dragover", (event) => {
      if (!view.drag || (view.drag.key === columnEl.dataset.boardColumn && view.drag.row &&
          (event.target as Element).closest("[data-board-subgroup]") !== view.drag.row)) return;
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
      if (!view.drag) return;
      const { task: dragged, key: from, row, tasks } = view.drag;
      view.drag = null;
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
      const sameColumn = from === columnEl.dataset.boardColumn;
      if (opts.hasUnsavedTask?.(dragged.id)) return showError(t("taskPane.unsavedBlocked"));
      if (!sameColumn && view.activeSubGroupBy !== "none") {
        changeColumn(dragged, from, targetSectionId ?? targetStatusId ?? "none");
        return;
      }
      if (sameColumn && row && (event.target as Element).closest("[data-board-subgroup]") !== row) return;
      if (targetId === dragged.id) return;
      const neighbors = computeBoardDropNeighbors(
        sameColumn ? tasks : columnTasks,
        dragged.id,
        targetId,
        position,
      );
      if (!neighbors) return;

      if (view.grouping.axis === "section") {
        if (
          dragged.sectionId === targetSectionId &&
          neighbors.beforeTaskId === null &&
          neighbors.afterTaskId === null
        ) {
          return;
        }
        moveToSection(dragged, targetSectionId, neighbors);
      } else if (dragged.statusId === targetStatusId) {
        if (
          neighbors.beforeTaskId === null &&
          neighbors.afterTaskId === null
        ) {
          return;
        }
        void runMutation(() => reorder(dragged, neighbors));
      } else {
        moveToStatus(dragged, targetStatusId, neighbors);
      }
    });
  }

  return {
    moveWithinColumn, moveToStatus, moveToSection, changeColumn, canChangeColumn,
    valueColumns, draggableCard, bindValueDrop, bindColumnDrop,
  };
}

export type BoardMoves = ReturnType<typeof createBoardMoves>;
