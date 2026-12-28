import { taskReorderPreconditions } from "@prood/domain";
import type { ReorderTaskRequest, TaskDto } from "@prood/contracts";
import type { SectionId, TaskPublicId } from "@prood/domain";

export interface TimelineGroup {
  sectionId: SectionId | null;
  label: string;
  tasks: readonly TaskDto[];
}

export interface TimelineMove {
  taskId: TaskPublicId;
  placement: ReorderTaskRequest;
}

export interface Row {
  group: TimelineGroup;
  task: TaskDto | null;
  depth: number;
  childCount: number;
}

export function timelineRows(
  groups: readonly TimelineGroup[],
  collapsed: ReadonlySet<SectionId | null>,
  collapsedParents: ReadonlySet<TaskPublicId>,
  forceHeaders = false,
): Row[] {
  const rows: Row[] = [];
  const showHeaders = forceHeaders || groups.some((group) => group.sectionId !== null);
  for (const group of groups) {
    if (showHeaders) {
      rows.push({ group, task: null, depth: 0, childCount: 0 });
      if (collapsed.has(group.sectionId)) continue;
    }
    const ids = new Set(group.tasks.map((task) => task.id));
    const children = new Map<TaskPublicId, TaskDto[]>();
    for (const task of group.tasks) {
      if (!task.parentTaskId || !ids.has(task.parentTaskId)) continue;
      const siblings = children.get(task.parentTaskId) ?? [];
      siblings.push(task);
      children.set(task.parentTaskId, siblings);
    }
    function append(task: TaskDto, depth: number) {
      const direct = children.get(task.id);
      rows.push({ group, task, depth, childCount: direct?.length ?? 0 });
      if (!direct || collapsedParents.has(task.id)) return;
      for (const child of direct) append(child, depth + 1);
    }
    // A child matching a filter is a visible root when its parent did not match.
    for (const task of group.tasks) {
      if (!task.parentTaskId || !ids.has(task.parentTaskId)) append(task, 0);
    }
  }
  return rows;
}

/** Resolve both the visible insertion line and its persisted sibling anchors. */
export function timelineDrop(rows: readonly Row[], source: TaskDto, position: number) {
  let index = Math.floor(position);
  const row = rows[index];
  if (!row) return null;
  let target = row.task;
  let after = position - index >= 0.5;
  let boundary = index;
  const siblings = row.group.tasks.filter((task) => task.parentTaskId === source.parentTaskId);
  const others = siblings.filter((task) => task.id !== source.id);
  let insertAt = others.length;
  if (!target) {
    if (source.parentTaskId !== null) return null;
    // A section header appends, including when its children are collapsed.
    while (rows[boundary]?.group === row.group) boundary++;
  } else {
    if (!source.parentTaskId && target.parentTaskId) {
      while (rows[index]!.depth > 0) index--;
      target = rows[index]!.task;
      after = true;
    }
    if (!target || target.id === source.id || target.parentTaskId !== source.parentTaskId) return null;
    boundary = index;
    if (after) {
      boundary++;
      while (rows[boundary]?.group === row.group && rows[boundary]!.depth > rows[index]!.depth) boundary++;
    }
    insertAt = others.indexOf(target) + Number(after);
  }
  if (row.group.sectionId === source.sectionId && siblings[insertAt]?.id === source.id) return null;
  const placement: ReorderTaskRequest = {
    beforeTaskId: others[insertAt - 1]?.id ?? null,
    afterTaskId: others[insertAt]?.id ?? null,
    ...(row.group.sectionId !== source.sectionId ? { sectionId: row.group.sectionId } : {}),
    ...taskReorderPreconditions(source, others[insertAt - 1], others[insertAt]),
  };
  return { boundary, group: row.group, placement };
}
