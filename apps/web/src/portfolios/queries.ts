import { currentQuarter } from "../portfolio-route.js";
import { metricField, metricLabel } from "../portfolio-review.js";
import type {
  PortfolioDto,
  PortfolioOutlook,
  PortfolioMetric,
  PortfolioRollupResponse,
  WorkspaceWorkloadResponse,
} from "@prood/contracts";
import type { ProjectId, TaskPublicId, UserId } from "@prood/domain";
import { apiRequest } from "../api.js";
import { el } from "../dom.js";
import { type PortfolioHost, isViewerRole, loadingEl, resolveApiMessage } from "./context.js";
import type { PortfolioNavigation } from "./navigation.js";

// One sequence per request family. A scope reset invalidates even requests
// for the same workspace and user when their permissions have changed.
export class PortfolioQueries {
  constructor(
    private readonly host: PortfolioHost,
    private readonly nav: PortfolioNavigation,
    private readonly onUnavailable: () => void,
  ) {}

  portfolios: PortfolioDto[] = [];
  archived: PortfolioDto[] = [];
  portfoliosLoading = true;
  rollup: PortfolioRollupResponse | null = null;
  rollupLoading = false;
  workload: WorkspaceWorkloadResponse | null = null;
  workloadLoading = false;
  detailUserId: UserId | null = null;
  detailGroup?: "unassigned" | "previous";
  private detailSeq = 0;
  private listSeq = 0;
  private rollupSeq = 0;
  private workloadSeq = 0;
  private drawer?: {
    dialog: HTMLDialogElement; metric: PortfolioMetric; ids: ProjectId[]; scroll: number;
    task?: TaskPublicId; focus?: TaskPublicId;
  };

  invalidateItem() {
    this.detailSeq++;
  }

  invalidateRollup() {
    this.rollupSeq++;
    this.rollupLoading = false;
    this.invalidateItem();
    this.dismissDrawer();
  }

  clearResults() {
    this.invalidateRollup();
    this.workloadSeq++;
    this.workloadLoading = false;
    this.workload = this.rollup = null;
    this.detailUserId = null;
    this.detailGroup = undefined;
  }

  reset() {
    this.listSeq++;
    this.archived = [];
    this.portfolios = [];
    this.portfoliosLoading = true;
    this.clearResults();
  }

  refresh(options?: { silent?: boolean }) {
    if (!this.nav.page) this.invalidateItem();
    void this.loadPortfoliosList(options);
    if (this.nav.activeTab === "workload") void this.loadWorkload(options);
  }

  getSelectedPortfolio(): PortfolioDto | null {
    if (!this.nav.selectedPortfolioId) return null;
    return (
      this.portfolios.find((item) => item.id === this.nav.selectedPortfolioId) ??
      null
    );
  }

  async overviewItems() {
    const selected = this.getSelectedPortfolio();
    if (!this.nav.item.key || this.nav.page || !selected || isViewerRole(this.host.context.workspaceRole)) return;
    const seq = ++this.detailSeq;
    const quarter = currentQuarter();
    const query = new URLSearchParams({ids:selected.id,from:quarter,to:quarter,mode:"investment",
      includeSubtasks:String(this.nav.includeSubtasks)});
    const result = await apiRequest<PortfolioOutlook>("/api/v1/workspaces/"+this.host.context.workspaceId+"/portfolio-outlook?"+query);
    if (seq!==this.detailSeq || !this.nav.item.key || this.nav.selectedPortfolioId!==selected.id) return;
    if (!result.ok) return this.nav.item.unavailable();
    const order = [...this.host.element.querySelectorAll<HTMLElement>(".pf-table [data-pf-project-item]")].map(n=>n.dataset.pfProjectItem);
    const rows = order.flatMap(id=>result.data.rows.filter(row=>row.project===id));
    this.nav.item.update({rows,names:new Map([[selected.id,selected.name]]),
      origin:row=>this.host.element.querySelector<HTMLElement>('[data-pf-project-item="'+row.project+'"]') ?? undefined});
  }

  addPortfolio(portfolio: PortfolioDto) {
    this.portfolios = [portfolio, ...this.portfolios.filter(p => p.id !== portfolio.id)];
  }

  mergePortfolio(portfolio: PortfolioDto) {
    const index = this.portfolios.findIndex(item => item.id === portfolio.id);
    if (index < 0) return;
    // Deletion protection comes from the list, not the aggregate response.
    this.portfolios[index] = { ...this.portfolios[index], ...portfolio };
  }

