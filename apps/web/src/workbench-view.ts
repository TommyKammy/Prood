import { apiRequest } from "./api.js";
import type { InvestmentQueueResponse, ProjectDto } from "@prood/contracts";
import type {
  LocaleCode,
  ProjectId,
  UserId,
  TaskPublicId,
  WorkspaceId,
  WorkspaceRole,
} from "@prood/domain";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import { projectCompletion } from "./task-completion.js";
import { el } from "./dom.js";
import { isValidEntityId } from "@prood/domain";
import { listPortfolios, getPortfolioRollup, updateTask } from "./task-api.js";

export type WorkbenchViewMode = "home" | "my-tasks" | "inbox" | "trash";
export type WorkbenchNavigateTarget = "inbox" | "my-tasks";

export interface WorkbenchViewOptions {
  feedback?: import("./completion-feedback.js").CompletionFeedback;
  personal?: FeatureOptions["personal"];
  onSavedSearch?: (name: string) => void;
  onBookmarks?: () => void;
  onWorkload?: () => void;
  onPortfolio?: (id: string) => void;
  mode: WorkbenchViewMode;
  workspaceId: WorkspaceId;
  workspaceRole?: WorkspaceRole | null;
  userId?: string | null;
  i18n: I18nInstance;
  onOpenTask: (taskId: TaskPublicId) => void;
  onNavigate?: (view: WorkbenchNavigateTarget, filter?: "today" | "overdue" | "unread" | "completedWeek") => void;
  myTasksState?: MyTasksState;
  onMyTasksChange?: (state: MyTasksState) => void;
  inboxFilter?: InboxFilter;
  onInboxFilterChange?: (filter: InboxFilter) => void;
  onOpenProject?: (projectId: ProjectId) => void;
  projects?: readonly ProjectDto[];
  favoriteProjectIds?: readonly ProjectId[];
  onFollowUp?: (item: import("@prood/contracts").InboxItemDto) => void;
  onCreateTask?: (date: string) => void;
  onAddMyTask?: (date?: string) => void;
  hasUnsavedTask?: (id: TaskPublicId) => boolean;
}

type WorkbenchFeatureModule = Awaited<ReturnType<typeof loadFeature>>;
type FeatureOptions = Parameters<
  WorkbenchFeatureModule["createWorkbenchView"]
>[0];
type FeatureController = ReturnType<
  WorkbenchFeatureModule["createWorkbenchView"]
>;
export type MyTasksState = NonNullable<FeatureOptions["myTasksState"]>;
export type InboxFilter = NonNullable<FeatureOptions["inboxFilter"]>;

async function loadFeature() {
  return import("@prood/feature-workbench/browser");
}

let featureModule: WorkbenchFeatureModule | null = null;
let featurePromise: Promise<WorkbenchFeatureModule> | null = null;
let controller: FeatureController | null = null;
let controllerKey = "";

/**
 * Loads the collaboration workbench feature chunk on demand. The eager shell
 * never links `@prood/feature-workbench`; both this wrapper and the feature
 * package are reached through dynamic import().
 */
export async function ensureWorkbenchFeature(): Promise<void> {
  if (featureModule) return;
  if (!featurePromise) {
    featurePromise = loadFeature().catch((error: unknown) => {
      featurePromise = null;
      throw error;
    });
  }
  featureModule = await featurePromise;
}

let queueDialog: HTMLDialogElement | undefined;
let queueEvents: AbortController | undefined;
let refreshQueue: (()=>void) | undefined;

function investmentQueue(options: WorkbenchViewOptions,signal: AbortSignal) {
  const { workspaceId,userId,mode,i18n } = options;
  refreshQueue = undefined;
  if (!userId || options.workspaceRole === "viewer" || (mode !== "inbox" && mode !== "home")) return;
  const panel = el("section",{cls:"wf-queue"});
  panel.hidden = true;
  let version = 0;
  async function refresh() {
    const current = ++version;
    const res = await apiRequest<InvestmentQueueResponse>("/api/v1/workspaces/" + workspaceId + "/investment-queue");
    if (signal.aborted || current !== version) return;
    panel.replaceChildren();
    panel.hidden = !res.ok || !res.data.items.length;
    if (!res.ok || panel.hidden) return;
    panel.append(el("strong",{text:i18n.t("inv.workflow") + " · " + res.data.items.length}));
    for (const item of res.data.items) {
      const open = async () => {
        const portfolios = await listPortfolios(workspaceId);
        const p = portfolios.ok && portfolios.data.portfolios.find(p=>p.id === item.portfolio);
        if (!p) { void refresh(); return; }
        const mod = await import("./investment-view.js");
        if (!signal.aborted && !queueDialog?.open) {
          queueDialog = mod.investments(p,userId as UserId,options.projects ?? [],i18n,item);
        }
      };
      panel.append(el("button",{cls:"prood-week-card",attrs:{"data-investment-notice":item.type},
        on:{click:()=>void open()}},el("span",{text:item.name}),
        el("small",{text:item.quarter + " · v" + item.revision}),
        el("strong",{text:[i18n.t(`wf.${item.type}`),item.item ?? options.projects?.find(p=>p.id===item.project)?.name].filter(Boolean).join(" · ")}),"›"));
    }
  }
  refreshQueue = refresh;
  for (const event of ["focus","prood:investment-change","prood:portfolios-refresh"]) {
    window.addEventListener(event,refresh,{signal});
  }
  void refresh();
  return panel;
}

