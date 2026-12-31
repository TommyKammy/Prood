import { refreshReplayPolicy, newOperationKey } from "./submission-key.js";
import type { LocaleCode, NoteId, ProjectId, TaskPublicId, WorkspaceId } from "@prood/domain";

export interface KnowledgeViewOptions {
  workspaceId: WorkspaceId;
  userId?: string;
  projectName?: (id: ProjectId) => string | undefined;
  projectId: ProjectId | null;
  canWrite: boolean;
  locale: LocaleCode;
  t: (key: string, params?: Record<string, string | number>) => string;
  onOpenTask?: (taskId: TaskPublicId) => void;
  initialNoteId?: NoteId;
  aiNoteDraftEnabled?: boolean;
}

export interface KnowledgeViewController {
  element: HTMLElement;
  destroy(): void;
  handleRealtimeEvent(): void;
  openNote(noteId: NoteId): Promise<void>;
}

type KnowledgeFeatureModule = Awaited<ReturnType<typeof loadFeature>>;

async function loadFeature() {
  return import("@prood/feature-knowledge/browser");
}

let featureModule: KnowledgeFeatureModule | null = null;
let featurePromise: Promise<KnowledgeFeatureModule> | null = null;
let controller: KnowledgeViewController | null = null;
let controllerKey: string | null = null;
let controllerObserver: MutationObserver | null = null;
let pendingNoteId: NoteId | null = null;

/**
 * Opens a specific note in the Knowledge view. If the lazy feature or its
 * controller is not mounted yet, the request is queued and consumed by
 * `renderKnowledgeView` once the editor view exists.
 */
export function requestKnowledgeNote(noteId: NoteId): void {
  if (controller) {
    pendingNoteId = null;
    void controller.openNote(noteId);
    return;
  }
  pendingNoteId = noteId;
}

/** Disposes the current controller (used when navigating to a different project). */
export function resetKnowledgeView(): void {
  pendingNoteId = null;
  disposeController();
}

function disposeController(): void {
  controllerObserver?.disconnect();
  controllerObserver = null;
  controller?.destroy();
  controller = null;
  controllerKey = null;
}

/**
 * Loads the Nobita Knowledge editor chunk only when the Notes view is opened.
 * The eager shell never links `@nobita/element` or `@prood/feature-knowledge`.
 */
export async function ensureKnowledgeFeature(): Promise<void> {
  if (featureModule) return;
  if (!featurePromise) {
    featurePromise = loadFeature().catch((error: unknown) => {
      featurePromise = null;
      throw error;
    });
  }
  featureModule = await featurePromise;
}

export function renderKnowledgeView(options: KnowledgeViewOptions): HTMLElement {
  if (!featureModule) {
    throw new Error("Knowledge feature must be loaded before rendering");
  }
  const key = `${options.userId ?? ""}:${options.workspaceId}:${options.projectId ?? ""}:${options.canWrite ? "w" : "r"}:${options.aiNoteDraftEnabled ? "a" : "n"}:${options.locale}`;
  if (!controller || controllerKey !== key) {
    disposeController();
    const requestedNoteId = pendingNoteId;
    pendingNoteId = null;
    controller = featureModule.createKnowledgeView({
      ...options,
      newOperationKey, refreshReplayPolicy,
      ...(requestedNoteId ? { initialNoteId: requestedNoteId } : {}),
    });
    controllerKey = key;
    const element = controller.element;
    if (document.body) {
      controllerObserver = new MutationObserver(() => {
        if (element.isConnected) return;
        queueMicrotask(() => {
          if (!element.isConnected && controller?.element === element) {
            disposeController();
          }
        });
      });
      controllerObserver.observe(document.body, {
        childList: true,
        subtree: true,
      });
    }
    return element;
  }
  if (options.initialNoteId) void controller.openNote(options.initialNoteId);
  return controller.element;
}
