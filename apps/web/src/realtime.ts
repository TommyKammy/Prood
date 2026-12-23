import type { ProjectId, TaskPublicId, WorkspaceId } from "@prood/domain";
import type {
  RealtimeChangeEventDto,
  RealtimeReadyEventDto,
  RealtimeResyncEventDto,
  TaskDto,
} from "@prood/contracts";

export interface RealtimeApplyResult {
  tasks: TaskDto[];
  changed: boolean;
  needsReload?: boolean;
  highlightedTaskId?: TaskPublicId | null;
}

function compareTasks(a: TaskDto, b: TaskDto): number {
  if (a.sortOrder !== b.sortOrder) {
    return a.sortOrder < b.sortOrder ? -1 : 1;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function removeTaskSubtree(tasks: readonly TaskDto[], rootId: TaskPublicId): TaskDto[] {
  const removedIds = new Set<TaskPublicId>([rootId]);
  let added = true;
  while (added) {
    added = false;
    for (const item of tasks) {
      if (
        item.parentTaskId &&
        removedIds.has(item.parentTaskId) &&
        !removedIds.has(item.id)
      ) {
        removedIds.add(item.id);
        added = true;
      }
    }
  }
  return tasks.filter((item) => !removedIds.has(item.id));
}

function removeMovedSubtree(
  tasks: readonly TaskDto[],
  rootId: TaskPublicId,
): { tasks: TaskDto[]; changed: boolean } {
  const removedIds = new Set<TaskPublicId>([rootId]);
  let added = true;
  while (added) {
    added = false;
    for (const item of tasks) {
      if (
        item.projectId === null &&
        item.parentTaskId &&
        removedIds.has(item.parentTaskId) &&
        !removedIds.has(item.id)
      ) {
        removedIds.add(item.id);
        added = true;
      }
    }
  }
  let changed = false;
  const next: TaskDto[] = [];
  for (const item of tasks) {
    if (removedIds.has(item.id)) {
      changed = true;
      continue;
    }
    // Mirrors `partitionMovingSubtreeInTx()`: explicitly owned children stay in their
    // source project with `parentTaskId` detached when a parent moves to another project.
    if (item.parentTaskId && removedIds.has(item.parentTaskId)) {
      changed = true;
      next.push({ ...item, parentTaskId: null });
      continue;
    }
    next.push(item);
  }
  return { tasks: next, changed };
}

/**
 * Applies an incoming SSE task change event onto the currently rendered project's
 * task array without mutating the source array. Cascades parent deletions to any
 * rendered descendants, preserves explicitly owned detached children across moves,
 * and flags `needsReload` on parent moves/removals affecting the view.
 */
export function applyRealtimeChangeToTasks(
  tasks: readonly TaskDto[],
  activeProjectId: ProjectId | null,
  event: RealtimeChangeEventDto,
): RealtimeApplyResult {
  if (!activeProjectId) {
    return { tasks: [...tasks], changed: false };
  }

  const targetId = event.taskId ?? event.task?.id;
  if (event.eventType === "task.deleted") {
    if (!targetId) {
      return { tasks: [...tasks], changed: false };
    }
    const next = removeTaskSubtree(tasks, targetId);
    return {
      tasks: next,
      changed: next.length !== tasks.length,
    };
  }

  if (event.eventType === "task.removed") {
    if (!targetId) {
      return { tasks: [...tasks], changed: false };
    }
    const removed = removeMovedSubtree(tasks, targetId);
    const shouldReload =
      removed.changed ||
      event.projectId === activeProjectId ||
      tasks.some((item) => item.parentTaskId === targetId);
    return {
      tasks: removed.tasks,
      changed: removed.changed,
      ...(shouldReload ? { needsReload: true } : {}),
    };
  }

  if (
    event.eventType === "task.created" ||
    event.eventType === "task.updated" ||
    event.eventType === "task.custom_fields.updated" ||
    event.eventType === "task.started" ||
    event.eventType === "task.moved"
  ) {
    const incoming = event.task;
    const isMove = event.eventType === "task.moved";
    if (!incoming) {
      return { tasks: [...tasks], changed: false };
    }
    const existingIndex = tasks.findIndex((item) => item.id === incoming.id);
    const affectsSubtree =
      isMove &&
      (incoming.effectiveProjectId === activeProjectId ||
        event.projectId === activeProjectId ||
        event.fromProjectId === activeProjectId ||
        existingIndex >= 0 ||
        tasks.some((item) => item.parentTaskId === incoming.id));

    if (incoming.effectiveProjectId !== activeProjectId) {
      if (existingIndex === -1) {
        return {
          tasks: [...tasks],
          changed: false,
          ...(affectsSubtree ? { needsReload: true } : {}),
        };
      }
      return {
        tasks: isMove
          ? removeMovedSubtree(tasks, incoming.id).tasks
          : tasks.filter((_, idx) => idx !== existingIndex),
        changed: true,
        ...(affectsSubtree ? { needsReload: true } : {}),
      };
    }

    const needsResort =
      existingIndex === -1 || tasks[existingIndex]!.sortOrder !== incoming.sortOrder;
    const nextTasks =
      existingIndex >= 0
        ? tasks.map((item, idx) => (idx === existingIndex ? incoming : item))
        : [...tasks, incoming];
    const updated = needsResort ? nextTasks.sort(compareTasks) : nextTasks;
    return {
      tasks: updated,
      changed: true,
      highlightedTaskId: incoming.id,
      ...(affectsSubtree || event.rebalanced === true ? { needsReload: true } : {}),
    };
  }

  return { tasks: [...tasks], changed: false };
}

/**
 * Replays buffered SSE events onto a freshly loaded REST task-list snapshot so
 * concurrent SSE mutations that arrived while `listProjectTasks` was in flight
 * are preserved instead of overwritten by stale snapshot rows.
 */
export function replayRealtimeEventsOnSnapshot(
  snapshotTasks: readonly TaskDto[],
  activeProjectId: ProjectId | null,
  buffered: readonly RealtimeChangeEventDto[],
): { tasks: TaskDto[]; needsReload: boolean; highlightedTaskId?: TaskPublicId | null } {
  let current = [...snapshotTasks];
  let needsReload = false;
  let highlightedTaskId: TaskPublicId | null | undefined;

  for (const event of buffered) {
    if (event.task) {
      const existing = current.find((item) => item.id === event.task!.id);
      if (existing && existing.updatedAt > event.task.updatedAt) {
        if (
          event.eventType === "task.moved" &&
          (event.projectId === activeProjectId || event.fromProjectId === activeProjectId)
        ) {
          needsReload = true;
        }
        continue;
      }
    }
    const applied = applyRealtimeChangeToTasks(current, activeProjectId, event);
    current = applied.tasks;
    if (applied.needsReload) {
      needsReload = true;
    }
    if (applied.highlightedTaskId !== undefined) {
      highlightedTaskId = applied.highlightedTaskId;
    }
  }

  return {
    tasks: current,
    needsReload,
    ...(highlightedTaskId !== undefined ? { highlightedTaskId } : {}),
  };
}

export interface RealtimeControllerOptions {
  onReady?: (event: RealtimeReadyEventDto, initial: boolean) => void;
  onChange: (event: RealtimeChangeEventDto) => void;
  onResync: (event: RealtimeResyncEventDto) => void;
  onRevoked: () => void;
}

export interface SavedFocusState {
  timelineBar?: { project: string; index: number };
  timelineSortProject?: string;
  listMenuTaskId?: string;
  sectionMenuId?: string;
  sidebarPopover?: string;
  projectMenu?: { project: string; view: string };
  projectMembersPopover?: { project: string; view: string };
  selector: string;
  selectionStart: number | null;
  selectionEnd: number | null;
  selectionDirection: "forward" | "backward" | "none" | null;
}

function escapeAttrValue(value: string): string {
  return value.replace(/["\\]/g, "\\$&");
}

/**
 * Captures the currently focused descendant control inside `root` together with its
 * text selection range so full DOM re-renders triggered by SSE do not interrupt typing.
 */
export function captureFocusState(root: HTMLElement): SavedFocusState | null {
  if (typeof document === "undefined") {
    return null;
  }
  const active = document.activeElement;
  if (
    !active ||
    typeof (active as Element).getAttribute !== "function" ||
    !root.contains(active)
  ) {
    return null;
  }
  let selector = "";
  const calTask = active.getAttribute("data-calendar-task");
  if (active.id) {
    selector = `[id="${escapeAttrValue(active.id)}"]`;
  } else if (calTask) {
    selector = `[data-calendar-task="${escapeAttrValue(calTask)}"]`;
  } else {
    const dataParts: string[] = [];
    for (const attr of Array.from(active.attributes)) {
      if (attr.name.indexOf("data-") === 0) {
        dataParts.push(
          attr.value
            ? `[${attr.name}="${escapeAttrValue(attr.value)}"]`
            : `[${attr.name}]`,
        );
      }
    }
    if (dataParts.length > 0) {
      selector = dataParts.join("");
    }
  }
  if (!selector) {
    return null;
  }

  let selectionStart: number | null = null;
  let selectionEnd: number | null = null;
  let selectionDirection: "forward" | "backward" | "none" | null = null;
  const tag = active.tagName.toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA") {
    try {
      const inputEl = active as HTMLInputElement | HTMLTextAreaElement;
      selectionStart = inputEl.selectionStart;
      selectionEnd = inputEl.selectionEnd;
      selectionDirection =
        inputEl.selectionDirection === "forward" ||
        inputEl.selectionDirection === "backward" ||
        inputEl.selectionDirection === "none"
          ? inputEl.selectionDirection
          : null;
    } catch {
      // Non-text inputs such as checkboxes do not expose selection offsets
    }
  }

  const saved: SavedFocusState = { selector, selectionStart, selectionEnd, selectionDirection };
  if (tag === "BUTTON") {
    if (active.hasAttribute("data-timeline-sort")) {
      const project = active.closest<HTMLElement>("[data-timeline-project]")?.dataset.timelineProject;
      if (project) saved.timelineSortProject = project;
    }
    const popup = active.closest<HTMLElement>(".prood-sidebar [popover]");
    if (popup?.id) saved.sidebarPopover = popup.id;
    const header = active.closest("#prood-project-menu:popover-open")?.closest<HTMLElement>("[data-project-header]");
    if (header?.dataset.projectHeader && header.dataset.headerView) {
      saved.projectMenu = { project: header.dataset.projectHeader, view: header.dataset.headerView };
    }
    const membersHeader = active
      .closest("#prood-project-members-popover:popover-open")
      ?.closest<HTMLElement>("[data-project-header]");
    if (membersHeader?.dataset.projectHeader && membersHeader.dataset.headerView) {
      saved.projectMembersPopover = {
        project: membersHeader.dataset.projectHeader,
        view: membersHeader.dataset.headerView,
      };
    }
    const section = active.closest<HTMLElement>("[data-section-menu]:popover-open")?.dataset.sectionMenu ??
      active.closest<HTMLElement>('[data-section-actions][aria-expanded="true"]')?.dataset.sectionActions;
    if (section) saved.sectionMenuId = section;
    const menu = active.closest<HTMLElement>("[data-list-context-menu]");
    if (menu?.dataset.listContextMenu) saved.listMenuTaskId = menu.dataset.listContextMenu;
  }
  // A filtered refresh can finish after the completion PATCH (or supersede
  // its reload via SSE). Follow the focused bar at render time, not the request.
  if (active.getAttribute("data-timeline-bar")) {
    const timeline = active.closest<HTMLElement>("[data-timeline-project]");
    const project = timeline?.dataset.timelineProject;
    if (timeline && project) {
      saved.timelineBar = {
        project,
        index: Array.from(timeline.querySelectorAll("[data-timeline-bar]")).indexOf(active),
      };
    }
  }
  return saved;
}

/**
 * Restores focus and text selection onto the matching recreated descendant inside `root`.
 */
export function restoreFocusState(
  root: HTMLElement,
  state: SavedFocusState | null,
): void {
  if (!state) {
    return;
  }
  // Row actions are created on demand. Reopen through the new row so that
  // permissions and sibling moves are resolved from the refreshed snapshot.
  if (state.listMenuTaskId && !root.querySelector("[data-list-context-menu]")) {
    const id = escapeAttrValue(state.listMenuTaskId);
    const trigger = root.querySelector<HTMLButtonElement>(`[data-list-row-actions="${id}"]`);
    if (!trigger || trigger.closest("[hidden]")) return;
    trigger.click();
  }
  // Restore only an existing section with actions still available in the refreshed list.
  if (state.sectionMenuId) {
    const id = escapeAttrValue(state.sectionMenuId);
    const trigger = root.querySelector<HTMLButtonElement>(`[data-section-actions="${id}"]`);
    if (!trigger) return;
    if (trigger.getAttribute("aria-expanded") === "false") {
      trigger.focus({ preventScroll: true });
      trigger.click();
    }
  }
  // A view can finish loading while the user is navigating a sidebar popup.
  if (state.sidebarPopover) {
    const id = escapeAttrValue(state.sidebarPopover);
    const trigger = root.querySelector<HTMLButtonElement>(`.prood-sidebar [popovertarget="${id}"]`);
    if (trigger?.getAttribute("aria-expanded") === "false") {
      trigger.focus({ preventScroll: true });
      trigger.click();
    }
  }
  // A task snapshot can replace the header while its native popover has focus.
  // Only reopen it in the same view, using the newly authorized actions.
  if (state.projectMenu) {
    const header = root.querySelector<HTMLElement>("[data-project-header]");
    if (header?.dataset.projectHeader !== state.projectMenu.project ||
        header.dataset.headerView !== state.projectMenu.view) return;
    const trigger = header.querySelector<HTMLButtonElement>("[data-project-actions]");
    if (trigger && !header.querySelector(":popover-open")) {
      trigger.focus({ preventScroll: true });
      trigger.click();
    }
  }
  if (state.projectMembersPopover) {
    const header = root.querySelector<HTMLElement>("[data-project-header]");
    if (header?.dataset.projectHeader !== state.projectMembersPopover.project ||
        header.dataset.headerView !== state.projectMembersPopover.view) return;
    const trigger = header.querySelector<HTMLButtonElement>(
      "[data-header-members-overflow], [data-header-member-avatar]",
    );
    if (trigger && !header.querySelector("#prood-project-members-popover:popover-open")) {
      trigger.focus({ preventScroll: true });
      trigger.click();
    }
  }
  // A late SSE snapshot can rebuild the toolbar between opening Sort and
  // picking an option. Recreate its lazy buttons before restoring the focus.
  if (state.timelineSortProject) {
    const timeline = root.querySelector<HTMLElement>("[data-timeline-project]");
    if (timeline?.dataset.timelineProject !== state.timelineSortProject) return;
    const trigger = timeline.querySelector<HTMLButtonElement>("[data-timeline-tool=sort]");
    if (trigger?.getAttribute("aria-expanded") === "false") trigger.click();
  }
  let target = root.querySelector<HTMLElement>(state.selector);
  if (!target && state.timelineBar) {
    const { project, index } = state.timelineBar;
    const timeline = root.querySelector<HTMLElement>('[data-timeline-project="' + escapeAttrValue(project) + '"]');
    if (timeline) {
      const bars = timeline.querySelectorAll<HTMLElement>("[data-timeline-bar]");
      target = bars[Math.min(index, bars.length - 1)] ??
        timeline.querySelector<HTMLElement>("[data-timeline-tool=filter]");
    }
  }
  if (!target || typeof target.focus !== "function") {
    return;
  }
  try {
    target.focus({ preventScroll: !state.sidebarPopover });
  } catch {
    target.focus();
  }
  if (state.selectionStart !== null && state.selectionEnd !== null) {
    const maybeInput = target as HTMLInputElement;
    if (typeof maybeInput.setSelectionRange === "function") {
      try {
        maybeInput.setSelectionRange(
          state.selectionStart,
          state.selectionEnd,
          state.selectionDirection ?? undefined,
        );
      } catch {
        // Ignore controls whose type does not support selection ranges
      }
    }
  }
}

export interface ShellRealtimeBridgeHost {
  getActiveWorkspaceId(): WorkspaceId | null;
  getActiveProjectId(): ProjectId | null;
  getTasks(): readonly TaskDto[];
  setTasks(tasks: TaskDto[], highlightedTaskId?: TaskPublicId | null, liveNotice?: string): void;
  pushPendingEvent(event: RealtimeChangeEventDto): void;
  /** True when an initial snapshot is already waiting for this cursor. */
  consumeInitialReady?(workspaceId: WorkspaceId): boolean;
  reloadWorkspace(workspaceId: WorkspaceId): void;
  reloadProject(projectId: ProjectId): void;
  refreshSession(): void;
  refreshAiAvailability?(workspaceId: WorkspaceId): void;
  formatTaskNotice(title: string): string;
  /** Returning "reload" refetches the project snapshot (e.g. active filters). */
  onTaskChange?(event: RealtimeChangeEventDto): "reload" | undefined;
  /** Invoked when the SSE stream requests a full resync. */
  onResync?(): void;
}

/**
 * Creates a controller wired directly to shell state transitions so eager `shell.ts`
 * stays lightweight while still handling initial ready reconciliation, event patching,
 * resyncs, and session revocation.
 */
function dispatchDashboardRefresh(): void {
  if (typeof window !== "undefined") {
    const EventCtor = window.Event ?? Event;
    window.dispatchEvent(new EventCtor("prood:dashboard-refresh"));
    window.dispatchEvent(new EventCtor("prood:knowledge-refresh"));
    window.dispatchEvent(new EventCtor("prood:overview-refresh"));
  }
}

function dispatchTimelineRefresh(): void {
  if (typeof window !== "undefined") {
    const EventCtor = window.Event ?? Event;
    window.dispatchEvent(new EventCtor("prood:timeline-refresh"));
  }
}

function dispatchWorkbenchRefresh(): void {
  if (typeof window !== "undefined") {
    const EventCtor = window.Event ?? Event;
    window.dispatchEvent(new EventCtor("prood:workbench-refresh"));
  }
}

function dispatchViewTabsRefresh(): void {
  if (typeof window !== "undefined") {
    const EventCtor = window.Event ?? Event;
    window.dispatchEvent(new EventCtor("prood:view-tabs-refresh"));
  }
}

function dispatchPreferencesRefresh(): void {
  if (typeof window !== "undefined") {
    const EventCtor = window.Event ?? Event;
    window.dispatchEvent(new EventCtor("prood:preferences-refresh"));
  }
}

function dispatchAutomationRefresh(): void {
  if (typeof window !== "undefined") {
    const EventCtor = window.Event ?? Event;
    window.dispatchEvent(new EventCtor("prood:automation-refresh"));
  }
}

function dispatchPortfoliosRefresh(): void {
  if (typeof window !== "undefined") {
    const EventCtor = window.Event ?? Event;
    window.dispatchEvent(new EventCtor("prood:portfolios-refresh"));
  }
}

function dispatchDevFlowRefresh(projectId?: ProjectId | null): void {
  if (typeof window !== "undefined") {
    if (typeof window.CustomEvent === "function") {
      window.dispatchEvent(
        new window.CustomEvent("prood:dev-flow-refresh", {
          detail: { projectId: projectId ?? null },
        }),
      );
    } else {
      const EventCtor = window.Event ?? Event;
      window.dispatchEvent(new EventCtor("prood:dev-flow-refresh"));
    }
  }
}

function dispatchTemplatesRefresh(): void {
  if (typeof window !== "undefined") {
    const EventCtor = window.Event ?? Event;
    window.dispatchEvent(new EventCtor("prood:templates-refresh"));
  }
}

function isTargetedDomainEvent(eventType: string): boolean {
  return (
    eventType.startsWith("task_recurrence.") ||
    eventType.startsWith("task_template.") ||
    eventType.startsWith("project_template.")
  );
}

const WORKBENCH_REFRESH_EVENTS = new Set([
  "task.restored",
  "task.purged",
  "task.moved",
  "task.started",
  "task.csv_imported",
  "note.restored",
  "note.purged",
  "note.deleted",
  "note.updated",
  "task.deleted",
  "task.updated",
  "task.created",
  "task.removed",
]);

function shouldRefreshWorkbench(eventType: string): boolean {
  if (isTargetedDomainEvent(eventType)) {
    return false;
  }
  return (
    eventType.startsWith("inbox.") ||
    eventType.startsWith("task.approval.") ||
    eventType.startsWith("task.comment.") ||
    WORKBENCH_REFRESH_EVENTS.has(eventType) ||
    (eventType.indexOf("task.") !== 0 && eventType.indexOf("note.") !== 0)
  );
}

const AUTOMATION_REFRESH_EVENTS = new Set([
  "task.created",
  "task.updated",
  "task.started",
  "task.manual",
  "task.deleted",
  "task.restored",
  "task.moved",
]);

export function shouldRefreshAutomation(eventType: string): boolean {
  return (
    eventType.startsWith("automation.") ||
    eventType.startsWith("project.") ||
    eventType.startsWith("workspace.member.") ||
    AUTOMATION_REFRESH_EVENTS.has(eventType)
  );
}

function shouldRefreshTimelineDependencies(eventType: string): boolean {
  if (isTargetedDomainEvent(eventType)) {
    return false;
  }
  return (
    eventType === "task.dependency.created" ||
    eventType === "task.dependency.deleted" ||
    eventType === "task.deleted" ||
    eventType === "task.removed" ||
    eventType === "task.moved" ||
    eventType === "task.restored" ||
    eventType === "task.csv_imported" ||
    (eventType.indexOf("task.") !== 0 && eventType.indexOf("note.") !== 0)
  );
}

export function createShellRealtimeController(
  host: ShellRealtimeBridgeHost,
): RealtimeController {
  return createRealtimeController({
    onReady: (ev, initial) => {
      if (initial && host.getActiveWorkspaceId() === ev.workspaceId) {
        if (!host.consumeInitialReady?.(ev.workspaceId)) host.reloadWorkspace(ev.workspaceId);
        dispatchWorkbenchRefresh();
        dispatchDashboardRefresh();
        dispatchTimelineRefresh();
        dispatchAutomationRefresh();
        dispatchPortfoliosRefresh();
        dispatchDevFlowRefresh();
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new (window.CustomEvent ?? CustomEvent)(
            "prood:project-messages-refresh",
            { detail: {} },
          ),
        );
      }
      }
    },
    onChange: (ev) => {
      host.pushPendingEvent(ev);
      if (ev.eventType.startsWith("inbox.")) {
        dispatchWorkbenchRefresh();
        return;
      }
      if (ev.eventType === "ai.settings.updated") {
        const wsId = host.getActiveWorkspaceId();
        if (wsId) {
          host.refreshAiAvailability?.(wsId);
        }
        return;
      }
      if (ev.eventType.startsWith("project.view_tab.")) {
        dispatchViewTabsRefresh();
        return;
      }
      if (ev.eventType.startsWith("user.preferences.")) {
        dispatchPreferencesRefresh();
        return;
      }
      if (
        ev.eventType.startsWith("task_template.") ||
        ev.eventType.startsWith("project_template.")
      ) {
        dispatchTemplatesRefresh();
        return;
      }
      if (ev.eventType.startsWith("project.message.")) {
        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new (window.CustomEvent ?? CustomEvent)(
              "prood:project-messages-refresh",
              {
                detail: {
                  projectId: ev.projectId ?? null,
                  messageId: ev.messageId ?? null,
                },
              },
            ),
          );
        }
        if (
          ev.eventType === "project.message.updated" ||
          ev.eventType === "project.message.deleted" ||
          ev.eventType === "project.message.reply.updated" ||
          ev.eventType === "project.message.reply.deleted"
        ) {
          dispatchWorkbenchRefresh();
        }
        return;
      }
      if (
        ev.eventType.startsWith("task_recurrence.") ||
        ev.eventType === "task.followers.updated" ||
        ev.eventType === "task.reaction.updated" ||
        ev.eventType === "task.comment.reaction.updated"
      ) {
        host.onTaskChange?.(ev);
        return;
      }
      if (
        ev.eventType.startsWith("portfolio.") ||
        ev.eventType === "user_capacity.updated"
      ) {
        dispatchPortfoliosRefresh();
        if (typeof window !== "undefined") {
          window.dispatchEvent(new (window.Event ?? Event)("prood:overview-refresh"));
        }
        return;
      }
      if (
        ev.eventType.startsWith("project.cycle.") ||
        ev.eventType.startsWith("project.github_webhook.") ||
        ev.eventType === "github.webhook.processed" ||
        ev.eventType === "task.triage.decided"
      ) {
        dispatchDevFlowRefresh(ev.projectId ?? null);
      }
      if (
        ev.eventType.startsWith("task.") ||
        ev.eventType.startsWith("project.") ||
        ev.eventType.startsWith("workspace.member.")
      ) {
        dispatchPortfoliosRefresh();
        if (
          ev.eventType.startsWith("task.") &&
          ev.eventType !== "task.triage.decided"
        ) {
          dispatchDevFlowRefresh(ev.projectId ?? null);
          if (ev.fromProjectId && ev.fromProjectId !== ev.projectId) {
            dispatchDevFlowRefresh(ev.fromProjectId);
          }
        }
      }
      if (shouldRefreshWorkbench(ev.eventType)) {
        dispatchWorkbenchRefresh();
      }
      dispatchDashboardRefresh();
      if (shouldRefreshAutomation(ev.eventType)) {
        dispatchAutomationRefresh();
      }
      if (shouldRefreshTimelineDependencies(ev.eventType)) {
        dispatchTimelineRefresh();
      }
      const activeProjectId = host.getActiveProjectId();
      if (
        host.onTaskChange?.(ev) === "reload" ||
        (ev.eventType === "task.restored" &&
          activeProjectId !== null &&
          (!ev.projectId || ev.projectId === activeProjectId))
      ) {
        if (activeProjectId) host.reloadProject(activeProjectId);
        return;
      }
      const applied = applyRealtimeChangeToTasks(host.getTasks(), activeProjectId, ev);
      if (applied.changed) {
        host.setTasks(
          applied.tasks,
          applied.highlightedTaskId,
          ev.task ? host.formatTaskNotice(ev.task.title) : undefined,
        );
      } else if (
        ev.eventType.indexOf("task.") !== 0 &&
        ev.eventType.indexOf("note.") !== 0 &&
        ev.eventType.indexOf("project.section.") !== 0 &&
        ev.eventType.indexOf("section.") !== 0
      ) {
        if (ev.eventType === "workspace.member.updated") {
          host.refreshSession();
        } else {
          const wsId = host.getActiveWorkspaceId();
          if (wsId) {
            host.reloadWorkspace(wsId);
          }
        }
        if (
          typeof document !== "undefined" &&
          ev.eventType !== "project.archived" &&
          ev.eventType !== "project.deleted"
        ) {
          const EventCtor = document.defaultView?.Event ?? Event;
          document.dispatchEvent(new EventCtor("prood:admin-refresh"));
        }
      }
      if (applied.needsReload && activeProjectId) {
        host.reloadProject(activeProjectId);
      }
    },
    onResync: () => {
      const wsId = host.getActiveWorkspaceId();
      if (wsId) {
        host.reloadWorkspace(wsId);
      }
      host.onResync?.();
      dispatchDashboardRefresh();
      dispatchTimelineRefresh();
      dispatchWorkbenchRefresh();
      dispatchViewTabsRefresh();
      dispatchAutomationRefresh();
      dispatchPortfoliosRefresh();
      dispatchDevFlowRefresh();
      if (typeof window !== "undefined") {
        window.dispatchEvent(
          new (window.CustomEvent ?? CustomEvent)(
            "prood:project-messages-refresh",
            { detail: {} },
          ),
        );
      }
      if (typeof document !== "undefined") {
        const EventCtor = document.defaultView?.Event ?? Event;
        document.dispatchEvent(new EventCtor("prood:admin-refresh"));
      }
    },
    onRevoked: () => {
      host.refreshSession();
    },
  });
}

