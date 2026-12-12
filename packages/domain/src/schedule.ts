import { addDaysToIsoDate } from "./task-filter.js";
import { isValidIsoDate } from "./iso-date.js";
import type { TaskKind } from "./task-kind.js";

const MS_PER_DAY = 86_400_000;

export interface IsoDateParts {
  year: number;
  month: number;
  day: number;
}

/**
 * Parses a validated `YYYY-MM-DD` calendar date into numeric civil fields
 * without touching host-local time zones.
 */
export function parseIsoDateParts(iso: string): IsoDateParts | null {
  if (!isValidIsoDate(iso)) {
    return null;
  }
  return {
    year: Number(iso.slice(0, 4)),
    month: Number(iso.slice(5, 7)),
    day: Number(iso.slice(8, 10)),
  };
}

/**
 * Converts a location-agnostic `YYYY-MM-DD` civil date to an integer UTC epoch
 * day number (`1970-01-01` -> `0`). Throws on invalid ISO dates.
 */
export function isoDateToDayNumber(iso: string): number {
  const parts = parseIsoDateParts(iso);
  if (!parts) {
    throw new RangeError(`Invalid ISO calendar date: ${iso}`);
  }
  return Math.floor(
    Date.UTC(parts.year, parts.month - 1, parts.day) / MS_PER_DAY,
  );
}

/**
 * Converts an integer UTC epoch day number back to `YYYY-MM-DD` without
 * host-local time zone drift.
 */
