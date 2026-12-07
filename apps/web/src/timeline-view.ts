import type { ProjectDto, ProjectSectionDto, TaskDto } from "@prood/contracts";
import type { TaskPublicId } from "@prood/domain";
import { el } from "./dom.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import type { TaskFilterState } from "./api.js";
import { renderFilterBar } from "./task-list.js";

export type ScheduleViewMode = "timeline" | "calendar";

export interface ScheduleViewOptions {
  mode: ScheduleViewMode;
  project: ProjectDto;
  tasks: readonly TaskDto[];
  sections?: ProjectSectionDto[];
  workspaceTimezone: string;
  canWrite: boolean;
  i18n: I18nInstance;
  filters?: TaskFilterState;
  onFiltersChange?: (filters: TaskFilterState) => void;
  onResetFilters?: () => void;
  onSelectTask: (taskId: TaskPublicId) => void;
  onTaskUpdated: (task: TaskDto) => void;
  onConflictReload?: () => void;
}

export interface ScheduleViewController {
  element: HTMLElement;
  update(next: Parameters<TimelineFeatureModule["createScheduleView"]>[0]): void;
  handleRealtimeEvent(): void;
  destroy(): void;
}

type TimelineFeatureModule = Awaited<ReturnType<typeof loadFeature>>;

async function loadFeature() {
  return import("@prood/feature-timeline/browser");
}

let featureModule: TimelineFeatureModule | null = null;
let featurePromise: Promise<TimelineFeatureModule> | null = null;
let controller: ScheduleViewController | null = null;
let controllerObserver: MutationObserver | null = null;
let criticalA11yObserver: MutationObserver | null = null;
let criticalA11yI18n: I18nInstance | null = null;

/**
 * Adds an explicit, non-color critical-path description to the timeline DOM.
 * The feature paints critical bars/stripes with tokens; this annotation gives
 * assistive technology the same information without relying on color.
 */
function annotateCriticalPath(root: HTMLElement, i18n: I18nInstance): void {
  const suffix = i18n.t("timeline.criticalPath" as MessageKey);
  root
    .querySelectorAll<HTMLElement>('.prood-timeline-bar[data-critical="true"]')
    .forEach((bar) => {
      const base =
        bar.getAttribute("data-critical-base-label") ??
        bar.getAttribute("aria-label") ??
        "";
      if (!bar.hasAttribute("data-critical-base-label")) {
        bar.setAttribute("data-critical-base-label", base);
      }
      bar.setAttribute("aria-label", `${base} — ${suffix}`);
    });
  root
    .querySelectorAll<HTMLElement>(
      ".prood-timeline-rail-row.is-critical .prood-timeline-rail-btn",
    )
    .forEach((button) => {
      const base =
        button.getAttribute("data-critical-base-label") ??
        button.getAttribute("aria-label") ??
        button.textContent ??
        "";
      if (!button.hasAttribute("data-critical-base-label")) {
        button.setAttribute("data-critical-base-label", base);
      }
      button.setAttribute("aria-label", `${base} — ${suffix}`);
    });
}

function observeCriticalPath(root: HTMLElement, i18n: I18nInstance): void {
  criticalA11yI18n = i18n;
  annotateCriticalPath(root, i18n);
  if (criticalA11yObserver || typeof MutationObserver !== "function") return;
  criticalA11yObserver = new MutationObserver(() => {
    if (criticalA11yI18n) {
      annotateCriticalPath(root, criticalA11yI18n);
    }
  });
  criticalA11yObserver.observe(root, { childList: true, subtree: true });
}

function disposeController(): void {
  controllerObserver?.disconnect();
  controllerObserver = null;
  criticalA11yObserver?.disconnect();
  criticalA11yObserver = null;
  criticalA11yI18n = null;
  controller?.destroy();
  controller = null;
}

/**
 * Loads the Timeline & Calendar feature chunk on demand.
 * The eager shell never links `@prood/feature-timeline`.
 */
export async function ensureTimelineFeature(): Promise<void> {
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
 * Returns the Timeline / Calendar view wrapped with the shared 15a filter bar,
 * retaining the underlying controller across shell re-renders so zoom, pan,
 * scroll position, and keyboard focus survive SSE updates.
 */
export function renderTimelineView(options: ScheduleViewOptions): HTMLElement {
  if (!featureModule) {
    throw new Error("Timeline feature must be loaded before rendering");
  }
  const featureOpts = {
    mode: options.mode,
    project: options.project,
    tasks: options.tasks,
    workspaceTimezone: options.workspaceTimezone,
    canWrite: options.canWrite,
    locale: options.i18n.getLocale(),
    t: (key: string, params?: Record<string, string | number>) =>
      options.i18n.t(key as MessageKey, params),
    onSelectTask: options.onSelectTask,
    onTaskUpdated: options.onTaskUpdated,
    onConflictReload: options.onConflictReload,
  };
  if (!controller) {
    controller = featureModule.createScheduleView(featureOpts);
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
  } else {
    controller.update(featureOpts);
  }
  observeCriticalPath(controller.element, options.i18n);
  const filterBar = renderFilterBar({
    project: options.project,
    sections: options.sections,
    i18n: options.i18n,
    filters: options.filters,
    onFiltersChange: options.onFiltersChange,
    onResetFilters: options.onResetFilters,
  });
  return el("div", { cls: "prood-schedule-shell" }, filterBar, controller.element);
}