export interface RealtimeController {
  connect(workspaceId: WorkspaceId): void;
  close(): void;
  getLastCursor(): string | null;
}

/**
 * Manages the authenticated workspace SSE subscription with cursor tracking
 * and bounded exponential-backoff reconnection.
 */
export function createRealtimeController(
  options: RealtimeControllerOptions,
): RealtimeController {
  let activeWorkspaceId: WorkspaceId | null = null;
  let source: EventSource | null = null;
  let lastCursor: string | null = null;
  let awaitingInitialReady = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectDelayMs = 1000;
  let closedManually = false;
  let sessionGen = 0;

  const clearTimer = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const closeSource = () => {
    if (source) {
      source.close();
      source = null;
    }
  };

  const handleRevoked = () => {
    closedManually = true;
    awaitingInitialReady = false;
    clearTimer();
    closeSource();
    options.onRevoked();
  };

  const scheduleReconnect = (workspaceId: WorkspaceId) => {
    if (closedManually || activeWorkspaceId !== workspaceId) {
      return;
    }
    clearTimer();
    const delay = reconnectDelayMs;
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, 15_000);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!closedManually && activeWorkspaceId === workspaceId) {
        openStream(workspaceId);
      }
    }, delay);
  };

  const reconcileAuthorizationAndRecover = async (
    workspaceId: WorkspaceId,
    gen: number,
  ) => {
    if (typeof fetch !== "function") {
      scheduleReconnect(workspaceId);
      return;
    }
    try {
      const res = await fetch("/api/v1/me", { credentials: "same-origin" });
      if (gen !== sessionGen || closedManually || activeWorkspaceId !== workspaceId) {
        return;
      }
      if (res.status === 401 || res.status === 403) {
        handleRevoked();
        return;
      }
      if (res.ok) {
        const data = (await res.json().catch(() => null)) as {
          memberships?: Array<{ workspaceId?: string }>;
        } | null;
        if (gen !== sessionGen || closedManually || activeWorkspaceId !== workspaceId) {
          return;
        }
        if (
          Array.isArray(data?.memberships) &&
          !data.memberships.some((m) => m.workspaceId === workspaceId)
        ) {
          handleRevoked();
          return;
        }
      }
    } catch {
      // Fall through to transient reconnect backoff when /api/v1/me is unreachable
    }
    if (gen !== sessionGen || closedManually || activeWorkspaceId !== workspaceId) {
      return;
    }
    scheduleReconnect(workspaceId);
  };

  const openStream = (workspaceId: WorkspaceId) => {
    if (closedManually || typeof EventSource !== "function") {
      return;
    }
    closeSource();
    const url = lastCursor
      ? `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/events?cursor=${encodeURIComponent(lastCursor)}`
      : `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/events`;
    const es = new EventSource(url, { withCredentials: true });
    source = es;

    es.addEventListener("ready", (rawEvent) => {
      if (source !== es) return;
      reconnectDelayMs = 1000;
      const initial = awaitingInitialReady;
      awaitingInitialReady = false;
      const msg = rawEvent as MessageEvent<string>;
      try {
        const payload = JSON.parse(msg.data) as RealtimeReadyEventDto;
        const cursor = msg.lastEventId || payload.cursor;
        if (cursor) {
          lastCursor = cursor;
        }
        options.onReady?.(payload, initial);
      } catch {
        // Ignore malformed frame data
      }
    });

    es.addEventListener("change", (rawEvent) => {
      if (source !== es) return;
      reconnectDelayMs = 1000;
      const msg = rawEvent as MessageEvent<string>;
      try {
        const payload = JSON.parse(msg.data) as RealtimeChangeEventDto;
        const cursor = msg.lastEventId || payload.cursor;
        if (cursor) {
          lastCursor = cursor;
        }
        options.onChange(payload);
      } catch {
        // Ignore malformed frame data
      }
    });

    es.addEventListener("resync", (rawEvent) => {
      if (source !== es) return;
      reconnectDelayMs = 1000;
      awaitingInitialReady = false;
      const msg = rawEvent as MessageEvent<string>;
      try {
        const payload = JSON.parse(msg.data) as RealtimeResyncEventDto;
        const cursor = msg.lastEventId || payload.cursor;
        if (cursor) {
          lastCursor = cursor;
        }
        options.onResync(payload);
      } catch {
        // Ignore malformed frame data
      }
    });

    es.addEventListener("revoked", () => {
      if (source !== es) return;
      handleRevoked();
    });

    es.addEventListener("error", () => {
      if (source !== es || closedManually) return;
      if (es.readyState === 2) {
        closeSource();
        clearTimer();
        void reconcileAuthorizationAndRecover(workspaceId, sessionGen);
      }
    });
  };

  return {
    connect(workspaceId: WorkspaceId) {
      if (activeWorkspaceId === workspaceId && source && !closedManually) {
        return;
      }
      sessionGen += 1;
      closedManually = false;
      activeWorkspaceId = workspaceId;
      lastCursor = null;
      awaitingInitialReady = true;
      reconnectDelayMs = 1000;
      clearTimer();
      openStream(workspaceId);
    },

    close() {
      sessionGen += 1;
      closedManually = true;
      activeWorkspaceId = null;
      lastCursor = null;
      awaitingInitialReady = false;
      clearTimer();
      closeSource();
    },

    getLastCursor() {
      return lastCursor;
    },
  };
}
