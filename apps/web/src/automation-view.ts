export interface AutomationViewOptions {
  projectId: string;
  currentUserId: string | null;
  t: (key: string, params?: Record<string, string | number>) => string;
}

export interface AutomationViewController {
  element: HTMLElement;
  destroy(): void;
  handleRealtimeEvent(): void;
}

type AutomationFeatureModule = Awaited<ReturnType<typeof loadFeature>>;

async function loadFeature() {
  return import("@prood/feature-automation/browser");
}

let featureModule: AutomationFeatureModule | null = null;
let featurePromise: Promise<AutomationFeatureModule> | null = null;
let controller: AutomationViewController | null = null;
let controllerProjectId: string | null = null;
let controllerObserver: MutationObserver | null = null;

function disposeController(): void {
  controllerObserver?.disconnect();
  controllerObserver = null;
  controller?.destroy();
  controller = null;
  controllerProjectId = null;
}

/**
 * Loads the Automation Studio lazily only when the Automation tab is opened.
 * The eager shell never links `@prood/feature-automation/browser`.
 */
export async function ensureAutomationFeature(): Promise<void> {
  if (featureModule) return;
  if (!featurePromise) {
    featurePromise = loadFeature().catch((error: unknown) => {
      featurePromise = null;
      throw error;
    });
  }
  featureModule = await featurePromise;
}

/**
 * Returns the retained Automation Studio element across shell re-renders
 * and disposes it automatically when removed from the document.
 */
export function renderAutomationView(
  options: AutomationViewOptions,
): HTMLElement {
  if (!featureModule) {
    throw new Error("Automation feature must be loaded before rendering");
  }
  if (!controller || controllerProjectId !== options.projectId) {
    disposeController();
    controller = featureModule.createAutomationStudioView(options);
    controllerProjectId = options.projectId;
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
