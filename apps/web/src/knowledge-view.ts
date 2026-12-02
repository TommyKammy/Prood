import type { LocaleCode, ProjectId, TaskPublicId, WorkspaceId } from "@prood/domain";

export interface KnowledgeViewOptions {
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  canWrite: boolean;
  locale: LocaleCode;
  t: (key: string, params?: Record<string, string | number>) => string;
  onOpenTask?: (taskId: TaskPublicId) => void;
}

export interface KnowledgeViewController {
  element: HTMLElement;
  destroy(): void;
  handleRealtimeEvent(): void;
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
  const key = `${options.workspaceId}:${options.projectId ?? ""}:${options.canWrite ? "w" : "r"}:${options.locale}`;
  if (!controller || controllerKey !== key) {
    disposeController();
    controller = featureModule.createKnowledgeView(options);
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
  return controller.element;
}
