export interface AutomationViewOptions {
  projectId: string;
  currentUserId: string | null;
  locale?: string;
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
let controllerUserId: string | null = null;
let controllerLocale: string | null = null;

function disposeController(): void {
  controller?.destroy();
  controller = null;
  controllerProjectId = null;
  controllerUserId = null;
  controllerLocale = null;
}

/**
 * Disposes the active Automation Studio controller explicitly (called on view
 * switch, shell detach, and session reset).
 */
export function disposeAutomationView(): void {
  disposeController();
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
 * when project, user, and locale are unchanged; recreates on changes so
 * locale switches and session switches re-render cleanly.
 */
export function renderAutomationView(
  options: AutomationViewOptions,
): HTMLElement {
  if (!featureModule) {
    throw new Error("Automation feature must be loaded before rendering");
  }
  const nextLocale = options.locale ?? options.t("automation.title");
  if (
    !controller ||
    controllerProjectId !== options.projectId ||
    controllerUserId !== options.currentUserId ||
    controllerLocale !== nextLocale
  ) {
    disposeController();
    controller = featureModule.createAutomationStudioView(options);
    controllerProjectId = options.projectId;
    controllerUserId = options.currentUserId;
    controllerLocale = nextLocale;
    return controller.element;
  }
  return controller.element;
}
