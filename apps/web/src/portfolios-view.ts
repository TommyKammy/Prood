import { actualSummary } from "./hours.js";
import type {
  CreatePortfolioRequest,
  DeletePortfolioResponse,
  MemberWorkloadDto,
  PortfolioDto,
  PortfolioListResponse,
  PortfolioProjectRollupDto,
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
  type ProjectHealthStatus,
  type ProjectId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
  type WorkspaceRole,
} from "@prood/domain";
import type { ApiCallResult } from "./api.js";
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
    params?: { asOfDate?: string; includeSubtasks?: boolean },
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
  onRouteChange?: () => void;
  i18n: I18nInstance;
  onSelectProject?: (projectId: ProjectId) => void;
  onOpenTask?: (taskId: TaskPublicId) => void;
  api?: Partial<PortfoliosViewApi>;
}

const HEALTH_STATUS_MESSAGE_KEYS: Record<ProjectHealthStatus, MessageKey> = {
  on_track: "project.status.on_track",
  at_risk: "project.status.at_risk",
  off_track: "project.status.off_track",
  on_hold: "project.status.on_hold",
  complete: "project.status.complete",
  dropped: "project.status.dropped",
};

const HEALTH_BREAKDOWN_ORDER: readonly (ProjectHealthStatus | "unset")[] = [
  "on_track",
  "at_risk",
  "off_track",
  "on_hold",
  "complete",
  "dropped",
  "unset",
];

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
  private readonly onSelectProject?: (projectId: ProjectId) => void;
  private readonly onOpenTask?: (taskId: TaskPublicId) => void;
  private readonly api: PortfoliosViewApi;
  private readonly listeners = new AbortController();

  private activeTab: PortfoliosSubTab = "portfolios";
  private portfolios: PortfolioDto[] = [];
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
  private readonly onRouteChange?: () => void;

  get routePeriod() {
    return this.activeTab === "workload" ? this.workloadPeriod : null;
  }

  openWeeklyWorkload(): void {
    this.workloadPortfolioFilter = "";
    this.includeSubtasks = true;
    this.activeTab = "portfolios";
    this.restorePeriod("this_week");
  }

  restorePeriod(value: string | null): void {
    const period = validPeriod(value);
    if (this.routePeriod === period) return;
    this.activeTab = period ? "workload" : "portfolios";
    this.detailGroup = undefined;
    this.detailUserId = null;
    this.workloadPeriod = period ?? "this_week";
    this.workloadSeq++;
    if (period) void this.loadWorkload();
    else this.render();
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
    const metaChanged =
      this.workspaceRole !== ctx.workspaceRole ||
      this.userId !== ctx.userId ||
      this.projects !== ctx.projects;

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
    void this.loadPortfoliosList(options);
    if (this.activeTab === "workload") {
      void this.loadWorkload(options);
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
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
    this.listSeq += 1;
    this.rollupSeq += 1;
    this.workloadSeq += 1;
    this.createSeq += 1;
    this.projectsSeq += 1;
    this.deleteSeq += 1;
    this.capacitySeq += 1;
    this.portfolios = [];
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
    if (!res.ok) {
      this.errorMessage = resolveApiMessage(this.i18n, res.messageKey);
      this.render();
      return;
    }

    this.errorMessage = "";
    this.portfolios = [...res.data.portfolios];
    const selectedStillExists =
      this.selectedPortfolioId !== null &&
      this.portfolios.some((item) => item.id === this.selectedPortfolioId);
    if (!selectedStillExists) {
      this.selectedPortfolioId = this.portfolios[0]?.id ?? null;
      this.rollup = null;
      this.editingProjects = false;
      this.editPortfolioVersion = null;
    }
    let clearedWorkloadFilter = false;
    if (
      this.workloadPortfolioFilter &&
      !this.portfolios.some((item) => item.id === this.workloadPortfolioFilter)
    ) {
      this.workloadPortfolioFilter = "";
      this.workload = null;
      this.detailUserId = null;
      this.detailGroup = undefined;
      this.errorMessage = "";
      clearedWorkloadFilter = true;
    }

    this.render();
    if (this.activeTab === "portfolios" && this.selectedPortfolioId) {
      void this.loadSelectedRollup(options);
    } else if (this.activeTab === "workload" && clearedWorkloadFilter) {
      void this.loadWorkload(options);
    }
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

    const res = await this.api.getPortfolioRollup(workspaceId, portfolioId, {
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
      this.errorMessage = resolveApiMessage(this.i18n, res.messageKey);
      this.rollup = null;
      this.render();
      return;
    }

    this.errorMessage = "";
    this.rollup = res.data;
    const updatedIdx = this.portfolios.findIndex(
      (item) => item.id === res.data.portfolio.id,
    );
    if (updatedIdx >= 0) {
      this.portfolios[updatedIdx] = res.data.portfolio;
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
    this.activeTab = tab;
    this.onRouteChange?.();
    this.errorMessage = "";
    this.noticeMessage = "";
    this.render();
    if (tab === "portfolios") {
      if (this.selectedPortfolioId) {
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
    this.selectedPortfolioId = res.data.portfolio.id;
    this.editingProjects = false;
    this.rollup = null;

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
      this.portfolios[idx] = res.data.portfolio;
    }
    this.render();
    void this.loadSelectedRollup();
    if (this.activeTab === "workload") {
      void this.loadWorkload();
    }
  }

  private async handleDeleteSelected(): Promise<void> {
    const selected = this.getSelectedPortfolio();
    if (
      !selected ||
      this.deletingPortfolio ||
      isViewerRole(this.workspaceRole)
    ) {
      return;
    }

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

    this.selectedPortfolioId = null;
    this.rollup = null;
    this.editingProjects = false;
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

  private formatHealthLabel(status: ProjectHealthStatus | null): string {
    const t = (key: MessageKey) => this.i18n.t(key);
    if (!status) {
      return t("portfolios.health.unset");
    }
    return t(HEALTH_STATUS_MESSAGE_KEYS[status]);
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

  private renderRollupTable(projects: readonly PortfolioProjectRollupDto[]): HTMLElement {
    const t = (key: MessageKey) => this.i18n.t(key);
    if (projects.length === 0) {
      return el(
        "div",
        { cls: "prood-empty" },
        el("p", { text: t("portfolios.noProjectsLinked") }),
      );
    }

    return el(
      "div",
      { cls: "prood-portfolios-table-wrap" },
      el(
        "table",
        {
          cls: "prood-portfolios-table",
          attrs: { "data-testid": "portfolio-rollup-table" },
        },
        el(
          "thead",
          {},
          el(
            "tr",
            {},
            el("th", { text: t("portfolios.col.project") }),
            el("th", { text: t("portfolios.col.status") }),
            el("th", { text: t("portfolios.col.open") }),
            el("th", { text: t("portfolios.col.completed") }),
            el("th", { text: t("portfolios.col.overdue") }),
            el("th", { text: t("portfolios.col.progress") }),
          ),
        ),
        el(
          "tbody",
          {},
          ...projects.map((row) =>
            el(
              "tr",
              {
                attrs: { "data-project-id": row.projectId },
              },
              el(
                "td",
                {},
                row.archivedAt !== null
                  ? el("span", {
                      cls: "prood-muted",
                      text: row.name,
                    })
                  : el("button", {
                      cls: "prood-portfolios-project-link",
                      text: row.name,
                      on: {
                        click: () => this.onSelectProject?.(row.projectId),
                      },
                    }),
              ),
              el(
                "td",
                {},
                el("span", {
                  cls: `prood-portfolios-health-pill prood-portfolios-health-pill--${
                    row.projectStatus ?? "unset"
                  }`,
                  text: this.formatHealthLabel(row.projectStatus),
                }),
                !row.archivedAt && el("button", { cls: "prood-portfolios-project-link prood-report-link",
                  text: (row.reportStale ? this.i18n.t("planning.stale") : this.i18n.t("planning.reports")) +
                    (row.reportDate ? " · " + row.reportDate : ""),
                  attrs: { "data-portfolio-report": row.projectId },
                  on: { click: () => void import("./planning.js").then(m => m.reports(
                    { id: row.projectId, name: row.name, workspaceId: this.workspaceId }, this.i18n, false,
                    () => this.refresh())) },
                }),
              ),
              el("td", {
                cls: "prood-num-cell",
                text: String(row.openTasks),
              }),
              el("td", {
                cls: "prood-num-cell",
                text: String(row.completedTasks),
              }),
              el("td", {
                cls:
                  row.overdueTasks > 0
                    ? "prood-num-cell prood-portfolios-overdue"
                    : "prood-num-cell",
                text: String(row.overdueTasks),
              }),
              el("td", {
                cls: "prood-num-cell",
                text: `${row.avgProgress}%`,
              }),
            ),
          ),
        ),
      ),
    );
  }

  private renderPortfolioDetail(selected: PortfolioDto): HTMLElement {
    const t = (key: MessageKey) => this.i18n.t(key);
    const readOnly = isViewerRole(this.workspaceRole);

    const actions = readOnly
      ? null
      : el(
          "div",
          { cls: "prood-portfolios-detail-actions" },
          el("button", {
            cls: "prood-btn",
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
          el("button", {
            cls: "prood-btn prood-btn-danger",
            disabled: this.deletingPortfolio || this.savingProjects,
            text: t("portfolios.delete"),
            on: {
              click: () => void this.handleDeleteSelected(),
            },
          }),
        );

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
            void this.loadSelectedRollup();
          },
        },
      }),
      el("span", { text: t("workload.includeSubtasks") }),
    );

    const header = el(
      "div",
      { cls: "prood-portfolios-detail-header" },
      el(
        "div",
        { cls: "prood-portfolios-detail-title-group" },
        el("span", {
          cls: `prood-portfolio-dot prood-portfolio-dot--${selected.color}`,
          attrs: { "aria-hidden": "true" },
        }),
        el(
          "div",
          {},
          el("h2", { cls: "prood-portfolios-detail-title", text: selected.name }),
          selected.description
            ? el("p", { cls: "prood-muted", text: selected.description })
            : null,
        ),
      ),
      el(
        "div",
        { cls: "prood-portfolios-detail-toolbar" },
        subtasksToggle,
        actions,
      ),
    );

    let body: HTMLElement;
    if (this.rollupLoading && !this.rollup) {
      body = loadingEl(t);
    } else if (!this.rollup) {
      body = el("div", { cls: "prood-empty" });
    } else {
      const { totals, projects } = this.rollup;
      const kpis = el(
        "div",
        { cls: "prood-portfolios-kpis" },
        this.renderKpiCard(t("portfolios.kpi.projects"), String(totals.projectCount)),
        this.renderKpiCard(t("portfolios.kpi.openTasks"), String(totals.openTasks)),
        this.renderKpiCard(
          t("portfolios.kpi.completedTasks"),
          String(totals.completedTasks),
        ),
        this.renderKpiCard(
          t("portfolios.kpi.overdueTasks"),
          String(totals.overdueTasks),
          totals.overdueTasks > 0 ? "danger" : undefined,
        ),
        this.renderKpiCard(
          t("portfolios.kpi.avgProgress"),
          `${totals.avgProgress}%`,
        ),
      );

      const breakdownPills = HEALTH_BREAKDOWN_ORDER.filter(
        (key) => (totals.statusBreakdown[key] ?? 0) > 0,
      ).map((key) =>
        el("span", {
          cls: `prood-portfolios-health-pill prood-portfolios-health-pill--${key}`,
          text: `${this.formatHealthLabel(key === "unset" ? null : key)}: ${
            totals.statusBreakdown[key]
          }`,
        }),
      );

      body = el(
        "div",
        { cls: "prood-portfolios-rollup-body" },
        kpis,
        breakdownPills.length > 0
          ? el("div", { cls: "prood-portfolios-health-row" }, ...breakdownPills)
          : null,
        this.renderRollupTable(projects),
      );
    }

    return el(
      "div",
      {
        cls: "prood-portfolios-detail",
        attrs: { "data-testid": "portfolio-detail" },
      },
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
        el(
          "div",
          { cls: "prood-empty" },
          el("p", { text: t("portfolios.empty") }),
        ),
      );
    }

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
                this.selectedPortfolioId = pf.id;
                this.editingProjects = false;
                this.editPortfolioVersion = null;
                this.rollup = null;
                this.render();
                void this.loadSelectedRollup();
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

    const selected = this.getSelectedPortfolio();
    const detailPane = selected
      ? this.renderPortfolioDetail(selected)
      : el(
          "div",
          { cls: "prood-empty" },
          el("p", { text: t("portfolios.selectPrompt") }),
        );

    return el(
      "div",
      { cls: "prood-portfolios-tab-content" },
      createPanel,
      el("div", { cls: "prood-portfolios-layout" }, sidebarList, detailPane),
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
            void this.loadWorkload();
          },
        },
      },
      el("option", {
        val: "",
        text: t("workload.scopeAll"),
        selected: this.workloadPortfolioFilter === "",
      }),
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
            try { localStorage.setItem(this.allocationKey(), this.distribute ? "1" : "0"); }
            catch { /* Remain usable without browser storage. */ }
            void this.loadWorkload();
          } },
        }), t("planning.distribute")),
    );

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

    const tabs = el(
      "div",
      {
        cls: "prood-portfolios-tabs",
        attrs: { role: "tablist" },
      },
      el("button", {
        cls:
          this.activeTab === "portfolios"
            ? "prood-portfolios-tab is-active"
            : "prood-portfolios-tab",
        attrs: {
          role: "tab",
          "aria-selected": this.activeTab === "portfolios" ? "true" : "false",
          "data-testid": "portfolios-tab-portfolios",
        },
        text: t("portfolios.tab.portfolios"),
        on: {
          click: () => this.switchTab("portfolios"),
        },
      }),
      el("button", {
        cls:
          this.activeTab === "workload"
            ? "prood-portfolios-tab is-active"
            : "prood-portfolios-tab",
        attrs: {
          role: "tab",
          "aria-selected": this.activeTab === "workload" ? "true" : "false",
          "data-testid": "portfolios-tab-workload",
        },
        text: t("portfolios.tab.workload"),
        on: {
          click: () => this.switchTab("workload"),
        },
      }),
    );

    const header = el(
      "header",
      { cls: "prood-portfolios-header" },
      el(
        "div",
        { cls: "prood-portfolios-header-top" },
        el("h1", { cls: "prood-view-title", text: t("portfolios.title") }),
        newButton,
      ),
      tabs,
    );

    const feedback = alertBanner(this.errorMessage, this.noticeMessage);
    const body =
      this.activeTab === "portfolios"
        ? this.renderPortfoliosTab()
        : this.renderWorkloadTab();

    this.element.replaceChildren(header, ...(feedback ? [feedback] : []), body);
    restoreFocusState(this.element, savedFocus);
  }
}

export function renderPortfoliosView(
  options: PortfoliosViewOptions,
): PortfoliosViewController {
  return new PortfoliosViewController(options);
}