  async loadPortfoliosList(options?: {
    silent?: boolean;
  }): Promise<void> {
    const seq = ++this.listSeq;
    const workspaceId = this.host.context.workspaceId;
    const silent = options?.silent === true && this.portfolios.length > 0;
    this.portfoliosLoading = !silent && this.portfolios.length === 0;
    if (this.host.canRender() && this.portfoliosLoading) {
      this.host.render();
    }

    const res = await this.host.api.listPortfolios(workspaceId);
    if (
      !this.host.canRender() ||
      seq !== this.listSeq ||
      workspaceId !== this.host.context.workspaceId
    ) {
      return;
    }

    this.portfoliosLoading = false;
    this.nav.summary.clear();
    if (!res.ok) {
      this.host.errorMessage = resolveApiMessage(this.host.i18n, res.messageKey);
      // A background list outage must not destroy a mounted investment editor.
      // Authorization failures and disappearing scopes still clear the page.
      const transient = res.status === 0 || res.status === 429 || res.status >= 500;
      if (transient && this.nav.page?.view === "investment" && this.nav.surface) {
        this.host.render();
        return;
      }
      this.archived = [];
      this.portfolios = [];
      this.nav.unmountPage();
      this.clearResults();
      if (!transient) this.onUnavailable();
      this.host.render();
      return;
    }

    this.host.errorMessage = "";
    this.archived = res.data.archived ?? [];
    this.portfolios = [...res.data.portfolios];
    this.nav.reconcilePortfolios(this.portfolios);
    if (this.scopeMissing()) {
      this.nav.unmountPage();
      this.clearResults();
      this.onUnavailable();
      this.host.errorMessage = this.host.i18n.t("pf.unavailable");
    }
    this.host.render();
    if (!this.nav.page && !this.scopeMissing() && this.nav.activeTab === "portfolios" && this.nav.selectedPortfolioId) {
      void this.loadSelectedRollup(options);
    }
  }

  scopeMissing() {
    const { id } = this.nav.routeScope;
    return !!id && !this.portfoliosLoading && !this.portfolios.some(item => item.id === id);
  }

  async loadSelectedRollup(options?: {
    silent?: boolean;
  }): Promise<void> {
    const portfolioId = this.nav.selectedPortfolioId;
    if (!portfolioId) {
      this.rollupSeq += 1;
      this.rollup = null;
      this.rollupLoading = false;
      if (this.host.canRender()) this.host.render();
      return;
    }

    const seq = ++this.rollupSeq;
    this.invalidateItem();
    const workspaceId = this.host.context.workspaceId;
    const silent = options?.silent === true && this.rollup !== null;
    if (!silent) {
      this.rollupLoading = true;
      if (this.host.canRender()) this.host.render();
    }

    const drawer = this.drawer?.dialog.open ? this.drawer : undefined;
    const res = await this.host.api.getPortfolioRollup(workspaceId, portfolioId, {
      metric: drawer?.metric,
      detailProject: drawer?.ids.length === 1 ? drawer.ids[0] : undefined,
      includeSubtasks: this.nav.includeSubtasks,
    });
    if (
      !this.host.canRender() ||
      seq !== this.rollupSeq ||
      workspaceId !== this.host.context.workspaceId ||
      portfolioId !== this.nav.selectedPortfolioId
    ) {
      return;
    }

    this.rollupLoading = false;
    if (!res.ok) {
      if (!this.nav.page) {
        this.detailSeq++;
        this.nav.item.unavailable();
      }
      this.dismissDrawer();
      this.host.errorMessage = resolveApiMessage(this.host.i18n, res.messageKey);
      this.rollup = null;
      this.host.render();
      return;
    }

    this.host.errorMessage = "";
    this.rollup = res.data;
    void this.overviewItems();
    if (drawer && this.drawer === drawer && drawer.dialog.open) this.renderDrawer(res.data);
    this.mergePortfolio(res.data.portfolio);
    this.host.render();
  }

  closeWorkloadDetail() {
    this.detailGroup = undefined;
    this.detailUserId = null;
    this.workloadSeq++;
    this.workloadLoading = false;
    if (this.workload) {
      const { detail: _detail, groupDetail: _group, ...summary } = this.workload;
      this.workload = summary;
    }
  }

  async openWorkloadDetail(userId: UserId | null, group?: "unassigned" | "previous") {
    this.detailUserId = userId;
    this.detailGroup = group;
    const request = this.loadWorkload();
    const seq = this.workloadSeq;
    await request;
    return seq === this.workloadSeq;
  }