export function dayNumberToIsoDate(dayNumber: number): string {
  const d = new Date(dayNumber * MS_PER_DAY);
  const year = String(d.getUTCFullYear()).padStart(4, "0");
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * Returns the signed number of civil days (`endIso - startIso`).
 */
export function diffIsoDays(startIso: string, endIso: string): number {
  return isoDateToDayNumber(endIso) - isoDateToDayNumber(startIso);
}

/**
 * Returns `true` when `startOn` and `dueOn` form a valid non-inverted date
 * range (`startOn <= dueOn` whenever both are set).
 */
export function isValidTaskDateRange(
  startOn: string | null | undefined,
  dueOn: string | null | undefined,
): boolean {
  if (startOn !== undefined && startOn !== null && !isValidIsoDate(startOn)) {
    return false;
  }
  if (dueOn !== undefined && dueOn !== null && !isValidIsoDate(dueOn)) {
    return false;
  }
  if (startOn && dueOn && startOn > dueOn) {
    return false;
  }
  return true;
}

export interface DirectedDependencyEdge {
  blockerTaskId: string;
  blockedTaskId: string;
}

/**
 * Returns `true` if adding directed edge `candidateBlockerId -> candidateBlockedId`
 * would create a self-loop or a directed cycle in the dependency graph.
 */
export function wouldCreateDependencyCycle(
  existingEdges: readonly DirectedDependencyEdge[],
  candidateBlockerId: string,
  candidateBlockedId: string,
): boolean {
  if (candidateBlockerId === candidateBlockedId) {
    return true;
  }
  const outgoing = new Map<string, string[]>();
  for (const edge of existingEdges) {
    let list = outgoing.get(edge.blockerTaskId);
    if (!list) {
      list = [];
      outgoing.set(edge.blockerTaskId, list);
    }
    list.push(edge.blockedTaskId);
  }

  // Adding blocker -> blocked introduces a cycle iff blocker is reachable from blocked.
  const visited = new Set<string>([candidateBlockedId]);
  const stack: string[] = [candidateBlockedId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    const neighbors = outgoing.get(current);
    if (!neighbors) continue;
    for (const next of neighbors) {
      if (next === candidateBlockerId) {
        return true;
      }
      if (!visited.has(next)) {
        visited.add(next);
        stack.push(next);
      }
    }
  }
  return false;
}

export interface SchedulableTaskNode {
  id: string;
  startOn: string | null;
  dueOn: string | null;
  taskKind?: TaskKind;
}

export interface CriticalPathResult {
  /** Task IDs belonging to a maximum-weight dependency chain (>= 2 tasks). */
  criticalTaskIds: ReadonlySet<string>;
  /** Edge keys (`${blockerTaskId}->${blockedTaskId}`) on the critical path. */
  criticalEdgeKeys: ReadonlySet<string>;
  /** Edge keys where the blocked task starts before its blocker finishes. */
  violatedEdgeKeys: ReadonlySet<string>;
  /** Total duration in days of the critical path (0 if no dependency edges). */
  totalDurationDays: number;
}

export function dependencyEdgeKey(
  blockerTaskId: string,
  blockedTaskId: string,
): string {
  return `${blockerTaskId}->${blockedTaskId}`;
}

/**
 * Resolves a task's inclusive `[startDay, endDay]` bar span in epoch days, or
 * `null` when neither `startOn` nor `dueOn` is set. Milestones collapse to the
 * single anchor date `dueOn ?? startOn` with duration 1 day.
 */
export function resolveTaskSpanDays(
  task: Pick<SchedulableTaskNode, "startOn" | "dueOn" | "taskKind">,
): { startDay: number; endDay: number; durationDays: number } | null {
  if (task.taskKind === "milestone") {
    const anchorIso = task.dueOn ?? task.startOn;
    if (!anchorIso) {
      return null;
    }
    const anchorDay = isoDateToDayNumber(anchorIso);
    return {
      startDay: anchorDay,
      endDay: anchorDay,
      durationDays: 1,
    };
  }
  const startIso = task.startOn ?? task.dueOn;
  const endIso = task.dueOn ?? task.startOn;
  if (!startIso || !endIso) {
    return null;
  }
  const startDay = isoDateToDayNumber(startIso);
  const endDay = Math.max(startDay, isoDateToDayNumber(endIso));
  return {
    startDay,
    endDay,
    durationDays: endDay - startDay + 1,
  };
}

/** Translate the existing endpoints by civil days, preserving open-ended tasks. */
export function shiftScheduleDates(task: { startOn?: string | null; dueOn?: string | null }, days: number) {
  return {
    startOn: task.startOn ? addDaysToIsoDate(task.startOn, days) : null,
    dueOn: task.dueOn ? addDaysToIsoDate(task.dueOn, days) : null,
  };
}

/**
 * Computes the critical path (longest weighted chain across dependency edges)
 * and schedule-violated edges (`blocked.startDay < blocker.endDay`) for a
 * visible set of tasks and dependencies.
 */
export function computeCriticalPath(
  tasks: readonly SchedulableTaskNode[],
  edges: readonly DirectedDependencyEdge[],
): CriticalPathResult {
  const taskById = new Map<string, SchedulableTaskNode>();
  const durationById = new Map<string, number>();
  const spanById = new Map<
    string,
    { startDay: number; endDay: number; durationDays: number } | null
  >();

  for (const task of tasks) {
    taskById.set(task.id, task);
    const span = resolveTaskSpanDays(task);
    spanById.set(task.id, span);
    durationById.set(task.id, span ? span.durationDays : 1);
  }

  const validEdges: DirectedDependencyEdge[] = [];
  const violatedEdgeKeys = new Set<string>();
  const outgoing = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  const linkedNodes = new Set<string>();

  for (const edge of edges) {
    if (
      edge.blockerTaskId === edge.blockedTaskId ||
      !taskById.has(edge.blockerTaskId) ||
      !taskById.has(edge.blockedTaskId)
    ) {
      continue;
    }
    validEdges.push(edge);
    linkedNodes.add(edge.blockerTaskId);
    linkedNodes.add(edge.blockedTaskId);

    let list = outgoing.get(edge.blockerTaskId);
    if (!list) {
      list = [];
      outgoing.set(edge.blockerTaskId, list);
    }
    list.push(edge.blockedTaskId);
    indegree.set(
      edge.blockedTaskId,
      (indegree.get(edge.blockedTaskId) ?? 0) + 1,
    );
    if (!indegree.has(edge.blockerTaskId)) {
      indegree.set(edge.blockerTaskId, 0);
    }

    const blockerSpan = spanById.get(edge.blockerTaskId);
    const blockedSpan = spanById.get(edge.blockedTaskId);
    if (blockerSpan && blockedSpan && blockedSpan.startDay < blockerSpan.endDay) {
      violatedEdgeKeys.add(
        dependencyEdgeKey(edge.blockerTaskId, edge.blockedTaskId),
      );
    }
  }

  if (validEdges.length === 0) {
    return {
      criticalTaskIds: new Set(),
      criticalEdgeKeys: new Set(),
      violatedEdgeKeys,
      totalDurationDays: 0,
    };
  }

  // Kahn's topological sort over nodes participating in dependency edges
  const queue: string[] = [];
  for (const id of linkedNodes) {
    if ((indegree.get(id) ?? 0) === 0) {
      queue.push(id);
    }
  }
  const topo: string[] = [];
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++]!;
    topo.push(u);
    for (const v of outgoing.get(u) ?? []) {
      const nextDeg = (indegree.get(v) ?? 0) - 1;
      indegree.set(v, nextDeg);
      if (nextDeg === 0) {
        queue.push(v);
      }
    }
  }

  // Longest-path DP: dist[u] = max duration of any path ending at u
  const dist = new Map<string, number>();
  const predecessors = new Map<string, string[]>();
  const edgeCount = new Map<string, number>();
  for (const id of topo) {
    dist.set(id, durationById.get(id) ?? 1);
    predecessors.set(id, []);
    edgeCount.set(id, 0);
  }

  for (const u of topo) {
    const uDist = dist.get(u) ?? 0;
    const uEdges = edgeCount.get(u) ?? 0;
    for (const v of outgoing.get(u) ?? []) {
      const candidate = uDist + (durationById.get(v) ?? 1);
      const current = dist.get(v) ?? 0;
      if (candidate > current) {
        dist.set(v, candidate);
        predecessors.set(v, [u]);
        edgeCount.set(v, uEdges + 1);
      } else if (candidate === current) {
        predecessors.get(v)!.push(u);
        if (uEdges + 1 > (edgeCount.get(v) ?? 0)) {
          edgeCount.set(v, uEdges + 1);
        }
      }
    }
  }

  let maxDuration = 0;
  for (const id of topo) {
    if ((edgeCount.get(id) ?? 0) > 0) {
      const d = dist.get(id) ?? 0;
      if (d > maxDuration) {
        maxDuration = d;
      }
    }
  }

  const criticalTaskIds = new Set<string>();
  const criticalEdgeKeys = new Set<string>();
  if (maxDuration > 0) {
    const backtrack: string[] = [];
    for (const id of topo) {
      if ((edgeCount.get(id) ?? 0) > 0 && (dist.get(id) ?? 0) === maxDuration) {
        backtrack.push(id);
        criticalTaskIds.add(id);
      }
    }
    while (backtrack.length > 0) {
      const cur = backtrack.pop()!;
      for (const prev of predecessors.get(cur) ?? []) {
        criticalEdgeKeys.add(dependencyEdgeKey(prev, cur));
        if (!criticalTaskIds.has(prev)) {
          criticalTaskIds.add(prev);
          backtrack.push(prev);
        }
      }
    }
  }

  return {
    criticalTaskIds,
    criticalEdgeKeys,
    violatedEdgeKeys,
    totalDurationDays: maxDuration,
  };
}
