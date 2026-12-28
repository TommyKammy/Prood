import { taskReorderPreconditions } from "@prood/domain";
import type { TaskDto } from "@prood/contracts";
import type { TaskPublicId } from "@prood/domain";
import { holdRender } from "../render-session.js";
import { reorderTask } from "../task-api.js";
import { computeListDropNeighbors, type normalizeViewLayout, type TaskViewGroup } from "../workspace/task-view-model.js";
import type { SiblingMoves } from "./reparent.js";
import { isListStateCurrent, type ListMove, type ListViewLocalState, type RunListMutation, type TaskListViewOptions } from "./state.js";

// Index once per sorted group. Rows and drop targets share the same sibling order.
export function indexScope(items: readonly TaskDto[]) {
  const siblings = new Map<TaskPublicId | null, TaskDto[]>();
  const positions = new Map<TaskPublicId, number>();
  for (const item of items) {
    const list = siblings.get(item.parentTaskId) ?? [];
    positions.set(item.id, list.length);
    list.push(item);
    siblings.set(item.parentTaskId, list);
  }
  return { siblings, positions };
}
export type RowScope = ReturnType<typeof indexScope>;

type Layout = ReturnType<typeof normalizeViewLayout>;

export function resolveRowDrop(
  draggedTask: TaskDto, task: TaskDto, position: "before" | "after",
  scope: RowScope, layout: Pick<Layout, "groupBy" | "subGroupBy">, group: Pick<TaskViewGroup, "sectionId">,
  tasksById: ReadonlyMap<TaskPublicId, TaskDto>, subtreeEnds: ReadonlyMap<TaskPublicId, TaskPublicId>,
) {
  if (draggedTask.id === task.id) return null;
  if (
    ((layout.groupBy !== "section" && layout.groupBy !== "none") ||
      (layout.subGroupBy !== undefined && layout.subGroupBy !== "none")) &&
    !scope.positions.has(draggedTask.id)
  ) return null;
  let effectiveTarget: TaskDto = task;
  let effectivePosition: "before" | "after" = position;
  if (
    draggedTask.parentTaskId === null &&
    effectiveTarget.parentTaskId !== null
  ) {
    let cur: TaskDto | undefined = effectiveTarget;
    const seen = new Set<TaskPublicId>();
    while (cur && cur.parentTaskId !== null && !seen.has(cur.id)) {
      seen.add(cur.id);
      cur = tasksById.get(cur.parentTaskId);
    }
    if (!cur || cur.parentTaskId !== null) return null;
    effectiveTarget = cur;
    effectivePosition = "after";
  }
  if (
    effectiveTarget.parentTaskId !== draggedTask.parentTaskId ||
    effectiveTarget.id === draggedTask.id
  ) {
    return null;
  }
  const dropScope = scope.siblings.get(draggedTask.parentTaskId) ?? [];
  const neighbors = computeListDropNeighbors(
    dropScope,
    draggedTask.id,
    effectiveTarget.id,
    effectivePosition,
  );
  if (!neighbors) return null;
  const sectionUpdate =
    layout.groupBy === "section" &&
    draggedTask.sectionId !== group.sectionId
      ? { sectionId: group.sectionId }
      : {};
  // The drop line follows the last real descendant, never a composer or footer.
  const markerId = effectivePosition === "after"
    ? subtreeEnds.get(effectiveTarget.id) ?? effectiveTarget.id
    : effectiveTarget.id;
  return { markerId, edge: effectivePosition, update: { ...neighbors, ...sectionUpdate } };
}

