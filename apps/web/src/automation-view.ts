export interface AutomationViewOptions {
  projectId: string;
  workspaceId?: string;
  aiRuleDraftEnabled?: boolean;
  currentUserId: string | null;
  locale?: string;
  t: (key: string, params?: Record<string, string | number>) => string;
}

export interface AutomationViewController {
  element: HTMLElement;
  destroy(): void;
  handleRealtimeEvent(): void;
  setAiRuleDraftEnabled(enabled: boolean): void;
}

type AutomationFeatureModule = Awaited<ReturnType<typeof loadFeature>>;

async function loadFeature() {
  return import("@prood/feature-automation/browser");
}

let featureModule: AutomationFeatureModule | null = null;
let featurePromise: Promise<AutomationFeatureModule> | null = null;
let controller: AutomationViewController | null = null;
let controllerProjectId: string | null = null;
let controllerWorkspaceId: string | null = null;
let controllerUserId: string | null = null;
let controllerLocale: string | null = null;
let controllerAiEnabled = false;

function disposeController(): void {
  controller?.destroy();
  controller = null;
  controllerProjectId = null;
  controllerWorkspaceId = null;
  controllerUserId = null;
  controllerLocale = null;
  controllerAiEnabled = false;
}

/**
 * Disposes the active Automation Studio controller explicitly (called on view
 * switch, shell detach, and session reset).
 */
export function disposeAutomationView(): void {
  disposeController();
}

/**
 * Updates the mounted Automation Studio's AI draft availability in place
 * without tearing down unsaved rule drafts.
 */
export function syncAutomationViewAiAvailability(enabled: boolean): void {
  const next = Boolean(enabled);
  controllerAiEnabled = next;
  controller?.setAiRuleDraftEnabled(next);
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
  const nextWorkspaceId = options.workspaceId ?? null;
  const nextAiEnabled = Boolean(options.aiRuleDraftEnabled);
  if (
    !controller ||
    controllerProjectId !== options.projectId ||
    controllerWorkspaceId !== nextWorkspaceId ||
    controllerUserId !== options.currentUserId ||
    controllerLocale !== nextLocale
  ) {
    disposeController();
    controller = featureModule.createAutomationStudioView(options);
    controllerProjectId = options.projectId;
    controllerWorkspaceId = nextWorkspaceId;
    controllerUserId = options.currentUserId;
    controllerLocale = nextLocale;
    controllerAiEnabled = nextAiEnabled;
    return controller.element;
  }
  if (controllerAiEnabled !== nextAiEnabled) {
    controllerAiEnabled = nextAiEnabled;
    controller.setAiRuleDraftEnabled(nextAiEnabled);
  }
  return controller.element;
}
