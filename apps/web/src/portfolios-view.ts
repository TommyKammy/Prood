import { PortfolioItem } from "./portfolio-item.js";
import { createNavIcon } from "./nav-icons.js";
import { PortfolioSummary } from "./portfolio-summary.js";
import { currentQuarter, readPortfolioPage, writePortfolioPage, planRoute, outlookRoute,
  type PortfolioPage, type PortfolioSurface } from "./portfolio-route.js";
import { PortfolioReview, metricField, metricLabel } from "./portfolio-review.js";
import { actualSummary } from "./hours.js";
import type {
  CreatePortfolioRequest,
  DeletePortfolioResponse,
  MemberWorkloadDto,
  PortfolioDto,
  PortfolioOutlook,
  PortfolioListResponse,
  PortfolioMetric,
  PortfolioResponse,
  PortfolioRollupResponse,
  ProjectDto,
  SetPortfolioProjectsRequest,
  UpdatePortfolioRequest,
  UpsertUserCapacityRequest,
  UserCapacityListResponse,
  UserCapacityResponse,
  WorkspaceWorkloadResponse,
  WorkloadPeriod,
} from "@prood/contracts";
import {
  formatCustomFieldNumber,
  getTaskDueWeekBounds, canWriteProjectTasks,
  MAX_CAPACITY_HOURS,
  MAX_CAPACITY_TASKS,
  MAX_DEFAULT_TASK_HOURS,
  MIN_CAPACITY_HOURS,
  MIN_CAPACITY_TASKS,
  MIN_DEFAULT_TASK_HOURS,
  PORTFOLIO_COLORS,
  type PortfolioColor,
  type PortfolioId,

  type ProjectId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
  type WorkspaceRole,
} from "@prood/domain";
import { apiRequest, type ApiCallResult } from "./api.js";
import { alertBanner, el } from "./dom.js";
import { captureFocusState, restoreFocusState } from "./realtime.js";

function loadingEl(t: I18nInstance["t"]): HTMLElement {
  return el("p", { cls: "prood-count", text: t("auth.loading") });
}
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import {
  createPortfolio,
  deletePortfolio,
  getPortfolioRollup,
  getWorkspaceWorkload,
  listPortfolios,
  listUserCapacities,
  setPortfolioProjects,
  updatePortfolio,
  upsertUserCapacity,
} from "./task-api.js";

export type PortfoliosSubTab = "portfolios" | "workload";

export interface PortfoliosViewApi {
  listPortfolios: (
    workspaceId: WorkspaceId,
  ) => Promise<ApiCallResult<PortfolioListResponse>>;
  createPortfolio: (
    workspaceId: WorkspaceId,
    body: CreatePortfolioRequest,
  ) => Promise<ApiCallResult<PortfolioResponse>>;
  updatePortfolio: (
    workspaceId: WorkspaceId,
    portfolioId: PortfolioId,
    body: UpdatePortfolioRequest,
  ) => Promise<ApiCallResult<PortfolioResponse>>;
  deletePortfolio: (
    workspaceId: WorkspaceId,
    portfolioId: PortfolioId,
    expectedVersion?: number,
  ) => Promise<ApiCallResult<DeletePortfolioResponse>>;
  setPortfolioProjects: (
    workspaceId: WorkspaceId,
    portfolioId: PortfolioId,
    body: SetPortfolioProjectsRequest,
  ) => Promise<ApiCallResult<PortfolioResponse>>;
  getPortfolioRollup: (
    workspaceId: WorkspaceId,
    portfolioId: PortfolioId,
    params?: { asOfDate?: string; includeSubtasks?: boolean; metric?: PortfolioMetric; detailProject?: string },
  ) => Promise<ApiCallResult<PortfolioRollupResponse>>;
  listUserCapacities: (
    workspaceId: WorkspaceId,
  ) => Promise<ApiCallResult<UserCapacityListResponse>>;
  upsertUserCapacity: (
    workspaceId: WorkspaceId,
    userId: UserId,
    body: UpsertUserCapacityRequest,
  ) => Promise<ApiCallResult<UserCapacityResponse>>;
  getWorkspaceWorkload: (
    workspaceId: WorkspaceId,
    params?: {
      portfolioId?: PortfolioId;
      allocation?: "deadline" | "workdays";
      period?: WorkloadPeriod;
      detailUserId?: UserId;
      detailGroup?: "unassigned" | "previous";
      asOfDate?: string;
      includeSubtasks?: boolean;
    },
  ) => Promise<ApiCallResult<WorkspaceWorkloadResponse>>;
}

export interface PortfoliosViewContext {
  workspaceId: WorkspaceId;
  workspaceRole: WorkspaceRole | null;
  userId: UserId;
  projects: readonly ProjectDto[];
}

export interface PortfoliosViewOptions extends PortfoliosViewContext {
  initialPeriod?: string | null;
  initialRoute?: URLSearchParams;
  personal?: Pick<import("./workspace/personal-sync.js").PersonalSync, "read" | "write">;
  onRouteChange?: (push?: boolean) => void;
  i18n: I18nInstance;
  onDelivery?: (project: ProjectId,create: boolean)=>void;
  onSelectProject?: (projectId: ProjectId) => void;
  onOpenTask?: (taskId: TaskPublicId) => void;
  api?: Partial<PortfoliosViewApi>;
}

function validPeriod(value?: string | null): WorkloadPeriod | null {
  return value === "this_week" || value === "next_week" || value === "none" || value === "all" ? value : null;
}

function isViewerRole(role: WorkspaceRole | null): boolean {
  return role === null || role === "viewer";
}

function canEditMemberCapacity(
  workspaceRole: WorkspaceRole | null,
  actorUserId: UserId,
  targetUserId: UserId,
): boolean {
  if (workspaceRole === "admin") {
    return true;
  }
  if (workspaceRole === "member") {
    return actorUserId === targetUserId;
  }
  return false;
}

function resolveApiMessage(
  i18n: I18nInstance,
  messageKey: string | undefined,
): string {
  if (!messageKey) {
    return i18n.t("error.generic");
  }
  return i18n.t(messageKey as MessageKey);
}

/**
 * CSP-safe, lazily loaded workspace Portfolios & Capacity view.
 *
 * Uses `el()` DOM builders and CSS classes exclusively (no `innerHTML`, no
 * inline `style` attributes) and guards every async response with sequence
 * counters (`UI-01`) and `destroyed` / `document` checks so cross-workspace
 * or post-teardown responses never mutate stale DOM.
 */
export class PortfoliosViewController {
  readonly element: HTMLElement;

  private i18n: I18nInstance;
  private workspaceId: WorkspaceId;
  private workspaceRole: WorkspaceRole | null;
  private userId: UserId;
  private projects: readonly ProjectDto[];
  private readonly onDelivery?: PortfoliosViewOptions["onDelivery"];
  private readonly onSelectProject?: (projectId: ProjectId) => void;
  private readonly onOpenTask?: (taskId: TaskPublicId) => void;
  private readonly api: PortfoliosViewApi;
  private readonly listeners = new AbortController();

  private activeTab: PortfoliosSubTab = "portfolios";
  private portfolios: PortfolioDto[] = [];
  private archived: PortfolioDto[] = [];
  private portfoliosLoading = true;
  private selectedPortfolioId: PortfolioId | null = null;
  private rollup: PortfolioRollupResponse | null = null;
  private rollupLoading = false;
  private includeSubtasks = true;

  private workload: WorkspaceWorkloadResponse | null = null;
  private workloadLoading = false;
  private distribute = false;
  private allocationKey() { return "prood:workdays:" + this.userId + ":" + this.workspaceId; }
  private restoreAllocation() {
    try { this.distribute = localStorage.getItem(this.allocationKey()) === "1"; }
    catch { this.distribute = false; }
  }
  private workloadPeriod: WorkloadPeriod = "this_week";
  private detailUserId: UserId | null = null;
  private detailGroup?: "unassigned" | "previous";
  private readonly onRouteChange?: (push?: boolean) => void;
  private readonly personal?: PortfoliosViewOptions["personal"];

  private page?: PortfolioPage;
  private surface?: Pick<PortfolioSurface<PortfolioPage>,"host"|"canLeave">;
  private updateOutlookChoices?: (list:PortfolioDto[])=>void;
  private lifetime?: AbortController;
  private summary = new PortfolioSummary();

  private detailSeq = 0;
  private readonly item = new PortfolioItem(()=>this.i18n,push=>this.onRouteChange?.(push),row=>{
    if (!row.quarter || !row.item || !row.revision ||
        !this.portfolios.some(p=>p.id===row.portfolio) || isViewerRole(this.workspaceRole)) return;
    if (this.selectedPortfolioId!==row.portfolio) {
      this.selectedPortfolioId = row.portfolio;
      this.rollup = null;
      this.editingProjects = false;
    }
    this.openPage({...planRoute(row.quarter),version:row.revision,item:row.item});
  });

  backToItemList() {
    return this.item.backToList();
  }

  private async overviewItems() {
    const selected = this.getSelectedPortfolio();
    if (!this.item.key || this.page || !selected || isViewerRole(this.workspaceRole)) return;
    const seq = ++this.detailSeq;
    const quarter = currentQuarter();
    const query = new URLSearchParams({ids:selected.id,from:quarter,to:quarter,mode:"investment",
      includeSubtasks:String(this.includeSubtasks)});
    const result = await apiRequest<PortfolioOutlook>("/api/v1/workspaces/"+this.workspaceId+"/portfolio-outlook?"+query);
    if (seq!==this.detailSeq || !this.item.key || this.selectedPortfolioId!==selected.id) return;
    if (!result.ok) return this.item.unavailable();
    const order = [...this.element.querySelectorAll<HTMLElement>(".pf-table [data-pf-project-item]")].map(n=>n.dataset.pfProjectItem);
    const rows = order.flatMap(id=>result.data.rows.filter(row=>row.project===id));
    this.item.update({rows,names:new Map([[selected.id,selected.name]]),
      origin:row=>this.element.querySelector<HTMLElement>('[data-pf-project-item="'+row.project+'"]') ?? undefined});
  }

  private unmountPage() {
    this.detailSeq++;
    this.item.reset();
    this.lifetime?.abort();
    this.lifetime = this.surface = this.updateOutlookChoices = undefined;
    this.summary.clear();
  }

  leavePortfolio():boolean {
    if (this.surface?.canLeave && !this.surface.canLeave()) return false;
    if (this.page || this.item.key) this.unmountPage();
    return true;
  }

