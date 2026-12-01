import type { TaskFilterState } from "./api.js";

export interface DashboardViewOptions {
  projectId: string;
  t: (key: string, params?: Record<string, string | number>) => string;
  onDrilldown: (filters: TaskFilterState) => void;
}

export interface DashboardViewController {
  element: HTMLElement;
  destroy(): void;
  handleRealtimeEvent(): void;
}

type DashboardFeatureModule = Awaited<ReturnType<typeof loadFeature>>;

async function loadFeature() {
  return import("@prood/feature-dashboard/browser");
}

let featureModule: DashboardFeatureModule | null = null;
let featurePromise: Promise<DashboardFeatureModule> | null = null;
let controller: DashboardViewController | null = null;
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
 * Loads the GridStack/ECharts dashboard only when the Dashboard view is opened.
 * The eager shell never links this module.
 */
export async function ensureDashboardFeature(): Promise<void> {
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
 * Returns the retained dashboard element. It is intentionally reused across
 * shell re-renders so GridStack/ECharts instances survive, and it destroys
 * itself once the shell removes it from the document (view switch).
 */
export function renderDashboardView(
  options: DashboardViewOptions,
): HTMLElement {
  if (!featureModule) {
    throw new Error("Dashboard feature must be loaded before rendering");
  }
  if (!controller || controllerProjectId !== options.projectId) {
    disposeController();
    controller = featureModule.createDashboardView(options);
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
