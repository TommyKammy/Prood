import type { ProjectDto, ProjectSectionDto, TaskDto } from "@prood/contracts";
import { type StatusId, type TaskPublicId } from "@prood/domain";

export interface BoardColumn {
  statusId: StatusId | null;
  tasks: TaskDto[];
}

export interface BoardNeighbors {
  beforeTaskId: TaskPublicId | null;
  afterTaskId: TaskPublicId | null;
}

export function compareBoardTasks(a: TaskDto, b: TaskDto): number {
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
 * column. `beforeTaskId` is the preceding sibling and `afterTaskId` the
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

/** Keep the project hierarchy while exposing only the children that matched. */
export function boardCards(
  tasks: readonly TaskDto[],
  parents: readonly TaskDto[] | undefined,
  includeMatchingSubtasks: boolean,
) {
  const roots = new Map<TaskPublicId, TaskDto>();
  const children = new Map<TaskPublicId, TaskDto[]>();
  for (const task of tasks) {
    if (!task.parentTaskId) roots.set(task.id, task);
  }
  if (includeMatchingSubtasks) {
    const byId = new Map((parents ?? []).map((task) => [task.id, task]));
    for (const task of tasks) byId.set(task.id, task);
    for (const task of tasks) {
      if (!task.parentTaskId) continue;
      let root = task;
      const seen = new Set<TaskPublicId>();
      while (root.parentTaskId && !seen.has(root.id)) {
        seen.add(root.id);
        const parent = byId.get(root.parentTaskId);
        if (!parent) break;
        root = parent;
      }
      // The parent may no longer be readable. Never drop the original match.
      if (root.parentTaskId) {
        roots.set(task.id, task);
        continue;
      }
      roots.set(root.id, root);
      const matches = children.get(root.id) ?? [];
      matches.push(task);
      children.set(root.id, matches);
    }
  }
  return { boardTasks: [...roots.values()].sort(compareBoardTasks), children };
}

export function compareSections(a: ProjectSectionDto, b: ProjectSectionDto): number {
  if (a.sortOrder !== b.sortOrder) {
    return a.sortOrder < b.sortOrder ? -1 : 1;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
