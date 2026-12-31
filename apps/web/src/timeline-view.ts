import { httpSubmissionKey, newOperationKey } from "./submission-key.js";
import { copyTextToClipboard } from "./clipboard.js";
import { projectCompletion } from "./task-completion.js";
import { renderCalendarTools, renderTimelineTools, sectionControl } from "./timeline-tools.js";
import type { CustomFieldDefinitionDto, ProjectDto, ProjectSectionDto, TaskPlacementDto, TaskDto } from "@prood/contracts";
import type { TaskPublicId } from "@prood/domain";
import { el } from "./dom.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import { createTask, type TaskFilterState } from "./api.js";
import { projectPendingMoves } from "./task-list/pending-moves.js";
import { computeSectionReorderNeighbors, groupTasksForView, normalizeViewLayout } from "./workspace/task-view-model.js";
import { bulkEditProjectTasks, createTaskDependency, deleteTaskDependency, reorderProjectSection, reorderTask, setTaskCustomFieldValues, updateProjectSection } from "./task-api.js";

export type ScheduleViewMode = "timeline" | "calendar";

export interface ScheduleViewOptions {
  feedback?: import("./completion-feedback.js").CompletionFeedback;
  onCalendarCreate?: (iso: string) => void;
  mode: ScheduleViewMode;
  project: ProjectDto;
  tasks: readonly TaskDto[];
  placements?: readonly TaskPlacementDto[];
  sections?: ProjectSectionDto[];
  unsectioned?: ProjectSectionDto;
  customFields?: CustomFieldDefinitionDto[];
  timelinePreferenceKey?: string;
  selectedTaskId?: TaskPublicId | null;
  sectionsLoadError?: string;
  workspaceTimezone: string;
  canWrite: boolean;
  i18n: I18nInstance;
  filters?: TaskFilterState;
  onFiltersChange?: (filters: TaskFilterState) => void;
  onResetFilters?: () => void;
  onOpenShortcuts?: () => void;
  onSelectTask: (taskId: TaskPublicId) => void;
  onTaskUpdated: (task: TaskDto) => void | Promise<void>;
  onRefresh?: () => void | Promise<void>;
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
  const sections = options.sections ?? [];
  const sectionById = new Map(sections.map(section => [section.id, section]));
  const featureOpts: Parameters<TimelineFeatureModule["createScheduleView"]>[0] = {
    mode: options.mode,
    project: options.project,
    tasks: options.tasks,
    placements: options.placements,
    workspaceTimezone: options.workspaceTimezone,
    canWrite: options.canWrite,
    locale: options.i18n.getLocale(),
    t: (key: string, params?: Record<string, string | number>) =>
      options.i18n.t(key as MessageKey, params),
    onSelectTask: options.onSelectTask,
    onTaskUpdated: options.onTaskUpdated,
    customFields: options.customFields,
    onUpdateTaskCustomField: async (task, fieldId, value) => {
      const res = await setTaskCustomFieldValues(task.id, {
        expectedTaskVersion: task.version,
        values: { [fieldId]: value },
      });
      if (!res.ok) {
        if (res.status === 409) {
          await options.onRefresh?.();
        }
        return { ok: false, messageKey: res.messageKey };
      }
      await options.onRefresh?.();
      return { ok: true };
    },
    completion: projectCompletion(undefined, options.feedback, options.filters?.completion === "incomplete"),
    copyTaskLink: id => {
      const url = new URL(location.pathname, location.origin);
      url.searchParams.set("workspace", options.project.workspaceId);
      url.searchParams.set("project", options.project.id);
      url.searchParams.set("view", "timeline");
      url.searchParams.set("task", id);
      return copyTextToClipboard(url.href);
    },
    sectionActions: options.canWrite && !options.sectionsLoadError ? id => {
      const section = sectionById.get(id);
      if (!section) return;
      const expectedVersion = section.version;
      function move(direction: "up" | "down") {
        const order = options.unsectioned?.version ? [...sections, options.unsectioned] : sections;
        const neighbors = computeSectionReorderNeighbors(order, id, direction);
        return neighbors ? () => reorderProjectSection(options.project.id, id, { ...neighbors, expectedVersion }) : undefined;
      }
      return {
        rename: name => updateProjectSection(options.project.id, id, { name, expectedVersion }),
        up: move("up"), down: move("down"),
      };
    } : undefined,
    onShiftSchedules: (tasks, days) => bulkEditProjectTasks(options.project.id, {
      action: "shiftSchedule",
      taskIds: tasks.map(task => task.id),
      scheduleShift: { days, expectedVersions: Object.fromEntries(tasks.map(task => [task.id, task.version])) },
    }),
    onCalendarCreate: options.onCalendarCreate,
    newOperationKey,
    onCreateTask: options.sectionsLoadError ? undefined : async (projectId, { idempotencyKey, ...body }) => {
      const submission = httpSubmissionKey(`/api/v1/projects/${projectId}/tasks`, body, idempotencyKey);
      const result = await createTask(projectId, { ...body, idempotencyKey: submission.key });
      submission.settle(result);
      return result;
    },
    onCreateDependency: createTaskDependency,
    onDeleteDependency: deleteTaskDependency,
    timelinePreferenceKey: options.timelinePreferenceKey,
    selectedTaskId: options.selectedTaskId,
    renderToolbar: (host, tools) => renderTimelineTools(host, options, tools),
    renderCalendarTools: (host, signal) => renderCalendarTools(host, options, signal),
    sectionControl: options.mode === "timeline" && options.canWrite && !options.sectionsLoadError
      ? sectionControl(options) : undefined,
    getTimelineGroups: (move, sortBy, tasks) => groupTasksForView(
      move ? projectPendingMoves([...tasks], new Set([move])) : tasks,
      options.project, sections, { ...normalizeViewLayout(), sortBy }, options.i18n,
      undefined, options.workspaceTimezone, options.unsectioned,
    ),
    onReorder: options.sectionsLoadError ? undefined : async (id, placement) => {
      const result = await reorderTask(id, placement);
      // The server also updates descendant sections and can rebalance sibling sort keys.
      if (result.ok) await options.onRefresh?.();
      return result;
    },
    onConflictReload: options.onRefresh,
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
  return el("div", {
    cls: "prood-schedule-shell",
    ...(options.mode === "timeline"
      ? { attrs: { "data-timeline-project": options.project.id } }
      : {}),
  }, controller.element);
}
