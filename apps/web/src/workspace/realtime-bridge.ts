import type { RealtimeChangeEventDto, TaskDto } from "@prood/contracts";
import type { ProjectId, TaskPublicId, WorkspaceId } from "@prood/domain";
import type {
  RealtimeController,
  replayRealtimeEventsOnSnapshot,
  SavedFocusState,
} from "../realtime.js";

export interface WorkspaceRealtimeBridgeCallbacks {
  getActiveWorkspaceId: () => WorkspaceId | null;
  getActiveProjectId: () => ProjectId | null;
  getTasks: () => TaskDto[];
  setTasks: (
    tasks: TaskDto[],
    highlightedTaskId?: TaskPublicId | null,
    liveNotice?: string,
  ) => void;
  reloadWorkspace: (workspaceId: WorkspaceId) => void;
  reloadProject: (projectId: ProjectId) => void;
  refreshSession: () => void;
  refreshAiAvailability?: (workspaceId: WorkspaceId) => void;
  formatTaskNotice: (title: string) => string;
  onTaskChange: (event: RealtimeChangeEventDto) => "reload" | undefined;
  onResync: () => void;
  isStillAuthenticatedFor: (workspaceId: WorkspaceId) => boolean;
}

/**
 * Coordinates lazy loading of the workspace SSE controller, pending-event
 * buffering during project snapshot fetches, and focus state preservation
 * across full re-renders.
 */
export class WorkspaceRealtimeBridge {
  private readonly callbacks: WorkspaceRealtimeBridgeCallbacks;
  private realtime: RealtimeController | null = null;
  private rtMod: typeof import("../realtime.js") | null = null;
  private realtimeLoadPromise: Promise<void> | null = null;
  private pendingRtEvents: RealtimeChangeEventDto[] | null = null;
  private activeSessionKey: string | null = null;
  private initialReady: { workspaceId: WorkspaceId; promise: Promise<void>; finish(): void } | null = null;

  constructor(callbacks: WorkspaceRealtimeBridgeCallbacks) {
    this.callbacks = callbacks;
  }

  // If the cursor arrives promptly, start the first snapshot after it. Slow
  // or unavailable streams must not block the UI. A late ready still reloads.
  private waitForCursor(workspaceId: WorkspaceId): void {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => { release = resolve; });
    const finish = () => {
      clearTimeout(timer);
      this.initialReady = null;
      release();
    };
    const timer = setTimeout(finish, 80);
    this.initialReady = { workspaceId, promise, finish };
  }

  sync(wsId: WorkspaceId | null, userId?: string | null, beforeSnapshot = false): Promise<void> | undefined {
    if (!wsId) {
      this.close();
      return;
    }
    const nextKey = `${userId ?? ""}:${wsId}`;
    if (this.activeSessionKey !== nextKey) {
      if (this.activeSessionKey !== null) this.close();
      if (beforeSnapshot && typeof EventSource === "function") this.waitForCursor(wsId);
    }
    this.activeSessionKey = nextKey;
    if (this.realtime) {
      this.realtime.connect(wsId);
      return this.initialReady?.promise;
    }
    if (!this.realtimeLoadPromise && typeof EventSource === "function") {
      this.realtimeLoadPromise = import("../realtime.js")
        .then((mod) => {
          this.rtMod = mod;
          this.realtime = mod.createShellRealtimeController({
            getActiveWorkspaceId: this.callbacks.getActiveWorkspaceId,
            getActiveProjectId: this.callbacks.getActiveProjectId,
            getTasks: this.callbacks.getTasks,
            setTasks: this.callbacks.setTasks,
            pushPendingEvent: (event) => {
              this.pendingRtEvents?.push(event);
            },
            consumeInitialReady: (id) => {
              if (this.initialReady?.workspaceId !== id) return false;
              this.initialReady.finish();
              return true;
            },
            reloadWorkspace: this.callbacks.reloadWorkspace,
            reloadProject: this.callbacks.reloadProject,
            refreshSession: this.callbacks.refreshSession,
            refreshAiAvailability: this.callbacks.refreshAiAvailability,
            formatTaskNotice: this.callbacks.formatTaskNotice,
            onTaskChange: this.callbacks.onTaskChange,
            onResync: this.callbacks.onResync,
          });
          const liveWsId = this.callbacks.getActiveWorkspaceId();
          if (liveWsId && this.callbacks.isStillAuthenticatedFor(liveWsId)) {
            this.realtime.connect(liveWsId);
          }
        })
        .finally(() => {
          this.realtimeLoadPromise = null;
        });
    }
    return this.initialReady?.promise;
  }

  close(): void {
    this.initialReady?.finish();
    this.activeSessionKey = null;
    this.realtime?.close();
  }

  beginProjectLoad(): void {
    this.pendingRtEvents = [];
  }

  clearPendingEvents(): void {
    this.pendingRtEvents = null;
  }

  consumePendingEvents(): RealtimeChangeEventDto[] | null {
    const buffered = this.pendingRtEvents;
    this.pendingRtEvents = null;
    return buffered;
  }

  replayOnSnapshot(
    tasks: readonly TaskDto[],
    projectId: ProjectId,
    events: readonly RealtimeChangeEventDto[],
  ): ReturnType<typeof replayRealtimeEventsOnSnapshot> | null {
    if (!this.rtMod) {
      return null;
    }
    return this.rtMod.replayRealtimeEventsOnSnapshot(
      tasks,
      projectId,
      events,
    );
  }

  captureFocusState(root: HTMLElement): SavedFocusState | null {
    return this.rtMod?.captureFocusState(root) ?? null;
  }

  restoreFocusState(root: HTMLElement, state: SavedFocusState | null): void {
    this.rtMod?.restoreFocusState(root, state);
  }
}
