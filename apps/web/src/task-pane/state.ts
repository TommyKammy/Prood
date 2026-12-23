import type {
  CustomFieldValueDto,
  RealtimeChangeEventDto,
  TaskDto,
} from "@prood/contracts";
import type { TaskPublicId } from "@prood/domain";
import type { TaskPaneState } from "./types.js";

export interface PaneFields {
  title: HTMLTextAreaElement;
  description: HTMLTextAreaElement;
  section: HTMLSelectElement;
  cycle: HTMLSelectElement;
  status: HTMLSelectElement;
  assignee: HTMLSelectElement;
  estimate: HTMLInputElement;
  actual: HTMLInputElement;
  start: HTMLInputElement;
  due: HTMLInputElement;
  kind: HTMLSelectElement;
  progress: HTMLInputElement;
  progressRange: HTMLInputElement;
  completedAt: HTMLInputElement;
}

export function initialTaskPaneState(task: TaskDto): TaskPaneState {
  return {
    task,
    baseVersion: task.version,
    isDirty: false,
    remoteUpdate: false,
    deleted: false,
    conflictCurrentVersion: null,
  };
}

export function eventTargetsTask(
  event: Pick<RealtimeChangeEventDto, "taskId" | "task">,
  taskId: TaskPublicId,
): boolean {
  const targetId = event.taskId ?? event.task?.id;
  return targetId !== undefined && targetId === taskId;
}

export function isNewerTaskSnapshot(
  candidate: TaskDto,
  current: TaskDto,
): boolean {
  return (
    candidate.version > current.version ||
    (candidate.version === current.version &&
      candidate.updatedAt > current.updatedAt)
  );
}

export function areTaskCustomFieldsEqual(
  a?: Record<string, CustomFieldValueDto>,
  b?: Record<string, CustomFieldValueDto>,
): boolean {
  const keysA = a ? Object.keys(a) : [];
  const keysB = b ? Object.keys(b) : [];
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!b || !Object.prototype.hasOwnProperty.call(b, key)) return false;
    const va = a![key];
    const vb = b[key];
    if (Array.isArray(va) || Array.isArray(vb)) {
      if (!Array.isArray(va) || !Array.isArray(vb) || va.length !== vb.length) {
        return false;
      }
      for (let i = 0; i < va.length; i += 1) {
        if (va[i] !== vb[i]) return false;
      }
    } else if (va !== vb) {
      return false;
    }
  }
  return true;
}

/**
 * Applies a realtime task event to pane state. Clean panes accept the latest
 * task and version; dirty panes keep both the draft and `baseVersion` intact
 * and only raise the remote-update banner.
 */
export function applyTaskPaneRealtimeState(
  state: TaskPaneState,
  event: Pick<RealtimeChangeEventDto, "eventType" | "taskId" | "task">,
  taskId: TaskPublicId,
): TaskPaneState {
  if (!eventTargetsTask(event, taskId)) return state;
  if (event.eventType === "task.deleted") {
    return { ...state, deleted: true };
  }
  if (
    event.eventType !== "task.updated" &&
    event.eventType !== "task.started" &&
    event.eventType !== "task.moved" &&
    event.eventType !== "task.custom_fields.updated"
  ) {
    return state;
  }
  if (state.isDirty) {
    if (
      event.task &&
      event.task.id === taskId &&
      event.task.version <= state.baseVersion
    ) {
      return state;
    }
    return state.remoteUpdate ? state : { ...state, remoteUpdate: true };
  }
  if (!event.task || event.task.id !== taskId) return state;
  return {
    ...initialTaskPaneState(event.task),
    deleted: state.deleted,
  };
}

/** Marks a version conflict without touching the unsaved draft. */
export function applyTaskPaneConflictState(
  state: TaskPaneState,
  currentVersion: number,
): TaskPaneState {
  return { ...state, conflictCurrentVersion: currentVersion };
}
