import type { TaskDto } from "@prood/contracts";
import { compareSortOrder, type TaskPublicId } from "@prood/domain";
import type { ListMove } from "./state.js";

/** Replay unconfirmed drops over the latest snapshot, including section moves of expanded trees. */
export function projectPendingMoves(tasks: TaskDto[], moves: Set<ListMove>): TaskDto[] {
  if (!moves.size) return tasks;
  const ordered = [...tasks].sort((a, b) => compareSortOrder(a.sortOrder, b.sortOrder) || compareSortOrder(a.id, b.id));
  for (const { taskId, placement } of moves) {
    const index = ordered.findIndex((task) => task.id === taskId);
    if (index < 0) continue;
    const source = ordered[index]!;
    const anchor = placement.beforeTaskId ?? placement.afterTaskId;
    if (anchor && ordered.some((task) => task.id === anchor)) {
      ordered.splice(index, 1);
      const at = ordered.findIndex((task) => task.id === anchor);
      ordered.splice(at + (placement.beforeTaskId ? 1 : 0), 0, source);
    }
    const sectionId = placement.sectionId;
    if (sectionId === undefined) continue;
    const children = new Map<TaskPublicId, number[]>();
    for (const [i, task] of ordered.entries()) {
      if (!task.parentTaskId || task.effectiveProjectId !== source.effectiveProjectId) continue;
      const siblings = children.get(task.parentTaskId) ?? [];
      siblings.push(i);
      children.set(task.parentTaskId, siblings);
    }
    const tree = [ordered.indexOf(source)];
    const seen = new Set<TaskPublicId>();
    for (const i of tree) {
      const task = ordered[i]!;
      if (seen.has(task.id)) continue;
      seen.add(task.id);
      ordered[i] = { ...task, sectionId };
      tree.push(...(children.get(task.id) ?? []));
    }
  }
  // The grouping and hierarchy renderers sort by this key. These temporary keys never go to the API.
  return ordered.map((task, index) => ({ ...task, sortOrder: String(index).padStart(12, "0") }));
}