  async loadWorkload(options?: { silent?: boolean }): Promise<void> {
    if (this.nav.activeTab !== "workload") return;
    const seq = ++this.workloadSeq;
    const workspaceId = this.host.context.workspaceId;
    const filterPortfolioId = this.nav.workloadPortfolioFilter || undefined;
    const includeSubtasks = this.nav.includeSubtasks;

    const detailUserId = this.detailUserId;
    const silent = options?.silent === true && this.workload !== null;
    if (!silent) {
      this.workloadLoading = true;
      this.workload = null;
      if (this.host.canRender()) this.host.render();
    }

    const res = await this.host.api.getWorkspaceWorkload(workspaceId, {
      ...(filterPortfolioId ? { portfolioId: filterPortfolioId } : {}),
      includeSubtasks,
      period: this.nav.workloadPeriod,
      ...(this.nav.distribute ? { allocation: "workdays" as const } : {}),
      ...(detailUserId ? { detailUserId } : {}),
      ...(this.detailGroup ? { detailGroup: this.detailGroup } : {}),
    });
    if (
      !this.host.canRender() ||
      seq !== this.workloadSeq ||
      workspaceId !== this.host.context.workspaceId
    ) {
      return;
    }

    this.workloadLoading = false;
    if (!res.ok) {
      this.workload = null;
      this.detailUserId = null;
      this.detailGroup = undefined;
      this.host.errorMessage = resolveApiMessage(this.host.i18n, res.messageKey);
      this.host.render();
      return;
    }

    this.host.errorMessage = "";
    this.workload = res.data;
    this.detailGroup = res.data.groupDetail?.group;
    this.detailUserId = res.data.detail?.userId ?? null;
    this.host.render();
  }

  dismissDrawer() {
    this.drawer?.dialog.remove();
    this.drawer = undefined;
  }

  inspect(metric: PortfolioMetric, ids: ProjectId[], origin: HTMLButtonElement) {
    this.dismissDrawer();
    const dialog = el("dialog", { cls: "pf-drawer", attrs: {
      "data-pf-detail": metric, "aria-label": this.host.i18n.t(metricLabel[metric]),
    } });
    const project = origin.closest("tr")?.dataset.projectId;
    this.drawer = { dialog, metric, ids, scroll: 0 };
    dialog.onkeydown = e => e.stopPropagation();
    dialog.onclose = () => {
      if (this.drawer?.dialog !== dialog || this.drawer.task || dialog.open) return;
      this.dismissDrawer();
      const scope = project ? this.host.element.querySelector('[data-project-id="' + project + '"]') : this.host.element;
      const target = origin.isConnected ? origin : scope?.querySelector<HTMLButtonElement>('[data-pf-metric="' + metric + '"]');
      (target && !target.disabled ? target : this.host.element.querySelector<HTMLElement>(".pf-filters summary"))?.focus({ preventScroll: true });
    };
    document.body.append(dialog);
    dialog.showModal();
    dialog.append(loadingEl(this.host.i18n.t));
    void this.loadSelectedRollup({ silent: true });
  }

  returnFromTask(id: TaskPublicId) {
    if (!this.drawer?.task) return;
    this.drawer.task = undefined;
    this.drawer.focus = id;
    this.drawer.dialog.replaceChildren(loadingEl(this.host.i18n.t));
    this.drawer.dialog.showModal();
    void this.loadSelectedRollup({ silent: true });
  }

  private renderDrawer(data: PortfolioRollupResponse) {
    const current = this.drawer;
    if (!current) return;
    const { metric, ids, dialog, focus } = current;
    current.focus = undefined;
    const { t } = this.host.i18n;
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
          this.host.onOpenTask?.(item.id);
        } } }, el("strong", { text: item.title }), el("small", { text: [names.get(item.projectId),item.dueOn].filter(Boolean).join(" · ") }))));
    const count = data.projects.reduce((total, row) =>
      ids.includes(row.projectId) ? total + row[metricField[metric]] : total, 0);
    if (count > tasks.length) dialog.append(el("p", { text: t("pf.partial") }));
    else if (!tasks.length) dialog.append(el("p", { text: t("pf.none") }));
    dialog.scrollTop = scroll;
    (dialog.querySelector<HTMLElement>('[data-pf-task="' + before + '"]') ?? close).focus({ preventScroll: true });
  }

}
