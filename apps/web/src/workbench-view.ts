import { refreshReplayPolicy, newOperationKey } from "./submission-key.js";
import { apiRequest } from "./api.js";
import type { InvestmentQueueResponse, ProjectDto } from "@prood/contracts";
import type {
  LocaleCode,
  ProjectId,
  ProjectMessageId,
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
  onOpenMessage?: (
    projectId: ProjectId,
    messageId: ProjectMessageId,
  ) => boolean | Promise<boolean> | void;
  onNavigate?: (view: WorkbenchNavigateTarget, filter?: "today" | "overdue" | "unread" | "approvals" | "completedWeek") => void;
  myTasksState?: MyTasksState;
  onMyTasksChange?: (state: MyTasksState) => void;
  inboxFilter?: InboxFilter;
  onInboxFilterChange?: (filter: InboxFilter) => void;
  inboxCategory?: import("@prood/domain").InboxCategoryFilter;
  onInboxCategoryChange?: (category: import("@prood/domain").InboxCategoryFilter) => void;
  onInvestmentRoute?: (key: string|null) => void;
  onDelivery?: (project: ProjectId,create: boolean)=>void;
  onOpenProject?: (projectId: ProjectId) => void;
  projects?: readonly ProjectDto[];
  favoriteProjectIds?: readonly ProjectId[];
  onFollowUp?: (item: import("@prood/contracts").InboxItemDto) => void;
  onCreateTask?: (date?: string, origin?: "home" | "inbox") => void;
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
  function showState(state:"loading"|"error") {
    panel.hidden = false;
    panel.dataset.pending = state;
    panel.replaceChildren(el("div",{cls:"inv-row",attrs:{role:"status"}},
      el("span",{cls:state === "error" ? "wf-warning" : "",text:i18n.t(state === "error" ? "wf.queueError" : "wf.queueLoading")}),
      state === "error" && el("button",{cls:"prood-btn-secondary",attrs:{"data-investment-retry":true},
        text:i18n.t("workbench.retry"),on:{click:()=>void refresh()}})));
  }
  showState("loading");
  let version = 0;
  let opening = false;
  const route = () => new URLSearchParams(window.location.search).get("investment");
  const buttonFor = (key:string) => Array.from(controller?.element.querySelectorAll<HTMLButtonElement>(
    "[data-investment-key]") ?? []).find(node=>node.dataset.investmentKey === key);
  // The queue may remount asynchronously on Back, especially after a reload.
  function restoreFocus(key: string) {
    const events = new AbortController();
    const stop = () => events.abort();
    const focus = () => {
      const button = buttonFor(key);
      if (queueDialog?.open || route()) return stop();
      if (!button?.isConnected || document.activeElement === button) return;
      if (document.activeElement !== document.body) return stop();
      button.focus({preventScroll:true});
      button.scrollIntoView({block:"nearest"});
    };
    const observer = new MutationObserver(focus);
    observer.observe(document.body,{childList:true,subtree:true});
    for (const event of ["pointerdown","keydown","wheel","popstate"]) {
      window.addEventListener(event,stop,{signal:events.signal,capture:true});
    }
    const timer = window.setTimeout(stop,1500);
    events.signal.onabort = () => { observer.disconnect(); clearTimeout(timer); };
    focus();
  }
  async function refresh() {
    const current = ++version;
    if (panel.dataset.pending === "error") {
      showState("loading");
      controller?.updateQueue(panel);
    }
    const res = await apiRequest<InvestmentQueueResponse>("/api/v1/workspaces/" + workspaceId + "/investment-queue");
    if (signal.aborted || current !== version) return;
    const previous = panel.dataset.pending;
    const wasHidden = panel.hidden;
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement.dataset.investmentKey : null;
    panel.replaceChildren();
    if (!res.ok) {
      showState("error");
      controller?.updateQueue(panel);
      return;
    }
    const items = res.data.items;
    panel.hidden = !items.length;
    const isAlert = (type:string) => type === "late" || type === "milestone";
    const pending = items.filter(item=>!isAlert(item.type)).length;
    panel.dataset.pending = String(pending);
    const heading = el("div",{cls:"inv-row"},el("strong",{text:i18n.t("inv.workflow")}));
    for (const type of ["review","decision","returned","requestChange","late","milestone"] as const) {
      const count = items.filter(i=>i.type === type).length;
      if (count) heading.append(el("span",{cls:"inv-tag " + (isAlert(type) ? "inv-red" : type === "returned" ? "inv-amber" : "inv-blue"),
        text:i18n.t(`wf.${type}`) + " " + count}));
    }
    if (items.length) panel.append(heading);
    for (const item of items) {
      // Match a live, authorized queue entry. Never trust display text or IDs from the address bar.
      const key = [item.portfolio,item.quarter,item.revision,item.type,item.itemId ?? item.project ?? ""].join(".");
      const open = async (restore = false) => {
        if (opening || queueDialog?.open || signal.aborted) return;
        opening = true;
        try {
          let dialog: HTMLDialogElement;
          let delivery: (()=>void) | undefined;
          // Delivery navigation must wait until the modal history entry has been popped.
          const afterClose = () => delivery ? delivery() : restoreFocus(key);
          if (item.type === "late" && item.project) {
            const reports = await import("./planning.js");
            if (signal.aborted || (restore && route() !== key)) return;
            dialog = reports.reports({id:item.project,workspaceId,
              name:options.projects?.find(p=>p.id === item.project)?.name ?? item.name},i18n,false,refresh);
          } else {
            const portfolios = await listPortfolios(workspaceId);
            const p = portfolios.ok && portfolios.data.portfolios.find(p=>p.id === item.portfolio);
            if (!p) return;
            const mod = await import("./investment-view.js");
            if (signal.aborted || (restore && route() !== key)) return;
            const deliver = options.onDelivery;
            dialog = mod.investments(p,userId as UserId,options.projects ?? [],i18n,item,
              deliver && ((project,create) => { delivery = () => deliver(project,create); }));
          }
          if (!dialog.open) return;
          queueDialog = dialog;
          if (!restore) {
            options.onInvestmentRoute?.(key);
            // Mark only the entry we just pushed. The marker survives reload, not shared links.
            if (route() === key) history.replaceState({...history.state,investmentDialog:key},"");
          }
          // The shell can replace the queue while the modal remains open.
          const onPop = () => {
            if (!dialog.open || route() === key) return;
            if (dialog.dispatchEvent(new Event("cancel",{cancelable:true}))) dialog.close();
            else history.forward();
          };
          window.addEventListener("popstate",onPop,true);
          dialog.addEventListener("close",()=>{
            window.removeEventListener("popstate",onPop,true);
            if (queueDialog !== dialog) return;
            queueDialog = undefined;
            if (route() === key) {
              if (history.state?.investmentDialog === key) {
                window.addEventListener("popstate",afterClose,{once:true});
                history.back();
                return;
              }
              options.onInvestmentRoute?.(null);
            }
            afterClose();
          },{once:true});
        } finally { opening = false; }
      };
      const warning = isAlert(item.type);
      panel.append(el("button",{cls:"prood-week-card",attrs:{"data-investment-notice":item.type,"data-investment-key":key},
        on:{click:()=>void open()}},el("span",{text:item.name}),
        el("small",{text:item.quarter + " · v" + item.revision}),
        el("strong",{cls:warning ? "wf-warning" : item.type === "returned" ? "wf-returned" : "wf-pending",
          text:[(warning ? "⚠ " : "") + i18n.t(`wf.${item.type}`),item.item ?? options.projects?.find(p=>p.id===item.project)?.name].filter(Boolean).join(" · ")}),"›"));
      if (route() === key && !queueDialog?.open) void open(true);
    }
    if (wasHidden !== panel.hidden || previous !== panel.dataset.pending) controller?.updateQueue(panel);
    if (focused) buttonFor(focused)?.focus({preventScroll:true});
  }
  window.addEventListener("popstate",()=>{ if (route()) void refresh(); },{signal});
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
    newOperationKey, refreshReplayPolicy,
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
    ...(options.onOpenMessage ? { onOpenMessage: options.onOpenMessage } : {}),
    ...(options.onNavigate ? { onNavigate: options.onNavigate } : {}),
    ...(options.myTasksState && { myTasksState: options.myTasksState }),
    ...(options.onMyTasksChange && { onMyTasksChange: options.onMyTasksChange }),
    ...(options.inboxFilter && { inboxFilter: options.inboxFilter }),
    ...(options.onInboxFilterChange && { onInboxFilterChange: options.onInboxFilterChange }),
    ...(options.inboxCategory && { inboxCategory: options.inboxCategory }),
    ...(options.onInboxCategoryChange && { onInboxCategoryChange: options.onInboxCategoryChange }),
    ...(options.projects ? { projects: options.projects } : {}),
    ...(options.favoriteProjectIds ? { favoriteProjectIds: options.favoriteProjectIds } : {}),
    ...(options.onCreateTask ? { onCreateTask: options.onCreateTask } : {}),
    ...(options.onAddMyTask ? { onAddMyTask: options.onAddMyTask } : {}),
    ...(options.hasUnsavedTask ? { hasUnsavedTask: options.hasUnsavedTask } : {}),
    onEditMyTask: (_project, task, change) => {
      if (options.hasUnsavedTask?.(task.id)) {
        return Promise.resolve({ ok: false, status: 0, code: "UNSAVED", messageKey: "taskPane.unsavedBlocked" });
      }
      return change === "toggle"
        ? projectCompletion(undefined, options.feedback, options.myTasksState?.completion !== "all")(task).toggle()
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