/** Renders Home / My tasks / Inbox / Trash, retaining state across shell re-renders. */
export function renderWorkbenchView(options: WorkbenchViewOptions): HTMLElement {
  if (!featureModule) {
    throw new Error("Workbench feature must be loaded before rendering");
  }
  const pinned = options.personal?.read("pf-pin")[0];
  let pinnedPortfolio: HTMLButtonElement | undefined;
  if (options.mode === "home" && typeof pinned === "string" && isValidEntityId("ptf", pinned)) {
    const card = el("button", { cls: "prood-week-card", attrs: { "data-pf-home": true },
      text: options.i18n.t("portfolios.tab.portfolios"), on: { click: () => options.onPortfolio?.(pinned) } });
    pinnedPortfolio = card;
    void getPortfolioRollup(options.workspaceId, pinned, { summaryOnly: true }).then(result => {
      if (!result.ok) {
        card.textContent = options.i18n.t("pf.unavailable");
        card.after(el("button", { cls: "prood-btn-secondary", text: options.i18n.t("pf.unpin"),
          on: { click: e => {
            if (options.personal?.read("pf-pin")[0] === pinned && options.personal.write("pf-pin", [])) {
              card.remove();
              (e.currentTarget as HTMLElement).remove();
            }
          } } }));
        return;
      }
      const { portfolio, totals } = result.data;
      card.replaceChildren(el("span", { text: portfolio.name }),
        el("small", { text: options.i18n.t("portfolios.kpi.overdueTasks") + " " + totals.overdueTasks }),
        el("strong", { text: totals.totalTasks ? totals.completionPct + "%" : "—" }), "›");
    });
  }
  queueEvents?.abort();
  queueEvents = new AbortController();
  const featureOptions: FeatureOptions = {
    investmentQueue: investmentQueue(options,queueEvents.signal),
    pinnedPortfolio,
    mode: options.mode,
    personal: options.personal,
    onSavedSearch: options.onSavedSearch,
    onBookmarks: options.onBookmarks,
    onWorkload: options.onWorkload,
    onRequests: () => void import("./planning.js").then(m => m.requests(options.workspaceId, options.i18n)),
    userId: options.userId,
    onFollowUp: options.onFollowUp,
    workspaceId: options.workspaceId,
    ...(options.workspaceRole !== undefined
      ? { workspaceRole: options.workspaceRole }
      : {}),
    locale: options.i18n.getLocale() as LocaleCode,
    t: (key: string, params?: Record<string, string | number>) =>
      options.i18n.t(key as MessageKey, params),
    onOpenTask: options.onOpenTask,
    ...(options.onNavigate ? { onNavigate: options.onNavigate } : {}),
    ...(options.myTasksState && { myTasksState: options.myTasksState }),
    ...(options.onMyTasksChange && { onMyTasksChange: options.onMyTasksChange }),
    ...(options.inboxFilter && { inboxFilter: options.inboxFilter }),
    ...(options.onInboxFilterChange && { onInboxFilterChange: options.onInboxFilterChange }),
    ...(options.projects ? { projects: options.projects } : {}),
    ...(options.favoriteProjectIds ? { favoriteProjectIds: options.favoriteProjectIds } : {}),
    ...(options.onCreateTask ? { onCreateTask: options.onCreateTask } : {}),
    ...(options.onAddMyTask ? { onAddMyTask: options.onAddMyTask } : {}),
    onEditMyTask: (project, task, change) => {
      if (options.hasUnsavedTask?.(task.id)) {
        return Promise.resolve({ ok: false, status: 0, code: "UNSAVED", messageKey: "taskPane.unsavedBlocked" });
      }
      return change === "toggle"
        ? projectCompletion(project, undefined, options.feedback, options.myTasksState?.completion !== "all")(task).toggle()
        : updateTask(task.id, { ...change, expectedVersion: task.version });
    },
    ...(options.onOpenProject ? { onOpenProject: options.onOpenProject } : {}),
  };
  const key = `${options.userId ?? ""}:${options.mode}:${options.workspaceId}`;
  if (!controller || key !== controllerKey) {
    controller?.destroy();
    controller = featureModule.createWorkbenchView(featureOptions);
    controllerKey = key;
  } else {
    controller.update(featureOptions);
  }
  return controller.element;
}

/** Returns true when a cached controller already matches the requested workbench scope. */
export function hasWorkbenchView(
  mode: WorkbenchViewMode,
  workspaceId: WorkspaceId,
  userId?: string | null,
): boolean {
  return controller !== null && controllerKey === `${userId ?? ""}:${mode}:${workspaceId}`;
}

/** Synchronize sidebar changes without refetching the home summary. */
export function updateHomeProjects(projects: readonly ProjectDto[], ids: readonly ProjectId[]): void {
  controller?.updateHomeProjects(projects, ids);
}

/** Triggers a silent background refresh on the active cached workbench controller. */
export function refreshWorkbenchView(): void {
  refreshQueue?.();
  controller?.refresh();
}

export function hasMyTaskChanges() { return !!controller?.hasMyTaskChanges(); }
export function confirmMyTaskLeave() { return controller?.confirmMyTaskLeave() ?? null; }
export function myTaskCreationContext() { return controller?.creationContext(); }

/** Disposes the cached workbench controller (workspace/session teardown). */
export function destroyWorkbenchView(): void {
  controller?.destroy();
  queueDialog?.close();
  queueDialog = undefined;
  queueEvents?.abort();
  refreshQueue = undefined;
  controller = null;
  controllerKey = "";
}