  private openPage(target?:PortfolioPage, confirmed=false) {
    if (this.activeTab==="workload") {
      this.page = target;
      this.switchTab("portfolios");
      return;
    }
    if (!confirmed && this.surface?.canLeave && !this.surface.canLeave()) return;
    this.unmountPage();
    this.page = target;
    this.rollupSeq++;
    this.rollupLoading = false;
    this.onRouteChange?.();
    this.render();
    this.element.querySelector<HTMLElement>(".prood-portfolios-tab.is-active")?.focus({preventScroll:true});
    if (!target) void this.loadSelectedRollup({silent:true});
  }

  private pageLink(target?:PortfolioPage,workload=false) {
    const link = el("a");
    this.bindPageLink(link,target,workload);
    return link;
  }

  private bindPageLink(link:HTMLAnchorElement,target?:PortfolioPage,workload=false) {
    const params = new URLSearchParams(window.location.search);
    params.set("view","portfolios");
    const id = this.activeTab==="workload" ? this.workloadPortfolioFilter || this.selectedPortfolioId : this.selectedPortfolioId;
    if (id) params.set("portfolio",id);
    else params.delete("portfolio");
    if (workload) params.set("workload",this.workloadPeriod);
    else params.delete("workload");
    writePortfolioPage(params,target);
    link.setAttribute("href","?"+params);
    link.onclick = event=>{
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button!==0) return;
      event.preventDefault();
      if (link.getAttribute("aria-current")==="page") return;
      if (workload) this.switchTab("workload");
      else this.openPage(target);
    };
  }

  private navigation(selected:PortfolioDto|null) {
    const {t} = this.i18n;
    const nav = el("nav",{cls:"prood-portfolios-tabs",attrs:{"aria-label":t("portfolios.title")}});
    const tab = (text:string,target?:PortfolioPage,workload=false)=>{
      const link = this.pageLink(target,workload);
      const active = workload ? this.activeTab==="workload" : this.activeTab==="portfolios" && this.page?.view===target?.view;
      link.className = "prood-portfolios-tab"+(active ? " is-active" : "");
      const icon = createNavIcon(workload ? "invite" : !target ? "dashboard" : target.view==="investment" ? "notes" : "timeline");
      if (icon) link.append(icon);
      link.append(text);
      if (active) link.setAttribute("aria-current","page");
      if (target) link.setAttribute("data-pf-"+target.view,"");
      else link.dataset.testid = "portfolios-tab-"+(workload ? "workload" : "portfolios");
      nav.append(link);
    };
    tab(t("pf.overview"));
    const available = selected && !selected.archivedAt && !isViewerRole(this.workspaceRole);
    if (available) {
      const q = this.page?.view==="investment" ? this.page.quarter :
        this.page?.from===this.page?.to ? this.page?.from : undefined;
      tab(t("inv.title"),this.page?.view==="investment" ? this.page : planRoute(q));
      tab(t("wf.outlook"),this.page?.view==="outlook" ? this.page : outlookRoute(selected.id,q));
    }
    tab(t("portfolios.tab.workload"),undefined,true);
    if (available && this.personal) nav.append(el("button",{cls:"prood-portfolios-tab",text:t("pf.digest"),
      attrs:{"data-pf-weekly":true},on:{click:()=>void import("./portfolio-editors.js").then(m=>{
        // The tab strip can outlive a portfolio rename.
        const current = this.portfolios.find(p=>p.id===selected.id);
        if (current && !current.archivedAt && this.canRender() && nav.isConnected && !isViewerRole(this.workspaceRole))
          m.digest(current,this.i18n,this.personal!,this.userId);
      })}}));
    return nav;
  }

  private pageContent(selected:PortfolioDto,route:PortfolioPage) {
    if (this.surface) return this.surface.host;
    const host = el("section",{cls:"pf-page",attrs:{"data-pf-page":route.view}},loadingEl(this.i18n.t));
    const {signal} = this.lifetime = new AbortController();
    const close = ()=>{ if (!signal.aborted) this.openPage(undefined,true); };
    const update = (next:PortfolioPage)=>{
      if (signal.aborted) return;
      this.page = next;
      this.onRouteChange?.();
      const nav = this.element.querySelector(".prood-portfolios-tabs");
      if (next.view==="investment") {
        // Keep the tab strip and its scroll position while updating both link destinations.
        const investment = nav?.querySelector<HTMLAnchorElement>("a[data-pf-investment]");
        const outlook = nav?.querySelector<HTMLAnchorElement>("a[data-pf-outlook]");
        if (investment) this.bindPageLink(investment,next);
        if (outlook) this.bindPageLink(outlook,outlookRoute(selected.id,next.quarter));
      } else nav?.replaceWith(this.navigation(selected));
    };
    const common = {host,signal,close,update};
    const failed = ()=>{
      if (!signal.aborted) host.replaceChildren(el("p",{text:this.i18n.t("planning.failed"),attrs:{role:"alert"}}),
        el("button",{text:this.i18n.t("pf.retry"),on:{click:()=>this.openPage(route)}}));
    };
    if (route.view==="investment") {
      const page:PortfolioSurface<typeof route> = {...common,route};
      this.surface = page;
      void import("./investment-view.js").then(m=>{
        if (!signal.aborted) m.mountInvestments(host,selected,this.userId,this.projects,this.i18n,undefined,this.onDelivery,page,
          quarter=>{ if (!signal.aborted) this.openPage(outlookRoute(selected.id,quarter)); });
      }).catch(failed);
    } else {
      const page:PortfolioSurface<typeof route> = {...common,route};
      this.surface = page;
      void import("./portfolio-insights.js").then(m=>{
        if (!signal.aborted) this.updateOutlookChoices = m.outlook(selected,this.portfolios,this.i18n,page,this.item);
      }).catch(failed);
    }
    return host;
  }

  get routePeriod() {
    return this.activeTab === "workload" ? this.workloadPeriod : null;
  }

  get routeScope() {
    return {
      id: this.activeTab === "workload" ? this.workloadPortfolioFilter : this.selectedPortfolioId ?? "",
      ...(this.page ? {page:this.page} : {}),
      ...(this.item.key ? {entry:this.item.key} : {}),
      subtasks: this.includeSubtasks, spread: this.distribute, period: this.workloadPeriod,
    };
  }

  private readScope(params: URLSearchParams) {
    const period = validPeriod(params.get("workload"));
    this.page = period || isViewerRole(this.workspaceRole) ? undefined : readPortfolioPage(params);
    const entry = params.get("pfEntry") ?? "";
    if (!period && !isViewerRole(this.workspaceRole) && this.page?.view!=="investment" &&
        /^[a-zA-Z0-9_/-]{1,200}$/.test(entry)) this.item.restore(entry,params);
    this.activeTab = period ? "workload" : "portfolios";
    this.workloadPeriod = period ?? validPeriod(params.get("pfPeriod")) ?? "this_week";
    this.includeSubtasks = params.get("pfSub") !== "0";
    if (params.has("pfAllocation")) this.distribute = params.get("pfAllocation") === "workdays";
    const id = params.get("portfolio") as PortfolioId | null;
    this.selectedPortfolioId = id || null;
    this.workloadPortfolioFilter = id || "";
  }

  openWeeklyWorkload(): void {
    this.restoreRoute(new URLSearchParams({ workload: "this_week" }));
  }

  restoreRoute(params: URLSearchParams): void {
    if (this.surface?.canLeave && !this.surface.canLeave()) { this.onRouteChange?.(false); return; }
    this.unmountPage();
    this.dismissDrawer();
    this.readScope(params);
    this.detailGroup = undefined;
    this.detailUserId = null;
    this.editingProjects = false;
    this.rollup = null;
    this.workload = null;
    this.workloadSeq++;
    this.rollupSeq++;
    this.refresh();
  }

  private workloadPortfolioFilter: PortfolioId | "" = "";

  private createFormOpen = false;
  private createName = "";
  private createDescription = "";
  private createColor: PortfolioColor = "blue";
  private createProjectIds = new Set<ProjectId>();
  private creatingPortfolio = false;

  private editingProjects = false;
  private editProjectIds = new Set<ProjectId>();
  private editPortfolioVersion: number | null = null;
  private savingProjects = false;
  private deletingPortfolio = false;

  private capacityDrafts = new Map<
    UserId,
    {
      tasks: string;
      hours: string;
      defaultHours: string;
      baseVersion: number;
    }
  >();
  private savingCapacityUserId: UserId | null = null;
  private noticeMessage = "";
  private errorMessage = "";

  private listSeq = 0;
  private rollupSeq = 0;
  private workloadSeq = 0;
  private createSeq = 0;
  private projectsSeq = 0;
  private deleteSeq = 0;
  private capacitySeq = 0;
  private destroyed = false;
  private isComposing = false;
  private pendingRenderAfterCompose = false;

  constructor(options: PortfoliosViewOptions) {
    this.i18n = options.i18n;
    this.onRouteChange = options.onRouteChange;
    const period = validPeriod(options.initialPeriod);
    if (period) {
      this.workloadPeriod = period;
      this.activeTab = "workload";
    }
    this.workspaceId = options.workspaceId;
    this.workspaceRole = options.workspaceRole;
    this.userId = options.userId;
    this.projects = options.projects;
    this.restoreAllocation();
    this.personal = options.personal;
    if (options.initialRoute) this.readScope(options.initialRoute);
    this.onDelivery = options.onDelivery;
    this.onSelectProject = options.onSelectProject;
    this.onOpenTask = options.onOpenTask;
    this.api = {
      listPortfolios: options.api?.listPortfolios ?? listPortfolios,
      createPortfolio: options.api?.createPortfolio ?? createPortfolio,
      updatePortfolio: options.api?.updatePortfolio ?? updatePortfolio,
      deletePortfolio: options.api?.deletePortfolio ?? deletePortfolio,
      setPortfolioProjects:
        options.api?.setPortfolioProjects ?? setPortfolioProjects,
      getPortfolioRollup: options.api?.getPortfolioRollup ?? getPortfolioRollup,
      listUserCapacities: options.api?.listUserCapacities ?? listUserCapacities,
      upsertUserCapacity: options.api?.upsertUserCapacity ?? upsertUserCapacity,
      getWorkspaceWorkload:
        options.api?.getWorkspaceWorkload ?? getWorkspaceWorkload,
    };

    this.element = el("section", {
      cls: "prood-portfolios-view",
      attrs: { "data-testid": "portfolios-view" },
    });


    this.element.addEventListener(
      "compositionstart",
      () => {
        this.isComposing = true;
      },
      { signal: this.listeners.signal },
    );
    this.element.addEventListener(
      "compositionend",
      () => {
        this.isComposing = false;
        if (this.pendingRenderAfterCompose) {
          this.pendingRenderAfterCompose = false;
          this.render();
        }
      },
      { signal: this.listeners.signal },
    );

    if (typeof window !== "undefined") {
      window.addEventListener("focus",()=>{
        if (this.element.isConnected && !this.page && this.activeTab==="portfolios") {
          this.summary.refresh();
          void this.overviewItems();
        }
      },{signal:this.listeners.signal});
      window.addEventListener("keydown",event=>{
        if (this.page && this.element.isConnected && event.key==="Escape" && !event.defaultPrevented &&
            !event.isComposing && !document.querySelector("dialog[open]") &&
            (event.target===document.body || this.element.contains(event.target as Node))) {
          this.openPage();
        }
      },{signal:this.listeners.signal});
      window.addEventListener(
        "prood:portfolios-refresh",
        () => {
          if (!this.destroyed) {
            this.refresh({ silent: true });
          }
        },
        { signal: this.listeners.signal },
      );
    }

    this.render();
    this.refresh();
  }

  setContext(ctx: PortfoliosViewContext): void {
    if (this.destroyed) return;
    const workspaceChanged = this.workspaceId !== ctx.workspaceId;
    const actorChanged = this.userId !== ctx.userId;
    // The workspace merges active and archived projects into a new array on each render.
    const metaChanged =
      this.workspaceRole !== ctx.workspaceRole ||
      actorChanged ||
      this.projects.length !== ctx.projects.length ||
      this.projects.some((project, index) => project !== ctx.projects[index]);

    if (this.workspaceRole !== ctx.workspaceRole) {
      this.unmountPage();
      if (isViewerRole(ctx.workspaceRole)) this.page = undefined;
    }
    this.workspaceId = ctx.workspaceId;
    this.workspaceRole = ctx.workspaceRole;
    this.userId = ctx.userId;
    this.projects = ctx.projects;

    if (workspaceChanged || actorChanged) {
      // Drop every prior actor's results before fetching the next actor's scope.
      const previousTab = this.activeTab;
      this.resetWorkspaceState();
      if (!workspaceChanged) this.activeTab = previousTab;
      this.render();
      this.refresh();
      return;
    }

    if (metaChanged) {
      if (isViewerRole(this.workspaceRole)) {
        this.investmentDialog?.close();
        this.createFormOpen = false;
        this.editingProjects = false;
        this.editPortfolioVersion = null;
        this.capacityDrafts.clear();
      }
      this.render();
    }
  }

  setI18n(i18n: I18nInstance): void {
    if (this.destroyed) return;
    if (this.i18n !== i18n) {
      this.i18n = i18n;
      this.render();
    }
  }

  refresh(options?: { silent?: boolean }): void {
    if (this.destroyed) return;
    if (!this.page) this.detailSeq++;
    void this.loadPortfoliosList(options);
    if (this.activeTab === "workload") {
      void this.loadWorkload(options);
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.unmountPage();
    this.investmentDialog?.close();
    this.dismissDrawer();
    this.listSeq += 1;
    this.rollupSeq += 1;
    this.workloadSeq += 1;
    this.createSeq += 1;
    this.projectsSeq += 1;
    this.deleteSeq += 1;
    this.capacitySeq += 1;
    this.listeners.abort();
    this.element.replaceChildren();
  }

  private resetWorkspaceState(): void {
    this.unmountPage();
    this.page = undefined;
    this.investmentDialog?.close();
    this.dismissDrawer();
    this.review = new PortfolioReview();
    this.listSeq += 1;
    this.rollupSeq += 1;
    this.workloadSeq += 1;
    this.createSeq += 1;
    this.projectsSeq += 1;
    this.deleteSeq += 1;
    this.capacitySeq += 1;
    this.archived = [];
    this.portfolios = [];
    this.review = new PortfolioReview();
    this.portfoliosLoading = true;
    this.selectedPortfolioId = null;
    this.rollup = null;
    this.rollupLoading = false;
    this.workload = null;
    this.workloadLoading = false;
    this.workloadPortfolioFilter = "";
    this.restoreAllocation();
    this.activeTab = "portfolios";
    this.workloadPeriod = "this_week";
    this.detailGroup = undefined;
    this.detailUserId = null;
    this.createFormOpen = false;
    this.createName = "";
    this.createDescription = "";
    this.createColor = "blue";
    this.createProjectIds.clear();
    this.creatingPortfolio = false;
    this.editingProjects = false;
    this.editProjectIds.clear();
    this.editPortfolioVersion = null;
    this.savingProjects = false;
    this.deletingPortfolio = false;
    this.capacityDrafts.clear();
    this.savingCapacityUserId = null;
    this.noticeMessage = "";
    this.errorMessage = "";
  }

  private canRender(): boolean {
    return !this.destroyed && typeof document !== "undefined";
  }

  private async loadPortfoliosList(options?: {
    silent?: boolean;
  }): Promise<void> {
    const seq = ++this.listSeq;
    const workspaceId = this.workspaceId;
    const silent = options?.silent === true && this.portfolios.length > 0;
    this.portfoliosLoading = !silent && this.portfolios.length === 0;
    if (this.canRender() && this.portfoliosLoading) {
      this.render();
    }

    const res = await this.api.listPortfolios(workspaceId);
    if (
      !this.canRender() ||
      seq !== this.listSeq ||
      workspaceId !== this.workspaceId
    ) {
      return;
    }

    this.portfoliosLoading = false;
    this.summary.clear();
    if (!res.ok) {
      this.errorMessage = resolveApiMessage(this.i18n, res.messageKey);
      // A background list outage must not destroy a mounted investment editor.
      // Authorization failures and disappearing scopes still clear the page.
      if (this.page?.view==="investment" && this.surface &&
          (res.status===0 || res.status===429 || res.status>=500)) {
        this.render();
        return;
      }
      this.rollup = null;
      this.archived = [];
      this.portfolios = [];
      this.unmountPage();
      this.dismissDrawer();
      this.rollupSeq++;
      this.workloadSeq++;
      this.workload = null;
      this.rollupLoading = this.workloadLoading = false;
      this.render();
      return;
    }

    this.errorMessage = "";
    this.archived = res.data.archived ?? [];
    this.portfolios = [...res.data.portfolios];
    if (!this.selectedPortfolioId && this.portfolios.length) {
      this.selectedPortfolioId = this.portfolios[0]!.id;
      if (this.activeTab === "portfolios") this.onRouteChange?.(false);
    }
    if (this.page?.view==="outlook") {
      if (this.page.ids.some(id=>!this.portfolios.some(p=>p.id===id))) this.unmountPage();
      else this.updateOutlookChoices?.(this.portfolios);
    }
    if (this.scopeMissing()) {
      this.unmountPage();
      this.investmentDialog?.close();
      this.dismissDrawer();
      this.rollupSeq++;
      this.workloadSeq++;
      this.rollup = this.workload = null;
      this.workloadLoading = this.rollupLoading = this.editingProjects = false;
      this.detailUserId = null;
      this.detailGroup = undefined;
      this.errorMessage = this.i18n.t("pf.unavailable");
    }
    this.render();
    if (!this.page && !this.scopeMissing() && this.activeTab === "portfolios" && this.selectedPortfolioId) {
      void this.loadSelectedRollup(options);
    }
  }

  private scopeMissing() {
    const { id } = this.routeScope;
    return !!id && !this.portfoliosLoading && !this.portfolios.some(item => item.id === id);
  }

  private async loadSelectedRollup(options?: {
    silent?: boolean;
  }): Promise<void> {
    const portfolioId = this.selectedPortfolioId;
    if (!portfolioId) {
      this.rollupSeq += 1;
      this.rollup = null;
      this.rollupLoading = false;
      if (this.canRender()) this.render();
      return;
    }

    const seq = ++this.rollupSeq;
    const workspaceId = this.workspaceId;
    const silent = options?.silent === true && this.rollup !== null;
    if (!silent) {
      this.rollupLoading = true;
      if (this.canRender()) this.render();
    }

    const drawer = this.drawer?.dialog.open ? this.drawer : undefined;
    const res = await this.api.getPortfolioRollup(workspaceId, portfolioId, {
      metric: drawer?.metric,
      detailProject: drawer?.ids.length === 1 ? drawer.ids[0] : undefined,
      includeSubtasks: this.includeSubtasks,
    });
    if (
      !this.canRender() ||
      seq !== this.rollupSeq ||
      workspaceId !== this.workspaceId ||
      portfolioId !== this.selectedPortfolioId
    ) {
      return;
    }

    this.rollupLoading = false;
    if (!res.ok) {
      if (!this.page) {
        this.detailSeq++;
        this.item.unavailable();
      }
      this.dismissDrawer();
      this.errorMessage = resolveApiMessage(this.i18n, res.messageKey);
      this.rollup = null;
      this.render();
      return;
    }

    this.errorMessage = "";
    this.rollup = res.data;
    void this.overviewItems();
    if (drawer && this.drawer === drawer && drawer.dialog.open) this.renderDrawer(res.data);
    const updatedIdx = this.portfolios.findIndex(
      (item) => item.id === res.data.portfolio.id,
    );
    if (updatedIdx >= 0) {
      // Deletion protection comes from the list, not the aggregate response.
      this.portfolios[updatedIdx] = { ...this.portfolios[updatedIdx], ...res.data.portfolio };
    }
    this.render();
  }

  private async loadWorkload(options?: { silent?: boolean }): Promise<void> {
    const seq = ++this.workloadSeq;
    const workspaceId = this.workspaceId;
    const filterPortfolioId = this.workloadPortfolioFilter || undefined;
    const includeSubtasks = this.includeSubtasks;

    const detailUserId = this.detailUserId;
    const silent = options?.silent === true && this.workload !== null;
    if (!silent) {
      this.workloadLoading = true;
      this.workload = null;
      if (this.canRender()) this.render();
    }

    const res = await this.api.getWorkspaceWorkload(workspaceId, {
      ...(filterPortfolioId ? { portfolioId: filterPortfolioId } : {}),
      includeSubtasks,
      period: this.workloadPeriod,
      ...(this.distribute ? { allocation: "workdays" as const } : {}),
      ...(detailUserId ? { detailUserId } : {}),
      ...(this.detailGroup ? { detailGroup: this.detailGroup } : {}),
    });
    if (
      !this.canRender() ||
      seq !== this.workloadSeq ||
      workspaceId !== this.workspaceId
    ) {
      return;
    }

    this.workloadLoading = false;
    if (!res.ok) {
      this.workload = null;
      this.detailUserId = null;
      this.detailGroup = undefined;
      this.errorMessage = resolveApiMessage(this.i18n, res.messageKey);
      this.render();
      return;
    }

    this.errorMessage = "";
    this.workload = res.data;
    this.detailGroup = res.data.groupDetail?.group;
    this.detailUserId = res.data.detail?.userId ?? null;
    this.render();
  }

  private switchTab(tab: PortfoliosSubTab): void {
    if (this.activeTab === tab) return;
    if (!this.leavePortfolio()) return;
    if (tab==="workload") this.page = undefined;
    this.summary.clear();
    if (tab === "workload") {
      this.workloadPortfolioFilter = this.selectedPortfolioId ?? "";
      this.detailUserId = null;
      this.detailGroup = undefined;
    } else if (this.workloadPortfolioFilter && this.selectedPortfolioId !== this.workloadPortfolioFilter) {
      this.selectedPortfolioId = this.workloadPortfolioFilter;
      this.rollup = null;
      this.editingProjects = false;
    }
    this.activeTab = tab;
    this.onRouteChange?.();
    if (this.scopeMissing()) {
      this.errorMessage = this.i18n.t("pf.unavailable");
      this.render();
      return;
    }
    this.errorMessage = "";
    this.noticeMessage = "";
    this.render();
    if (tab === "portfolios") {
      if (!this.page && this.selectedPortfolioId) {
        void this.loadSelectedRollup();
      }
    } else {
      void this.loadWorkload();
    }
  }

  private async handleCreateSubmit(event: Event): Promise<void> {
    event.preventDefault();
    if (this.creatingPortfolio || isViewerRole(this.workspaceRole)) return;
    const name = this.createName.trim();
    if (!name) return;

    const seq = ++this.createSeq;
    const origin = this.selectedPortfolioId;
    const workspaceId = this.workspaceId;
    this.creatingPortfolio = true;
    this.errorMessage = "";
    this.noticeMessage = "";
    this.render();

    const projectIds = Array.from(this.createProjectIds);
    const res = await this.api.createPortfolio(workspaceId, {
      name,
      description: this.createDescription.trim(),
      color: this.createColor,
      ...(projectIds.length > 0 ? { projectIds } : {}),
    });

    if (
      !this.canRender() ||
      seq !== this.createSeq ||
      workspaceId !== this.workspaceId
    ) {
      return;
    }

    this.creatingPortfolio = false;
    if (!res.ok) {
      this.errorMessage = resolveApiMessage(this.i18n, res.messageKey);
      this.render();
      return;
    }

    this.createFormOpen = false;
    this.createName = "";
    this.createDescription = "";
    this.createColor = "blue";
    this.createProjectIds.clear();
    // The created scope is valid even if the user switches tabs before the list refresh finishes.
    this.portfolios = [res.data.portfolio, ...this.portfolios.filter(p => p.id !== res.data.portfolio.id)];
    if (!this.page && this.activeTab==="portfolios" && this.selectedPortfolioId===origin) {
      this.selectedPortfolioId = res.data.portfolio.id;
      this.onRouteChange?.();
      this.editingProjects = false;
      this.rollup = null;
    }

    await this.loadPortfoliosList();
  }

  private async handleSaveProjects(): Promise<void> {
    const selected = this.getSelectedPortfolio();
    if (!selected || this.savingProjects || isViewerRole(this.workspaceRole)) {
      return;
    }

    const seq = ++this.projectsSeq;
    const workspaceId = this.workspaceId;
    this.savingProjects = true;
    this.errorMessage = "";
    this.noticeMessage = "";
    this.render();

    const res = await this.api.setPortfolioProjects(workspaceId, selected.id, {
      expectedVersion: this.editPortfolioVersion ?? selected.version,
      projectIds: Array.from(this.editProjectIds),
    });

    if (
      !this.canRender() ||
      seq !== this.projectsSeq ||
      workspaceId !== this.workspaceId
    ) {
      return;
    }

    this.savingProjects = false;
    if (!res.ok) {
      this.errorMessage = resolveApiMessage(this.i18n, res.messageKey);
      this.render();
      return;
    }

    this.editingProjects = false;
    this.editPortfolioVersion = null;
    const idx = this.portfolios.findIndex(
      (item) => item.id === res.data.portfolio.id,
    );
    if (idx >= 0) {
      this.portfolios[idx] = { ...this.portfolios[idx], ...res.data.portfolio };
    }
    this.render();
    void this.loadSelectedRollup();
    if (this.activeTab === "workload") {
      void this.loadWorkload();
    }
  }

  private canArchive(portfolio: PortfolioDto) {
    return this.workspaceRole === "admin" || portfolio.ownerUserId === this.userId;
  }

  private async archivePortfolio(portfolio: PortfolioDto, archived: boolean) {
    const { t } = this.i18n;
    if (this.deletingPortfolio || !this.canArchive(portfolio)) return;
    if (archived && !window.confirm(portfolio.name + "\n" + t("wf.archiveAsk"))) return;
    const origin = this.selectedPortfolioId;
    const seq = ++this.deleteSeq;
    this.deletingPortfolio = true;
    this.errorMessage = "";
    this.render();
    const update = (name?: string) => this.api.updatePortfolio(portfolio.workspaceId,portfolio.id,
      { expectedVersion: portfolio.version, archived, ...(name && {name}) });
    let res = await update();
    if (!this.canRender() || seq !== this.deleteSeq) return;
    if (!res.ok && !archived && res.messageKey === "error.portfolioDuplicateName") {
      const name = window.prompt(t("wf.rename"),portfolio.name)?.trim();
      if (name) res = await update(name);
    }
    if (!this.canRender() || seq !== this.deleteSeq) return;
    this.deletingPortfolio = false;
    if (!res.ok) {
      this.errorMessage = res.messageKey === "error.portfolioDuplicateName" ? t("wf.rename") :
        resolveApiMessage(this.i18n,res.messageKey);
      this.render();
      return;
    }
    // The user may have opened another editor while the mutation was pending.
    // Never change its header or URL to the target of the old request.
    if (!this.page && this.activeTab==="portfolios" && this.selectedPortfolioId===origin) {
      this.selectedPortfolioId = archived ? null : portfolio.id;
      this.rollup = null;
      this.editingProjects = false;
      this.onRouteChange?.(false);
    }
    await this.loadPortfoliosList();
  }

  private archiveList() {
    const { t } = this.i18n;
    if (!this.archived.length || isViewerRole(this.workspaceRole)) return null;
    // A late list or rollup redraw must preserve disclosure state and keyboard focus.
    const open = this.element.querySelector<HTMLDetailsElement>("[data-pf-archives]")?.open;
    return el("details",{cls:"wf-archive",attrs:{"data-pf-archives":true,open}},
      el("summary",{attrs:{"data-pf-archives-toggle":true},text:t("wf.archives") + " · " + this.archived.length}),
      ...this.archived.map(p=>el("div",{cls:"inv-row"},el("strong",{text:p.name}),
        el("button",{cls:"prood-btn-secondary",text:t("wf.historyOpen"),attrs:{"data-pf-history":p.id},
          on:{click:()=>void import("./investment-view.js").then(m=>{
            if (this.canRender()) this.investmentDialog = m.investments(p,this.userId,this.projects,this.i18n);
          })}}),
        this.canArchive(p) && el("button",{cls:"prood-btn-secondary",text:t("wf.restore"),
          disabled:this.deletingPortfolio,attrs:{"data-pf-restore":p.id},on:{click:()=>void this.archivePortfolio(p,false)}}))));
  }

  private async handleDeleteSelected(): Promise<void> {
    const selected = this.getSelectedPortfolio();
    if (
      !selected || selected.deletionProtected ||
      this.deletingPortfolio ||
      isViewerRole(this.workspaceRole)
    ) {
      return;
    }

    if (!window.confirm(selected.name + "\n" + this.i18n.t("wf.deleteAsk"))) return;
    const seq = ++this.deleteSeq;
    const workspaceId = this.workspaceId;
    this.deletingPortfolio = true;
    this.errorMessage = "";
    this.noticeMessage = "";
    this.render();

    const res = await this.api.deletePortfolio(
      workspaceId,
      selected.id,
      selected.version,
    );

    if (
      !this.canRender() ||
      seq !== this.deleteSeq ||
      workspaceId !== this.workspaceId
    ) {
      return;
    }

    this.deletingPortfolio = false;
    if (!res.ok) {
      this.errorMessage = resolveApiMessage(this.i18n, res.messageKey);
      this.render();
      return;
    }

    if (!this.page && this.selectedPortfolioId===selected.id) {
      this.selectedPortfolioId = null;
      this.onRouteChange?.(false);
      this.rollup = null;
      this.editingProjects = false;
    }
    await this.loadPortfoliosList();
  }

  private async handleSaveCapacity(
    member: MemberWorkloadDto,
    tasksInput: HTMLInputElement,
    hoursInput: HTMLInputElement,
    defaultHoursInput: HTMLInputElement,
  ): Promise<void> {
    if (
      this.savingCapacityUserId !== null ||
      !canEditMemberCapacity(this.workspaceRole, this.userId, member.userId)
    ) {
      return;
    }

    const draft = this.capacityDrafts.get(member.userId);
    const weeklyCapacityTasks = Number(tasksInput.value);
    const weeklyCapacityHours = Number(hoursInput.value);
    const defaultTaskHours = Number(defaultHoursInput.value);

    const seq = ++this.capacitySeq;
    const workspaceId = this.workspaceId;
    this.savingCapacityUserId = member.userId;
    this.errorMessage = "";
    this.noticeMessage = "";
    this.render();

    const res = await this.api.upsertUserCapacity(workspaceId, member.userId, {
      expectedVersion: draft?.baseVersion ?? member.capacityVersion,
      weeklyCapacityTasks,
      weeklyCapacityHours,
      defaultTaskHours,
    });

    if (
      !this.canRender() ||
      seq !== this.capacitySeq ||
      workspaceId !== this.workspaceId
    ) {
      return;
    }

    this.savingCapacityUserId = null;
    if (!res.ok) {
      this.errorMessage = resolveApiMessage(this.i18n, res.messageKey);
      this.render();
      return;
    }

    this.capacityDrafts.delete(member.userId);
    this.noticeMessage = this.i18n.t("workload.capacitySaved");
    await this.loadWorkload();
  }

  private getSelectedPortfolio(): PortfolioDto | null {
    if (!this.selectedPortfolioId) return null;
    return (
      this.portfolios.find((item) => item.id === this.selectedPortfolioId) ??
      null
    );
  }

  private renderCreateForm(): HTMLElement {
    const t = (key: MessageKey) => this.i18n.t(key);
    const nameInput = el("input", {
      cls: "prood-input",
      id: "prood-portfolio-name-input",
      type: "text",
      val: this.createName,
      required: true,
      disabled: this.creatingPortfolio,
      attrs: { maxlength: "100" },
      on: {
        input: (e) => {
          this.createName = (e.target as HTMLInputElement).value;
        },
      },
    });
    const descInput = el("input", {
      cls: "prood-input",
      id: "prood-portfolio-desc-input",
      type: "text",
      val: this.createDescription,
      disabled: this.creatingPortfolio,
      attrs: { maxlength: "500" },
      on: {
        input: (e) => {
          this.createDescription = (e.target as HTMLInputElement).value;
        },
      },
    });
    const colorSelect = el(
      "select",
      {
        cls: "prood-select",
        id: "prood-portfolio-color-select",
        disabled: this.creatingPortfolio,
        on: {
          change: (e) => {
            this.createColor = (e.target as HTMLSelectElement)
              .value as PortfolioColor;
          },
        },
      },
      ...PORTFOLIO_COLORS.map((color) =>
        el("option", {
          val: color,
          text: color.charAt(0).toUpperCase() + color.slice(1),
          selected: this.createColor === color,
        }),
      ),
    );

    const activeProjects = this.projects.filter((proj) => !proj.archivedAt);
    const projectChecklist = el(
      "div",
      { cls: "prood-portfolios-project-picker" },
      ...(activeProjects.length === 0
        ? [el("p", { cls: "prood-muted", text: t("project.empty") })]
        : activeProjects.map((proj) => {
            const checkbox = el("input", {
              type: "checkbox",
              checked: this.createProjectIds.has(proj.id),
              disabled: this.creatingPortfolio,
              on: {
                change: (e) => {
                  if ((e.target as HTMLInputElement).checked) {
                    this.createProjectIds.add(proj.id);
                  } else {
                    this.createProjectIds.delete(proj.id);
                  }
                },
              },
            });
            return el(
              "label",
              { cls: "prood-portfolios-checkbox-item" },
              checkbox,
              el("span", { text: proj.name }),
            );
          })),
    );

    return el(
      "form",
      {
        cls: "prood-portfolios-create-form",
        attrs: { "data-testid": "portfolio-create-form" },
        on: {
          submit: (e) => void this.handleCreateSubmit(e),
        },
      },
      el("h3", { cls: "prood-section-title", text: t("portfolios.createTitle") }),
      el(
        "div",
        { cls: "prood-portfolios-form-grid" },
        el(
          "div",
          { cls: "prood-field" },
          el("label", {
            cls: "prood-label",
            attrs: { for: "prood-portfolio-name-input" },
            text: t("portfolios.nameLabel"),
          }),
          nameInput,
        ),
        el(
          "div",
          { cls: "prood-field" },
          el("label", {
            cls: "prood-label",
            attrs: { for: "prood-portfolio-desc-input" },
            text: t("portfolios.descriptionLabel"),
          }),
          descInput,
        ),
        el(
          "div",
          { cls: "prood-field" },
          el("label", {
            cls: "prood-label",
            attrs: { for: "prood-portfolio-color-select" },
            text: t("portfolios.colorLabel"),
          }),
          colorSelect,
        ),
      ),
      el(
        "div",
        { cls: "prood-field" },
        el("span", { cls: "prood-label", text: t("portfolios.projectsLabel") }),
        projectChecklist,
      ),
      el(
        "div",
        { cls: "prood-portfolios-form-actions" },
        el("button", {
          cls: "prood-btn prood-btn-primary",
          type: "submit",
          disabled: this.creatingPortfolio,
          text: this.creatingPortfolio
            ? t("portfolios.saving")
            : t("portfolios.createSubmit"),
        }),
        el("button", {
          cls: "prood-btn",
          type: "button",
          disabled: this.creatingPortfolio,
          text: t("portfolios.cancel"),
          on: {
            click: () => {
              this.createFormOpen = false;
              this.render();
            },
          },
        }),
      ),
    );
  }

  private investmentDialog?: HTMLDialogElement;
  private review = new PortfolioReview();
  private drawer?: {
    dialog: HTMLDialogElement; metric: PortfolioMetric; ids: ProjectId[]; scroll: number;
    task?: TaskPublicId; focus?: TaskPublicId;
  };

  refreshPreferences() {
    this.render();
  }

  private dismissDrawer() {
    this.drawer?.dialog.remove();
    this.drawer = undefined;
  }

  private inspect(metric: PortfolioMetric, ids: ProjectId[], origin: HTMLButtonElement) {
    this.dismissDrawer();
    const dialog = el("dialog", { cls: "pf-drawer", attrs: {
      "data-pf-detail": metric, "aria-label": this.i18n.t(metricLabel[metric]),
    } });
    const project = origin.closest("tr")?.dataset.projectId;
    this.drawer = { dialog, metric, ids, scroll: 0 };
    dialog.onkeydown = e => e.stopPropagation();
    dialog.onclose = () => {
      if (this.drawer?.dialog !== dialog || this.drawer.task || dialog.open) return;
      this.dismissDrawer();
      const scope = project ? this.element.querySelector('[data-project-id="' + project + '"]') : this.element;
      const target = origin.isConnected ? origin : scope?.querySelector<HTMLButtonElement>('[data-pf-metric="' + metric + '"]');
      (target && !target.disabled ? target : this.element.querySelector<HTMLElement>(".pf-filters summary"))?.focus({ preventScroll: true });
    };
    document.body.append(dialog);
    dialog.showModal();
    dialog.append(loadingEl(this.i18n.t));
    void this.loadSelectedRollup({ silent: true });
  }

  returnFromTask(id: TaskPublicId) {
    if (!this.drawer?.task) return;
    this.drawer.task = undefined;
    this.drawer.focus = id;
    this.drawer.dialog.replaceChildren(loadingEl(this.i18n.t));
    this.drawer.dialog.showModal();
    void this.loadSelectedRollup({ silent: true });
  }

  private renderDrawer(data: PortfolioRollupResponse) {
    const current = this.drawer;
    if (!current) return;
    const { metric, ids, dialog, focus } = current;
    current.focus = undefined;
    const { t } = this.i18n;
    const names = new Map(data.projects.map(row => [row.projectId, row.name]));
    const tasks = data.detail?.filter(item => ids.includes(item.projectId)) ?? [];
    const close = el("button", { cls: "prood-btn-secondary", text: t("action.close"), on: { click: () => dialog.close() } });
    const before = focus ?? (document.activeElement as HTMLElement | null)?.dataset.pfTask;
    const scroll = focus ? current.scroll : dialog.scrollTop;
    dialog.replaceChildren(el("header", {}, el("h2", { text: t(metricLabel[metric]) + " · " + tasks.length }), close),
      ...tasks.map(item => el("button", { cls: "pf-task", attrs: { "data-pf-task": item.id },
        on: { click: () => {
          current.scroll = dialog.scrollTop;
          current.task = item.id;
          dialog.close();
          this.onOpenTask?.(item.id);
        } } }, el("strong", { text: item.title }), el("small", { text: [names.get(item.projectId),item.dueOn].filter(Boolean).join(" · ") }))));
    const count = data.projects.reduce((total, row) =>
      ids.includes(row.projectId) ? total + row[metricField[metric]] : total, 0);
    if (count > tasks.length) dialog.append(el("p", { text: t("pf.partial") }));
    else if (!tasks.length) dialog.append(el("p", { text: t("pf.none") }));
    dialog.scrollTop = scroll;
    (dialog.querySelector<HTMLElement>('[data-pf-task="' + before + '"]') ?? close).focus({ preventScroll: true });
  }

  private renderPortfolioDetail(selected: PortfolioDto): HTMLElement {
    const t = (key: MessageKey) => this.i18n.t(key);
    const readOnly = isViewerRole(this.workspaceRole);

    const pinned = this.personal?.read("pf-pin")[0] === selected.id;
    const pin = this.personal && el("button", { cls: "prood-btn-secondary prood-btn-compact",
      attrs: { "data-pf-pin": true, "aria-pressed": String(pinned) }, text: t(pinned ? "pf.unpin" : "pf.pin"),
      on: { click: () => { this.personal?.write("pf-pin", pinned ? [] : [selected.id]); this.render(); } } });
    const actions = readOnly
      ? null
      : el(
          "details",
          { cls: "pf-admin", attrs: { "data-pf-admin-id": selected.id } },
          el("summary", { text: t("pf.manage") }),
          el("small", { text: t("pf.owner") + " · " + (selected.ownerDisplayName ?? t("portfolios.health.unset")) }),
          el("div", { cls: "prood-portfolios-detail-actions" },
          el("button", {
            cls: "prood-btn-secondary",
            disabled: this.savingProjects || this.deletingPortfolio,
            text: t("portfolios.editProjects"),
            on: {
              click: () => {
                this.editingProjects = !this.editingProjects;
                if (this.editingProjects) {
                  this.editProjectIds = new Set(selected.projectIds);
                  this.editPortfolioVersion = selected.version;
                } else {
                  this.editPortfolioVersion = null;
                }
                this.render();
              },
            },
          }),
          el("button", { cls: "prood-btn-secondary", text: t("pf.edit"), attrs: { "data-pf-edit": true },
            on: { click: () => void import("./portfolio-editors.js").then(m => m.editPortfolio(selected, this.i18n, () => this.refresh())) } }),
          this.workspaceRole === "admin" && selected.deletionProtected &&
            el("button",{cls:"prood-btn-secondary",text:t("wf.recovery"),attrs:{"data-pf-recovery":true},
              on:{click:()=>void import("./portfolio-editors.js").then(m=>m.recover(selected,this.i18n,()=>this.refresh()))}}),
          this.canArchive(selected) && el("button",{cls:"prood-btn-secondary",text:t("wf.archive"),
            attrs:{"data-pf-archive":true},disabled:this.deletingPortfolio || this.savingProjects,
            on:{click:()=>void this.archivePortfolio(selected,true)}}),
          selected.deletionProtected ? el("small",{attrs:{"data-pf-protected":true},text:t("wf.retained")}) :
          el("button", {
            cls: "prood-btn prood-btn-danger",
            disabled: this.deletingPortfolio || this.savingProjects,
            text: t("portfolios.delete"),
            on: {
              click: () => void this.handleDeleteSelected(),
            },
          })),
        );

    // A late rollup replaces the header even while the admin menu is open.
    if (actions) {
      const openMenu = this.element.querySelector<HTMLDetailsElement>(".pf-admin[open]");
      actions.open = openMenu?.dataset.pfAdminId === selected.id;
    }

    const editableProjects: Array<{
      id: ProjectId;
      name: string;
      archivedAt: string | null;
    }> = [];
    if (!readOnly && this.editingProjects) {
      const seenIds = new Set<ProjectId>();
      for (const proj of this.projects) {
        if (seenIds.has(proj.id)) continue;
        seenIds.add(proj.id);
        if (!proj.archivedAt || this.editProjectIds.has(proj.id)) {
          editableProjects.push({
            id: proj.id,
            name: proj.name,
            archivedAt: proj.archivedAt,
          });
        }
      }
      if (this.rollup && this.rollup.portfolio.id === selected.id) {
        for (const r of this.rollup.projects) {
          if (seenIds.has(r.projectId)) continue;
          seenIds.add(r.projectId);
          if (!r.archivedAt || this.editProjectIds.has(r.projectId)) {
            editableProjects.push({
              id: r.projectId,
              name: r.name,
              archivedAt: r.archivedAt,
            });
          }
        }
      }
    }

    const editProjectsPanel =
      !readOnly && this.editingProjects
        ? el(
            "div",
            {
              cls: "prood-portfolios-edit-projects",
              attrs: { "data-testid": "portfolio-edit-projects-panel" },
            },
            el(
              "div",
              { cls: "prood-portfolios-project-picker" },
              ...editableProjects.map((proj) =>
                  el(
                    "label",
                    { cls: "prood-portfolios-checkbox-item" },
                    el("input", {
                      type: "checkbox",
                      checked: this.editProjectIds.has(proj.id),
                      disabled: this.savingProjects,
                      on: {
                        change: (e) => {
                          if ((e.target as HTMLInputElement).checked) {
                            this.editProjectIds.add(proj.id);
                          } else {
                            this.editProjectIds.delete(proj.id);
                          }
                        },
                      },
                    }),
                    el("span", { text: proj.name }),
                  ),
                ),
            ),
            el(
              "div",
              { cls: "prood-portfolios-form-actions" },
              el("button", {
                cls: "prood-btn prood-btn-primary",
                disabled: this.savingProjects,
                text: this.savingProjects
                  ? t("portfolios.saving")
                  : t("portfolios.saveProjects"),
                on: {
                  click: () => void this.handleSaveProjects(),
                },
              }),
              el("button", {
                cls: "prood-btn",
                disabled: this.savingProjects,
                text: t("portfolios.cancel"),
                on: {
                  click: () => {
                    this.editingProjects = false;
                    this.editPortfolioVersion = null;
                    this.render();
                  },
                },
              }),
            ),
          )
        : null;

    const subtasksToggle = el(
      "label",
      { cls: "prood-portfolios-toggle" },
      el("input", {
        type: "checkbox",
        checked: this.includeSubtasks,
        on: {
          change: (e) => {
            this.includeSubtasks = (e.target as HTMLInputElement).checked;
            this.onRouteChange?.();
            void this.loadSelectedRollup();
          },
        },
      }),
      el("span", { text: t("workload.includeSubtasks") }),
    );

    const header = el("div",{cls:"prood-portfolios-detail-header"},
      el("h2",{text:t("pf.projects") + " · "+selected.projectIds.length}),
      el("div",{cls:"prood-portfolios-detail-toolbar"},subtasksToggle,pin,actions));

    let body: HTMLElement;
    if (this.rollupLoading && !this.rollup) {
      body = loadingEl(t);
    } else if (!this.rollup) {
      body = el("div", { cls: "prood-empty" });
    } else {
      body = this.review.render({
        data: this.rollup, i18n: this.i18n, personal: this.personal,
        item:readOnly ? undefined : (id,origin)=>{
          this.item.open(id,origin);
          void this.overviewItems();
        },
        manage: id => !readOnly && (this.workspaceRole === "admin" || this.projects.some(p => p.id === id && p.myRole === "admin")),
        refresh: () => this.refresh(), redraw: () => this.render(),
        open: id => this.onOpenTask?.(id), select: id => this.onSelectProject?.(id),
        inspect: (metric, ids, origin) => this.inspect(metric, ids, origin),
      });
      const cfRollups = this.rollup.customFieldRollups;
      if (cfRollups && cfRollups.length > 0) {
        const cfSection = el(
          "section",
          {
            cls: "prood-portfolio-cf-rollup",
            attrs: { "data-testid": "portfolio-cf-rollup" },
          },
          el("h3", { cls: "prood-view-subtitle", text: t("portfolio.cf.title") }),
          el(
            "div",
            { cls: "prood-portfolio-cf-table-wrap" },
            el(
              "table",
              { cls: "prood-table prood-portfolio-cf-table" },
              el("caption", { cls: "prood-sr-only", text: t("portfolio.cf.caption") }),
              el(
                "thead",
                {},
                el(
                  "tr",
                  {},
                  el("th", { attrs: { scope: "col" }, text: t("portfolio.cf.colField") }),
                  el("th", { attrs: { scope: "col" }, text: t("portfolio.cf.colScope") }),
                  el("th", { attrs: { scope: "col" }, text: t("portfolio.cf.colSummary") }),
                  el("th", { attrs: { scope: "col" }, text: t("portfolio.cf.colCoverage") }),
                  el("th", { attrs: { scope: "col" }, text: t("portfolio.cf.breakdown") }),
                ),
              ),
              el(
                "tbody",
                {},
                ...cfRollups.map((rollup) => {
                  const summaryText =
                    rollup.fieldType === "number" && rollup.numeric
                      ? rollup.populatedCount === 0
                        ? t("dashboard.cf.noValues")
                        : `${t("dashboard.cf.sum")}: ${formatCustomFieldNumber(rollup.numeric.sum, rollup.unit)} · ${t("dashboard.cf.avg")}: ${rollup.numeric.avg !== null ? formatCustomFieldNumber(rollup.numeric.avg, rollup.unit) : "—"}`
                      : (rollup.buckets ?? [])
                          .map((b) => `${b.label}: ${b.count}`)
                          .join(" · ") || t("dashboard.cf.noValues");
                  const details = el(
                    "details",
                    { cls: "prood-portfolio-cf-details" },
                    el("summary", { text: t("portfolio.cf.breakdown") }),
                    el(
                      "ul",
                      { cls: "prood-portfolio-cf-breakdown-list" },
                      ...rollup.projects.map((p) => {
                        const pText =
                          rollup.fieldType === "number"
                            ? p.populatedCount === 0
                              ? `${p.projectName}: ${t("dashboard.cf.noValues")} (${p.populatedCount}/${p.totalCount})`
                              : `${p.projectName}: ${formatCustomFieldNumber(p.sum ?? 0, rollup.unit)} (${p.populatedCount}/${p.totalCount})`
                            : `${p.projectName}: ${p.populatedCount}/${p.totalCount}`;
                        return el("li", { text: pText });
                      }),
                    ),
                  );
                  return el(
                    "tr",
                    { attrs: { "data-portfolio-cf-row": rollup.rollupKey } },
                    el(
                      "td",
                      {},
                      el("strong", { text: rollup.name }),
                      rollup.unit
                        ? el("span", { cls: "prood-cf-unit-pill prood-ml-xs", text: rollup.unit })
                        : null,
                    ),
                    el(
                      "td",
                      {},
                      el("span", {
                        cls: "prood-cf-scope-badge",
                        attrs: { "data-scope": rollup.scope },
                        text: rollup.scope === "library" ? t("cf.scope.library") : t("cf.scope.project"),
                      }),
                    ),
                    el("td", { text: summaryText }),
                    el("td", { text: `${rollup.populatedCount}/${rollup.totalCount}` }),
                    el("td", {}, details),
                  );
                }),
              ),
            ),
          ),
        );
        body = el("div", { cls: "prood-stack" }, body, cfSection);
      }
    }

    return el(
      "div",
      {
        cls: "prood-portfolios-detail",
        attrs: { "data-testid": "portfolio-detail" },
      },
      selected.description && el("p",{cls:"prood-muted",text:selected.description}),
      !readOnly && this.summary.render(selected,this.userId,this.i18n,target=>this.pageLink(target),this.element),
      header,
      editProjectsPanel,
      body,
    );
  }

  private renderKpiCard(
    label: string,
    value: string,
    tone?: "danger",
  ): HTMLElement {
    return el(
      "div",
      {
        cls:
          tone === "danger"
            ? "prood-portfolios-kpi prood-portfolios-kpi--danger"
            : "prood-portfolios-kpi",
      },
      el("span", { cls: "prood-portfolios-kpi-label", text: label }),
      el("strong", { cls: "prood-portfolios-kpi-value", text: value }),
    );
  }

  private selector() {
    const {t} = this.i18n;
    const sidebarList = el(
      "aside",
      { cls: "prood-portfolios-list", attrs: { "aria-label": t("portfolios.tab.portfolios") } },
      ...this.portfolios.map((pf) => {
        const isSelected = pf.id === this.selectedPortfolioId;
        return el(
          "button",
          {
            cls: isSelected
              ? "prood-portfolios-list-item is-selected"
              : "prood-portfolios-list-item",
            attrs: {
              "aria-current": isSelected ? "true" : undefined,
              "data-portfolio-id": pf.id,
            },
            on: {
              click: () => {
                if (this.selectedPortfolioId === pf.id) return;
                if (!this.leavePortfolio()) return;
                this.summary.clear();
                if (this.page?.view==="outlook") this.page = {...this.page,ids:[pf.id]};
                if (this.page?.view==="investment") this.page = planRoute(this.page.quarter,this.page.section);
                this.selectedPortfolioId = pf.id;
                this.errorMessage = "";
                this.onRouteChange?.();
                this.editingProjects = false;
                this.editPortfolioVersion = null;
                this.rollup = null;
                this.render();
                if (!this.page) void this.loadSelectedRollup();
              },
            },
          },
          el("span", {
            cls: `prood-portfolio-dot prood-portfolio-dot--${pf.color}`,
            attrs: { "aria-hidden": "true" },
          }),
          el("span", { cls: "prood-portfolios-list-name", text: pf.name }),
          el("span", {
            cls: "prood-portfolios-count-badge",
            text: String(pf.projectIds.length),
          }),
        );
      }),
    );

    if (this.portfolios.length>3) {
      const search = el("input",{type:"search",cls:"prood-input",placeholder:t("pf.search"),attrs:{"aria-label":t("pf.search")}});
      search.oninput = ()=>{
        for (const item of sidebarList.querySelectorAll<HTMLElement>("button")) {
          item.hidden = !item.textContent?.toLowerCase().includes(search.value.trim().toLowerCase());
        }
      };
      sidebarList.prepend(search);
    }
    return sidebarList;
  }

  private renderPortfoliosTab(): HTMLElement {
    const t = (key: MessageKey) => this.i18n.t(key);
    const readOnly = isViewerRole(this.workspaceRole);

    if (this.portfoliosLoading && this.portfolios.length === 0) {
      return loadingEl(t);
    }

    const createPanel =
      !readOnly && this.createFormOpen ? this.renderCreateForm() : null;

    if (this.portfolios.length === 0) {
      return el(
        "div",
        { cls: "prood-portfolios-tab-content" },
        createPanel,
        this.archiveList(),
        el(
          "div",
          { cls: "prood-empty" },
          el("p", { text: t("portfolios.empty") }),
        ),
      );
    }

    const selected = this.getSelectedPortfolio();
    const detailPane = selected
      ? this.page ? this.pageContent(selected,this.page) : this.renderPortfolioDetail(selected)
      : el(
          "div",
          { cls: "prood-empty" },
          el("p", { text: t("portfolios.selectPrompt") }),
        );

    return el(
      "div",
      { cls: "prood-portfolios-tab-content" },
      createPanel,
      detailPane,
      !this.page && this.archiveList(),
    );
  }

  private capacityControl(member: MemberWorkloadDto) {
    const control = this.renderCapacityCell(member);
    if (!canEditMemberCapacity(this.workspaceRole, this.userId, member.userId)) return control;
    const details = el("details", { cls: "prood-capacity-options" },
      el("summary", { text: this.i18n.t("workload.capacityToggle") }), control);
    details.open = !!this.capacityDrafts.get(member.userId) ||
      (typeof window !== "undefined" && !window.matchMedia?.("(max-width: 760px)")?.matches);
    return details;
  }

  private renderCapacityCell(member: MemberWorkloadDto): HTMLElement {
    const t = (key: MessageKey) => this.i18n.t(key);
    const editable = canEditMemberCapacity(
      this.workspaceRole,
      this.userId,
      member.userId,
    );
    if (!editable) {
      return el("span", {
        cls: "prood-muted",
        text: `${member.weeklyCapacityTasks} ${t("workload.tasksUnit")} · ${member.weeklyCapacityHours}${t("workload.hoursUnit")} (${member.defaultTaskHours}${t("workload.perTaskUnit")})`,
      });
    }

    const busy = this.savingCapacityUserId === member.userId;
    const draft = this.capacityDrafts.get(member.userId);
    const savedTasks = String(member.weeklyCapacityTasks);
    const savedHours = String(member.weeklyCapacityHours);
    const savedDefaultHours = String(member.defaultTaskHours);
    const syncDraft = () => {
      const nextTasks = tasksInput.value;
      const nextHours = hoursInput.value;
      const nextDefaultHours = defaultHoursInput.value;
      if (
        nextTasks === savedTasks &&
        nextHours === savedHours &&
        nextDefaultHours === savedDefaultHours
      ) {
        this.capacityDrafts.delete(member.userId);
      } else {
        const existingDraft = this.capacityDrafts.get(member.userId);
        this.capacityDrafts.set(member.userId, {
          tasks: nextTasks,
          hours: nextHours,
          defaultHours: nextDefaultHours,
          baseVersion: existingDraft?.baseVersion ?? member.capacityVersion,
        });
      }
    };
    const tasksInput = el("input", {
      cls: "prood-input prood-capacity-input",
      type: "number",
      val: draft?.tasks ?? savedTasks,
      disabled: busy,
      attrs: {
        min: String(MIN_CAPACITY_TASKS),
        max: String(MAX_CAPACITY_TASKS),
        step: "1",
        "aria-label": `${member.displayName} ${t("workload.tasksUnit")}`,
      },
      on: { input: syncDraft },
    });
    const hoursInput = el("input", {
      cls: "prood-input prood-capacity-input",
      type: "number",
      val: draft?.hours ?? savedHours,
      disabled: busy,
      attrs: {
        min: String(MIN_CAPACITY_HOURS),
        max: String(MAX_CAPACITY_HOURS),
        step: "0.5",
        "aria-label": `${member.displayName} ${t("workload.hoursUnit")}`,
      },
      on: { input: syncDraft },
    });
    const defaultHoursInput = el("input", {
      cls: "prood-input prood-capacity-input",
      type: "number",
      val: draft?.defaultHours ?? savedDefaultHours,
      disabled: busy,
      attrs: {
        min: String(MIN_DEFAULT_TASK_HOURS),
        max: String(MAX_DEFAULT_TASK_HOURS),
        step: "0.25",
        "aria-label": `${member.displayName} ${t("workload.perTaskUnit")}`,
      },
      on: { input: syncDraft },
    });

    return el(
      "div",
      {
        cls: "prood-capacity-editor",
        attrs: { "data-capacity-user": member.userId },
      },
      el(
        "label",
        { cls: "prood-capacity-field" },
        tasksInput,
        el("span", { cls: "prood-muted", text: t("workload.tasksUnit") }),
      ),
      el(
        "label",
        { cls: "prood-capacity-field" },
        hoursInput,
        el("span", { cls: "prood-muted", text: t("workload.hoursUnit") }),
      ),
      el(
        "label",
        { cls: "prood-capacity-field" },
        defaultHoursInput,
        el("span", { cls: "prood-muted", text: t("workload.perTaskUnit") }),
      ),
      el("button", {
        cls: "prood-btn-secondary prood-btn-compact",
        disabled: busy,
        text: busy ? t("portfolios.saving") : t("workload.saveCapacity"),
        on: {
          click: () =>
            void this.handleSaveCapacity(
              member,
              tasksInput,
              hoursInput,
              defaultHoursInput,
            ),
        },
      }),
      draft
        ? el("button", {
            cls: "prood-btn-secondary prood-btn-compact",
            disabled: busy,
            attrs: { "data-capacity-cancel": member.userId },
            text: t("portfolios.cancel"),
            on: {
              click: () => {
                this.capacityDrafts.delete(member.userId);
                this.errorMessage = "";
                this.render();
                void this.loadWorkload();
              },
            },
          })
        : null,
    );
  }

  private closeWorkloadDetail(): void {
    const userId = this.detailUserId;
    const group = this.detailGroup;
    this.detailGroup = undefined;
    this.detailUserId = null;
    // Invalidate in-flight detail requests and release the titles on close.
    this.workloadSeq += 1;
    if (this.workload) {
      const { detail: _detail, groupDetail: _group, ...summary } = this.workload;
      this.workload = summary;
    }
    this.render();
    this.element.querySelector<HTMLButtonElement>(group
      ? `[data-workload-group="${group}"]` : `[data-workload-member="${userId}"]`)?.focus();
  }

  private renderWorkloadDetail(workload: WorkspaceWorkloadResponse): HTMLElement | null {
    const t = (key: MessageKey) => this.i18n.t(key);
    const detail = workload.detail ?? workload.groupDetail;
    if (!detail || ("userId" in detail ? detail.userId !== this.detailUserId : detail.group !== this.detailGroup)) return null;
    const member = workload.members.find(m => m.userId === this.detailUserId);
    if (!member && !this.detailGroup) return null;
    const total = member?.openTasks ?? (this.detailGroup === "previous"
      ? workload.previousOpenTasks ?? 0 : workload.unassignedOpenTasks);
    const names = new Map(this.projects.map(p => [p.id, p.name]));
    for (const project of member?.byProject ?? []) names.set(project.projectId, project.projectName);
    return el("section", {
      cls: "prood-workload-detail",
      attrs: { "aria-labelledby": "workload-detail-title", "data-testid": "workload-detail" },
    },
      el("div", { cls: "prood-workload-heading" },
        el("strong", { id: "workload-detail-title",
          text: !member ? t(this.detailGroup === "previous" ? "workload.previous" : "workload.kpi.unassignedOpen")
            : `${member.displayName} · ${t("workload.breakdown")} · ${member.estimatedHours}${t("workload.hoursUnit")}`,
        }),
        el("button", {
          id: "workload-detail-close", cls: "prood-btn-secondary prood-btn-compact",
          text: t("action.close"), on: { click: () => this.closeWorkloadDetail() },
        }),
      ),
      detail.tasks.length < total &&
        el("span", { cls: "prood-muted", text: t("workload.restricted") }),
      el("ul", { cls: "prood-workload-tasks" },
        ...detail.tasks.map((task) => el("li", {},
          el("button", {
            cls: "prood-portfolios-project-link", text: task.title,
            id: `workload-task-${task.id}`,
            on: { click: () => this.onOpenTask?.(task.id) },
          }),
          el("span", { cls: "prood-muted", text: names.get(task.projectId) }),
          el("span", { text: task.dueOn ?? t("workload.none") }),
          task.allocatedHours != null && el("span", {
            cls: "prood-workload-hours",
          }, task.allocatedHours + t("workload.hoursUnit") + (task.estimateHours == null ? " · " + t("planning.default") : ""),
          el("small", { cls: "prood-muted", attrs: { "data-actual-summary": task.id },
            text: actualSummary(this.i18n, task.estimateHours, task.actualHours) })),
          task.version && canWriteProjectTasks(this.projects.find(p => p.id === task.projectId)?.myRole ?? null) ?
            el("button", { cls: "prood-btn-secondary prood-btn-compact", text: t("planning.move"),
              attrs: { "data-reassign": task.id },
              on: { click: () => void import("./planning.js").then(m =>
                m.reassign(task, workload, this.i18n, () => void this.loadWorkload())) },
            }) : null,
        )),
      ),
    );
  }

  private async toggleDetail(userId: UserId | null, group?: "unassigned" | "previous") {
    if (this.detailUserId === userId && this.detailGroup === group) return this.closeWorkloadDetail();
    this.detailUserId = userId;
    this.detailGroup = group;
    const request = this.loadWorkload();
    const seq = this.workloadSeq;
    await request;
    if (seq === this.workloadSeq && this.activeTab === "workload" && document.activeElement === document.body) {
      this.element.querySelector<HTMLButtonElement>("#workload-detail-close")?.focus();
    }
  }

  private groupCard(group: "unassigned" | "previous", count: number) {
    const label = this.i18n.t(group === "unassigned" ? "workload.kpi.unassignedOpen" : "workload.previous");
    if (!count) return this.renderKpiCard(label, "0");
    return el("button", { cls: "prood-portfolios-kpi", type: "button",
      attrs: { "data-workload-group": group, "aria-expanded": String(this.detailGroup === group) },
      on: { click: () => void this.toggleDetail(null, group) } },
      el("span", { cls: "prood-portfolios-kpi-label", text: label }),
      el("strong", { cls: "prood-portfolios-kpi-value", text: String(count) }));
  }

  private renderWorkloadTab(): HTMLElement {
    const t = (key: MessageKey) => this.i18n.t(key);

    const periods = el("div", {
      cls: "prood-workload-periods",
      attrs: { role: "group", "aria-label": t("workload.period") },
    }, ...(["this_week", "next_week", "none", "all"] as const).map((period) =>
      el("button", {
        id: `workload-period-${period}`,
        text: t(`workload.${period}`),
        attrs: { "aria-pressed": String(this.workloadPeriod === period) },
        on: { click: () => {
          if (this.workloadPeriod === period && this.workload) return;
          this.workloadPeriod = period;
          if (this.detailGroup === "previous") this.detailGroup = undefined;
          this.onRouteChange?.();
          void this.loadWorkload();
        } },
      }),
    ));

    const scopeSelect = el(
      "select",
      {
        cls: "prood-select",
        id: "prood-workload-scope-select",
        on: {
          change: (e) => {
            this.workloadPortfolioFilter = (e.target as HTMLSelectElement)
              .value as PortfolioId | "";
            this.detailUserId = null;
            this.detailGroup = undefined;
            this.onRouteChange?.();
            void this.loadWorkload();
          },
        },
      },
      el("option", {
        val: "",
        text: t("workload.scopeAll"),
        selected: this.workloadPortfolioFilter === "",
      }),
      this.scopeMissing() && el("option", { val: this.workloadPortfolioFilter, selected: true, disabled: true,
        text: t("pf.unavailable") }),
      ...this.portfolios.map((pf) =>
        el("option", {
          val: pf.id,
          text: pf.name,
          selected: this.workloadPortfolioFilter === pf.id,
        }),
      ),
    );

    const subtasksToggle = el(
      "label",
      { cls: "prood-portfolios-toggle" },
      el("input", {
        type: "checkbox",
        checked: this.includeSubtasks,
        on: {
          change: (e) => {
            this.includeSubtasks = (e.target as HTMLInputElement).checked;
            this.onRouteChange?.();
            void this.loadWorkload();
          },
        },
      }),
      el("span", { text: t("workload.includeSubtasks") }),
    );

    const controls = el(
      "div",
      { cls: "prood-workload-controls" },
      periods,
      el(
        "div",
        { cls: "prood-workload-scope-field" },
        el("label", {
          cls: "prood-label",
          attrs: { for: "prood-workload-scope-select" },
          text: t("workload.scopeLabel"),
        }),
        scopeSelect,
      ),
      subtasksToggle,
      el("label", { cls: "prood-portfolios-toggle" },
        el("input", { type: "checkbox", checked: this.distribute, attrs: { "data-distribute": true },
          on: { change: e => {
            this.distribute = (e.target as HTMLInputElement).checked;
            this.onRouteChange?.();
            try { localStorage.setItem(this.allocationKey(), this.distribute ? "1" : "0"); }
            catch { /* Remain usable without browser storage. */ }
            void this.loadWorkload();
          } },
        }), t("planning.distribute")),
    );

    if (this.scopeMissing()) {
      return el("div", { cls: "prood-portfolios-tab-content" }, controls);
    }
    if (this.workloadLoading && !this.workload) {
      return el("div", { cls: "prood-portfolios-tab-content" }, controls, loadingEl(t));
    }

    if (!this.workload) {
      return el("div", { cls: "prood-portfolios-tab-content" }, controls);
    }

    const workload = this.workload;
    const { members, period } = workload;
    const ratio = (value: number, limit: number) => limit > 0 ? Math.round(1000 * value / limit) / 10 + "%" : "—";
    const week = period === "this_week" || period === "next_week"
      ? getTaskDueWeekBounds(workload.asOfDate, period) : null;
    const hint = el("div", { cls: "prood-workload-summary", attrs: { role: "status" } },
      week && el("strong", { text: `${week.start} – ${week.end}` }),
      el("span", { cls: "prood-muted", text: t(
        week ? (this.distribute ? "planning.noHours" : "workload.weeklyHint")
          : period === "none" ? "workload.noneHint" : "workload.allHint",
      ) }),
    );
    const kpis = el(
      "div",
      { cls: "prood-portfolios-kpis" },
      this.renderKpiCard(t("workload.kpi.openTasks"), String(workload.totalOpenTasks)),
      this.renderKpiCard(
        t("workload.kpi.completedTasks"),
        String(workload.totalCompletedTasks),
      ),
      this.groupCard("unassigned", workload.unassignedOpenTasks),
      week && this.renderKpiCard(
        t("workload.kpi.overloadedMembers"),
        String(workload.overloadedMemberCount),
        workload.overloadedMemberCount > 0 ? "danger" : undefined,
      ),
    );

    const table = el(
      "div",
      { cls: "prood-portfolios-table-wrap" },
      el(
        "table",
        {
          cls: "prood-portfolios-table prood-workload-table",
          attrs: { "data-testid": "workload-members-table" },
        },
        el(
          "thead",
          {},
          el(
            "tr",
            {},
            el("th", { text: t("workload.col.member") }),
            el("th", { text: t(week ? "planning.deadlines" : "workload.col.load") }),
            el("th", { text: t(week ? "workload.col.hours" : "workload.estimate") }),
            week && el("th", { text: t("workload.col.utilization") }),
            week && el("th", { text: t("workload.col.status") }),
            el("th", { text: t("workload.col.capacity") }),
          ),
        ),
        el(
          "tbody",
          {},
          ...members.map((member) => {
            const pctValue = Math.min(100, Math.max(0, Math.round(member.utilizationPct)));
            return el(
              "tr",
              {
                attrs: { "data-member-id": member.userId },
              },
              el(
                "td",
                {},
                el(
                  "div",
                  { cls: "prood-workload-member-cell" },
                  el("strong", { text: member.displayName }),
                  el("span", { cls: "prood-badge", text: t(`role.${member.role}`) }),
                ),
              ),
              el("td", { cls: "prood-num-cell" },
                member.openTasks > 0 || member.estimatedHours > 0 ? el("button", {
                  cls: "prood-portfolios-project-link",
                  id: `workload-member-${member.userId}`,
                  attrs: {
                    "data-workload-member": member.userId,
                    "aria-expanded": String(this.detailUserId === member.userId),
                    "aria-label": `${member.displayName} · ${t("workload.breakdown")} (${member.openTasks})`,
                  },
                  text: `${member.openTasks} ${t("workload.tasksUnit")}`,
                  on: { click: () => void this.toggleDetail(member.userId) },
                }) : `0 ${t("workload.tasksUnit")}`,
              ),
              el("td", {
                cls: "prood-num-cell",
                text: week
                  ? `${member.estimatedHours}${t("workload.hoursUnit")} / ${member.weeklyCapacityHours}${t("workload.hoursUnit")}`
                  : `${member.estimatedHours}${t("workload.hoursUnit")}`,
              }, member.defaultEstimateCount ? el("small", { cls: "prood-plan-note",
                text: t("planning.default") + " × " + member.defaultEstimateCount,
              }) : null),
              week && el(
                "td",
                {},
                el(
                  "div",
                  { cls: "prood-meter-wrap" },
                  el("progress", {
                    cls: member.overloaded
                      ? "prood-capacity-progress is-overloaded"
                      : "prood-capacity-progress",
                    attrs: {
                      max: "100",
                      value: String(pctValue),
                    },
                  }),
                  el("span", {
                    cls: "prood-meter-pct",
                    text: `${member.utilizationPct}%`,
                  }),
                ),
                el("small", { cls: "prood-count prood-load-ratios",
                  text: `${t("workload.taskRatio")} ${ratio(member.openTasks, member.weeklyCapacityTasks)} · ${t("workload.hourRatio")} ${ratio(member.estimatedHours, member.weeklyCapacityHours)}`,
                }),
              ),
              week && el(
                "td",
                {},
                el("span", {
                  cls: member.overloaded
                    ? "prood-capacity-status prood-capacity-status--overloaded"
                    : "prood-capacity-status prood-capacity-status--balanced",
                  text: member.overloaded
                    ? t("workload.status.overloaded")
                    : t("workload.status.balanced"),
                }),
              ),
              el("td", {}, this.capacityControl(member)),
            );
          }),
        ),
      ),
    );

    const backlog = period === "this_week" && (workload.previousOpenTasks ?? 0) > 0
      ? this.groupCard("previous", workload.previousOpenTasks!) : null;
    return el("div", { cls: "prood-portfolios-tab-content" }, controls, hint, kpis, backlog,
      this.renderWorkloadDetail(workload), table);
  }

  private refreshHeader(next: HTMLElement): HTMLElement {
    const current = this.element.querySelector<HTMLElement>(":scope > .prood-portfolios-header");
    if (!current) {
      this.element.prepend(next);
      return next;
    }
    // Update the optional selector, title and tabs independently so unchanged
    // controls keep their focus and horizontal scroll during background refreshes.
    for (const selector of [".prood-portfolios-list", ".prood-portfolios-header-top", ".prood-portfolios-tabs"]) {
      const before = current.querySelector(selector);
      const after = next.querySelector(selector);
      if (!after) before?.remove();
      else if (!before) current.prepend(after);
      else if (!before.isEqualNode(after)) before.replaceWith(after);
    }
    return current;
  }

  private render(): void {
    if (!this.canRender()) return;
    if (this.isComposing) {
      this.pendingRenderAfterCompose = true;
      return;
    }
    this.pendingRenderAfterCompose = false;
    const savedFocus = captureFocusState(this.element);
    const t = (key: MessageKey) => this.i18n.t(key);
    const readOnly = isViewerRole(this.workspaceRole);

    const newButton = readOnly || this.activeTab === "workload"
      ? null
      : el("button", {
          cls: "prood-btn prood-btn-primary",
          attrs: { "data-testid": "portfolio-new-btn" },
          text: t("portfolios.newButton"),
          on: {
            click: () => {
              this.activeTab = "portfolios";
              this.createFormOpen = !this.createFormOpen;
              this.render();
            },
          },
        });

    const selected = this.activeTab==="workload" && this.workloadPortfolioFilter ?
      this.portfolios.find(p=>p.id===this.workloadPortfolioFilter) ?? null : this.getSelectedPortfolio();
    const header = el("header",{cls:"prood-portfolios-header"},
      this.activeTab==="portfolios" && (this.portfolios.length>1 || !selected && !!this.portfolios.length) && this.selector(),
      el("div",{cls:"prood-portfolios-header-top"},
        el("h1",{cls:"prood-view-title"},
          el("span",{cls:"pf-emblem"},createNavIcon("projects",20)),
          el("span",{cls:"prood-portfolios-detail-title",text:selected?.name ?? t("portfolios.title")})),newButton),
      this.navigation(selected));
    const feedback = alertBanner(this.errorMessage, this.noticeMessage);
    // Refreshing the list must not detach the editor and interrupt IME or focus.
    if (this.surface && this.element.contains(this.surface.host) && !this.createFormOpen &&
        !this.element.querySelector("[data-testid=portfolio-create-form]")) {
      this.element.querySelector(":scope > .prood-auth-feedback, :scope > .prood-status-banner")?.remove();
      const updated = this.refreshHeader(header);
      if (feedback) updated.after(feedback);
      return;
    }
    const body =
      this.activeTab === "portfolios"
        ? this.renderPortfoliosTab()
        : this.renderWorkloadTab();

    this.element.replaceChildren(header, ...(feedback ? [feedback] : []), body);
    if (!this.page && !readOnly && this.activeTab==="portfolios") this.summary.columns(this.element,this.i18n);
    restoreFocusState(this.element, savedFocus);
  }
}

export function renderPortfoliosView(
  options: PortfoliosViewOptions,
): PortfoliosViewController {
  return new PortfoliosViewController(options);
}