export function createRowMoves(options: {
  opts: TaskListViewOptions;
  state: ListViewLocalState;
  runMutation: RunListMutation;
  rerenderContainer: (focusSelector?: string) => void;
  layout: Layout;
  allowManualDnd: boolean;
  tasksById: ReadonlyMap<TaskPublicId, TaskDto>;
  rowsById: ReadonlyMap<TaskPublicId, HTMLElement>;
  renderedMoves: readonly ListMove[];
  moves: Map<TaskPublicId, SiblingMoves>;
  beginPaneDrop: (task: TaskDto, row: HTMLElement) => void;
}) {
  const { opts, state, runMutation, rerenderContainer, layout, allowManualDnd,
    tasksById, rowsById, renderedMoves, moves, beginPaneDrop } = options;
  const { t } = opts.i18n;
  const subtreeEnds = new Map<TaskPublicId, TaskPublicId>();
  let dragTaskId: TaskPublicId | null = null;
  let markedRow: HTMLElement | null = null;

  function clearDropMark() {
    markedRow?.removeAttribute("data-drop-edge");
    markedRow = null;
  }

  function markDrop(row: HTMLElement, edge: "before" | "after") {
    if (row === markedRow && row.dataset.dropEdge === edge) return;
    clearDropMark();
    row.dataset.dropEdge = edge;
    markedRow = row;
  }

  function moveListTask(task: TaskDto, placement: ListMove["placement"]) {
    const move: ListMove = { taskId: task.id, placement };
    // A second drop can be based on this tab's still-visible optimistic move.
    const predecessor = renderedMoves.find((pending) => pending.taskId === task.id);
    state.pendingMoves.add(move);
    rerenderContainer(`[data-task-row="${task.id}"]`);
    void runMutation(async () => {
      try {
        if (predecessor && !predecessor.savedTask) return { ok: true };
        // Optimistic rows use synthetic sort keys. Only a saved row or the
        // original server snapshot is a valid anchor for a subsequent move.
        const anchor = (id: TaskPublicId | null | undefined) => id == null ? null :
          renderedMoves.find(move => move.taskId === id)?.savedTask ?? opts.tasks.find(row => row.id === id);
        const res = await reorderTask(task.id, {
          ...placement,
          ...taskReorderPreconditions(
            predecessor?.savedTask ?? task,
            anchor(placement.beforeTaskId),
            anchor(placement.afterTaskId),
          ),
        });
        if (res.ok) move.savedTask = res.data.task;
        const conflict = !res.ok && res.code === "VERSION_CONFLICT";
        if (conflict) {
          state.pendingMoves.delete(move);
          if (isListStateCurrent(state)) {
            state.errorText = t("list.reorderConflict");
            state.rerenderLatest?.();
          }
        }
        if (isListStateCurrent(state)) await opts.onRefresh?.();
        return conflict
          ? { ...res, messageKey: "list.reorderConflict" }
          : res;
      } finally {
        state.pendingMoves.delete(move);
        if (isListStateCurrent(state)) state.rerenderLatest?.();
      }
    }, false);
  }

  function registerDropTarget(
    target: HTMLElement,
    resolve: (source: TaskDto, clientY: number) => {
      row: HTMLElement;
      edge: "before" | "after";
      update: Parameters<typeof reorderTask>[1];
    } | null,
  ) {
    function resolveEvent(event: DragEvent) {
      const source = dragTaskId && tasksById.get(dragTaskId);
      const drop = source && resolve(source, event.clientY);
      if (!source || !drop) {
        clearDropMark();
        return;
      }
      event.preventDefault();
      return { source, drop };
    }
    function previewDrop(event: DragEvent) {
      const result = resolveEvent(event);
      if (!result) return;
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      markDrop(result.drop.row, result.drop.edge);
    }
    // Chrome can enter a different child control before the next dragover.
    target.addEventListener("dragenter", previewDrop);
    target.addEventListener("dragover", previewDrop);
    target.addEventListener("dragleave", (event) => {
      if (!(event.relatedTarget instanceof Node && target.contains(event.relatedTarget))) clearDropMark();
    });
    target.addEventListener("drop", (event) => {
      const result = resolveEvent(event);
      clearDropMark();
      dragTaskId = null;
      if (!result) return;
      moveListTask(result.source, result.drop.update);
    });
  }

  function bindRow(row: HTMLElement, task: TaskDto, group: TaskViewGroup, scope: RowScope) {
    if (!allowManualDnd) return;
    const siblingScope = scope.siblings.get(task.parentTaskId) ?? [];
    const siblingIndex = scope.positions.get(task.id) ?? -1;
    const moveSiblingTask = (direction: "up" | "down"): void => {
      if (state.searchOpen || siblingIndex < 0) return;
      const swapIndex = direction === "up" ? siblingIndex - 1 : siblingIndex + 1;
      const targetSibling = siblingScope[swapIndex];
      if (!targetSibling) return;
      const neighbors = computeListDropNeighbors(
        siblingScope,
        task.id,
        targetSibling.id,
        direction === "up" ? "before" : "after",
      );
      if (!neighbors) return;
      moveListTask(task, neighbors);
    };
    if (siblingIndex >= 0) {
      moves.set(task.id, {
        up: siblingIndex > 0 ? () => moveSiblingTask("up") : undefined,
        down: siblingIndex < siblingScope.length - 1 ? () => moveSiblingTask("down") : undefined,
      });
    }
    row.addEventListener("dragstart", (event) => {
      if (event.target !== row && (event.target as Element | null)?.closest?.("button, input, select, textarea, a")) {
        event.preventDefault();
        return;
      }
      dragTaskId = task.id;
      beginPaneDrop(task, row);
      event.dataTransfer?.setData("text/plain", task.id);
      if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
      row.classList.add("is-dragging");
    });
    row.addEventListener("dragend", () => {
      dragTaskId = null;
      row.classList.remove("is-dragging");
      clearDropMark();
    });
    registerDropTarget(row, (draggedTask, clientY) => {
      const rect = row.getBoundingClientRect();
      const position =
        rect.height > 0 && clientY < rect.top + rect.height / 2
          ? "before"
          : "after";
      const drop = resolveRowDrop(draggedTask, task, position, scope, layout, group, tasksById, subtreeEnds);
      if (!drop) return null;
      const marker = rowsById.get(drop.markerId);
      return marker ? { row: marker, edge: drop.edge, update: drop.update } : null;
    });
  }

  function bindSection(headerRow: HTMLElement, tbody: HTMLElement, group: TaskViewGroup) {
    if (allowManualDnd && layout.groupBy === "section") {
      registerDropTarget(headerRow, (dragged) => {
        if (dragged.parentTaskId !== null) return null;
        const roots = group.tasks.filter((item) => item.parentTaskId === null);
        const neighbors = computeListDropNeighbors(roots, dragged.id, null, "end");
        if (!neighbors) return null;
        const visibleRows = tbody.querySelectorAll<HTMLElement>("[data-task-row]");
        return {
          row: visibleRows[visibleRows.length - 1] ?? headerRow,
          edge: "after",
          update: { ...neighbors, sectionId: group.sectionId },
        };
      });
    }
  }

  function bindTable(table: HTMLTableElement) {
    if (allowManualDnd) {
      const holdRows = () => {
        const viewport = table.closest<HTMLElement>("[data-list-scroll]");
        if (viewport) holdRender(viewport, "drag");
      };
      table.addEventListener("mousedown", event => {
        if (event.button === 0 && !state.searchOpen &&
            (event.target as Element).closest("[data-list-grip]")) holdRows();
      });
      table.addEventListener("dragstart", event => {
        if (dragTaskId && !event.defaultPrevented) holdRows();
      });
    }
    table.addEventListener("dragstart", event => {
      if (!state.searchOpen) return;
      event.preventDefault();
      event.stopPropagation();
    }, true);
  }

  return { bindRow, bindSection, bindTable, subtreeEnds };
}
