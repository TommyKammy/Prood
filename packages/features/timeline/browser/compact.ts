import { taskReorderPreconditions } from "@prood/domain";
import type { TaskDto } from "@prood/contracts";
import { compareSortOrder, type TaskPublicId } from "@prood/domain";
import { resolveTaskSpanDays } from "@prood/domain/schedule";
import { actionSpace, labelGap, needsExternalLabel } from "./bar-labels.js";
import type { Row } from "./rows.js";

export function barWidthPx(milestone: boolean, duration: number, scale: number): number {
  return milestone ? Math.max(scale, 24) : Math.max(duration * scale, 18);
}

export interface Track {
  first: Row;
  more: Row[];
}

/** The input is an already filtered, expanded tree. Only the view uses these tracks. */
export function compactTracks(
  visible: readonly Row[], scale: number,
  outsideWidth: (task: TaskDto, due: string | null) => number,
  preserveOrder: boolean,
) {
  const tracks: Track[] = [];
  const tray: { task: TaskDto; index: number }[] = [];
  const beforeRoom = new Map<TaskPublicId, number>();
  const children = new Map<Row, Row[]>();
  const stack: Row[] = [];
  const sections: Row[] = [];
  for (const row of visible) {
    if (!row.task) {
      sections.push(row);
      stack[0] = row;
    } else {
      const parent = stack[row.depth]!;
      const siblings = children.get(parent) ?? [];
      siblings.push(row);
      children.set(parent, siblings);
      stack[row.depth + 1] = row;
    }
  }

  // A parent anchors its subtree. Siblings share the first free track in
  // their own group, never a track reserved by a different parent/section.
  function place(parent: Row, header: number) {
    const items = (children.get(parent) ?? []).map(row => {
      const task = row.task!;
      return { row, task, span: resolveTaskSpanDays(task) };
    });
    if (!preserveOrder) {
      items.sort((a, b) => (a.span?.startDay ?? Infinity) - (b.span?.startDay ?? Infinity));
    }
    const slots: { track: Track; right: number }[] = [];
    function addTrack(row: Row) {
      // A sorted sibling may only join the most recent track. Filling an
      // earlier gap would jump over another sibling or its entire subtree.
      if (preserveOrder) slots.length = 0;
      const track = { first: row, more: [] };
      tracks.push(track);
      return track;
    }
    for (const { row, task, span } of items) {
      // An undated child needs a surface directly under its parent for drawing dates.
      if (row.childCount || (!span && row.depth > 0)) {
        addTrack(row);
        place(row, header);
        continue;
      }
      if (!span) {
        tray.push({ task, index: header });
        continue;
      }
      const milestone = task.taskKind === "milestone";
      const width = barWidthPx(milestone, span.durationDays, scale);
      const left = span.startDay * scale;
      // Inclusive end dates already occupy their last day in durationDays.
      const slot = slots.find(candidate => candidate.right <= left &&
        (!preserveOrder || candidate.track.first.task?.parentTaskId === task.parentTaskId));
      const room = slot ? left - slot.right - 6 : Infinity;
      const short = needsExternalLabel(milestone, width);
      const deadline = !milestone && !task.startOn ? task.dueOn : null;
      // If the action strip cannot fit on the left, keep it past the name
      // so keyboard focus after closing the pane never obscures the deadline.
      const labelSpace = short ? outsideWidth(task, deadline) + labelGap : 0;
      const extra = short ? (room < actionSpace ? labelSpace + actionSpace : Math.max(labelSpace, actionSpace)) : 0;
      const right = left + width + (extra ? extra + 6 : 0);
      if (slot) {
        beforeRoom.set(task.id, room);
        slot.track.more.push(row);
        slot.right = right;
      } else {
        const track = addTrack(row);
        slots.push({ track, right });
      }
    }
  }
  for (const header of sections) {
    const first = tracks.length;
    place(header, first);
    // The section label shares the first track unless the group has no bars.
    if (tracks.length === first) tracks.push({ first: header, more: [] });
  }
  return { tracks, tray, beforeRoom };
}

/** Vertical drops change section only. Use the saved root order for anchors. */
export function compactDrop(rows: readonly Row[], source: TaskDto, position: number) {
  const group = rows[Math.floor(position)]?.group;
  if (!group || source.parentTaskId || source.sectionId === group.sectionId) return null;
  // A display sort must never determine the persisted destination anchor.
  let last: TaskDto | undefined;
  for (const task of group.tasks) {
    if (task.parentTaskId) continue;
    if (!last || (compareSortOrder(task.sortOrder, last.sortOrder) || compareSortOrder(task.id, last.id)) > 0) {
      last = task;
    }
  }
  return {
    boundary: rows.findIndex(row => row.group === group),
    group,
    placement: {
      sectionId: group.sectionId, beforeTaskId: last?.id ?? null, afterTaskId: null,
      ...taskReorderPreconditions(source, last),
    },
  };
}
