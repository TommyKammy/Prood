import { portfolioSources } from "./portfolio-sources.js";
import { createNavIcon } from "./nav-icons.js";
import { PortfolioReview } from "./portfolio-review.js";
import type { PortfolioDto } from "@prood/contracts";
import { formatCustomFieldNumber, type ProjectId, type TaskPublicId } from "@prood/domain";
import { alertBanner, el } from "./dom.js";
import { captureFocusState, restoreFocusState } from "./realtime.js";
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
import {
  type PortfolioHost,
  isViewerRole,
  validPeriod,
  loadingEl,
  type PortfoliosViewContext,
  type PortfoliosViewOptions,
} from "./portfolios/context.js";
import { PortfolioNavigation } from "./portfolios/navigation.js";
import { PortfolioQueries } from "./portfolios/queries.js";
import { PortfolioEdits } from "./portfolios/edits.js";
import { CapacityEditor } from "./portfolios/capacity-editor.js";
import { WorkloadView } from "./portfolios/workload-view.js";

export type {
  PortfoliosSubTab,
  PortfoliosViewApi,
  PortfoliosViewContext,
  PortfoliosViewOptions,
} from "./portfolios/context.js";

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

  private readonly onSelectProject?: (projectId: ProjectId) => void;
  private readonly listeners = new AbortController();

  private destroyed = false;
  private isComposing = false;
  private pendingRenderAfterCompose = false;

  private review = new PortfolioReview();
  private readonly host: PortfolioHost;
  private readonly nav: PortfolioNavigation;
  private readonly data: PortfolioQueries;
  private readonly edits: PortfolioEdits;
  private readonly capacity: CapacityEditor;
  private readonly workloadView: WorkloadView;

  constructor(options: PortfoliosViewOptions) {
    this.onSelectProject = options.onSelectProject;
    const api = {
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
    this.host = {
      context: {
        workspaceId: options.workspaceId,
        workspaceRole: options.workspaceRole,
        userId: options.userId,
        projects: options.projects,
      },
      i18n: options.i18n,
      element: this.element,
      api,
      personal: options.personal,
      onRouteChange: options.onRouteChange,
      onOpenTask: options.onOpenTask,
      render: () => this.render(),
      refresh: () => this.refresh(),
      canRender: () => this.canRender(),
      errorMessage: "",
      noticeMessage: "",
    };
    this.nav = new PortfolioNavigation(this.host, {
      portfolios: () => this.data.portfolios,
      onUnmount: () => this.data.invalidateItem(),
      onSelectionChange: () => {
        this.data.invalidateRollup();
        this.data.rollup = null;
        this.edits.cancelProjects();
      },
      onPageChange: () => {
        this.data.invalidateRollup();
        this.host.onRouteChange?.();
        this.render();
        if (!this.nav.page) void this.data.loadSelectedRollup({ silent: true });
      },
      onTabChange: () => this.onTabChange(),
    }, options.onDelivery);
    this.data = new PortfolioQueries(this.host, this.nav, () => {
      this.isComposing = this.pendingRenderAfterCompose = false;
      this.edits.reset();
      this.capacity.reset();
    });
    this.edits = new PortfolioEdits(this.host, this.nav, this.data);
    this.capacity = new CapacityEditor(this.host, this.data);
    this.workloadView = new WorkloadView(this.host, this.nav, this.data, this.capacity);

    const period = validPeriod(options.initialPeriod);
    if (period) {
      this.nav.workloadPeriod = period;
      this.nav.activeTab = "workload";
    }
    this.nav.restoreAllocation();
    if (options.initialRoute) this.nav.readScope(options.initialRoute);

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
        if (this.element.isConnected && !this.nav.page && this.nav.activeTab==="portfolios") {
          this.nav.summary.refresh();
          void this.data.overviewItems();
        }
      },{signal:this.listeners.signal});
      window.addEventListener("keydown",event=>{
        if (this.nav.page && this.element.isConnected && event.key==="Escape" && !event.defaultPrevented &&
            !event.isComposing && !document.querySelector("dialog[open]") &&
            (event.target===document.body || this.element.contains(event.target as Node))) {
          this.nav.openPage();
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

  get routePeriod() { return this.nav.routePeriod; }
  get routeScope() { return this.nav.routeScope; }
  backToItemList() { return this.nav.item.backToList(); }
  leavePortfolio() { return this.nav.leavePortfolio(); }
  returnFromTask(id: TaskPublicId) { this.data.returnFromTask(id); }

  openWeeklyWorkload(): void {
    this.restoreRoute(new URLSearchParams({ workload: "this_week" }));
  }

  restoreRoute(params: URLSearchParams): void {
    if (this.destroyed || !this.nav.restoreRoute(params)) return;
    this.edits.cancelProjects();
    this.data.clearResults();
    this.refresh();
  }

  private onTabChange() {
    const tab = this.nav.activeTab;
    this.data.clearResults();
    if (this.data.scopeMissing()) {
      this.host.errorMessage = this.host.i18n.t("pf.unavailable");
      this.render();
      return;
    }
    this.host.errorMessage = "";
    this.host.noticeMessage = "";
    this.render();
    if (tab === "portfolios") {
      if (!this.nav.page && this.nav.selectedPortfolioId) {
        void this.data.loadSelectedRollup();
      }
    } else {
      void this.data.loadWorkload();
    }
  }

  setContext(ctx: PortfoliosViewContext): void {
    if (this.destroyed) return;
    const prev = this.host.context;
    const workspaceChanged = prev.workspaceId !== ctx.workspaceId;
    const actorChanged = prev.userId !== ctx.userId;
    const roleChanged = prev.workspaceRole !== ctx.workspaceRole;
    this.host.context = { ...ctx };

    if (workspaceChanged || actorChanged || roleChanged) {
      // Stop pending reads and writes before mounting any UI for the new access scope.
      this.isComposing = this.pendingRenderAfterCompose = false;
      if (workspaceChanged || actorChanged) {
        const previousTab = this.nav.activeTab;
        this.nav.reset();
        if (!workspaceChanged) this.nav.activeTab = previousTab;
      } else {
        const hadPage = !!this.nav.page || !!this.nav.item.key;
        this.nav.unmountPage();
        if (isViewerRole(ctx.workspaceRole)) this.nav.page = undefined;
        if (hadPage && !this.nav.page) this.host.onRouteChange?.(false);
      }
      this.resetData();
      this.render();
      this.refresh();
      return;
    }
    // The shell recreates the array even when project metadata is unchanged.
    if (prev.projects.length !== ctx.projects.length ||
        prev.projects.some((project, index) => project !== ctx.projects[index])) {
      this.render();
    }
  }

  setI18n(i18n: I18nInstance): void {
    if (this.destroyed) return;
    if (this.host.i18n !== i18n) {
      this.host.i18n = i18n;
      this.render();
    }
  }

  refresh(options?: { silent?: boolean }): void {
    if (this.destroyed) return;
    this.data.refresh(options);
  }

  private resetData() {
    this.data.reset();
    this.edits.reset();
    this.capacity.reset();
    this.review = new PortfolioReview();
    this.host.errorMessage = "";
    this.host.noticeMessage = "";
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.nav.unmountPage();
    this.resetData();
    this.listeners.abort();
    this.element.replaceChildren();
  }

  private canRender(): boolean {
    return !this.destroyed && typeof document !== "undefined";
  }

  refreshPreferences() {
    this.render();
  }

  private renderPortfolioDetail(selected: PortfolioDto): HTMLElement {
    const t = (key: MessageKey) => this.host.i18n.t(key);
    const readOnly = isViewerRole(this.host.context.workspaceRole);

    // Preserve only expansion across rollup redraws. Re-fetch under the current permissions.
    const sources = portfolioSources(
      selected.projectIds.filter(id => this.host.context.projects.some(p => p.id === id)),
      t, id => this.host.onOpenTask?.(id),
    );
    sources.dataset.sourceSummary = selected.id;
    const previous = this.element.querySelector<HTMLDetailsElement>("details[data-source-summary]");
    if (previous?.open && previous.dataset.sourceSummary === selected.id) sources.open = true;

    const pinned = this.host.personal?.read("pf-pin")[0] === selected.id;
    const pin = this.host.personal && el("button", { cls: "prood-btn-secondary prood-btn-compact",
      attrs: { "data-pf-pin": true, "aria-pressed": String(pinned) }, text: t(pinned ? "pf.unpin" : "pf.pin"),
      on: { click: () => { this.host.personal?.write("pf-pin", pinned ? [] : [selected.id]); this.render(); } } });
    const { actions, editProjectsPanel } = this.edits.management(selected);

    const subtasksToggle = el(
      "label",
      { cls: "prood-portfolios-toggle" },
      el("input", {
        type: "checkbox",
        checked: this.nav.includeSubtasks,
        on: {
          change: (e) => {
            this.nav.includeSubtasks = (e.target as HTMLInputElement).checked;
            this.host.onRouteChange?.();
            void this.data.loadSelectedRollup();
          },
        },
      }),
      el("span", { text: t("workload.includeSubtasks") }),
    );

    const header = el("div",{cls:"prood-portfolios-detail-header"},
      el("h2",{text:t("pf.projects") + " · "+selected.projectIds.length}),
      el("div",{cls:"prood-portfolios-detail-toolbar"},subtasksToggle,pin,actions));

    let body: HTMLElement;
    if (this.data.rollupLoading && !this.data.rollup) {
      body = loadingEl(t);
    } else if (!this.data.rollup) {
      body = el("div", { cls: "prood-empty" });
    } else {
      body = this.review.render({
        data: this.data.rollup, i18n: this.host.i18n, personal: this.host.personal,
        item:readOnly ? undefined : (id,origin)=>{
          this.nav.item.open(id,origin);
          void this.data.overviewItems();
        },
        manage: id => !readOnly && (this.host.context.workspaceRole === "admin" || this.host.context.projects.some(p => p.id === id && p.myRole === "admin")),
        refresh: () => this.refresh(), redraw: () => this.render(),
        open: id => this.host.onOpenTask?.(id), select: id => this.onSelectProject?.(id),
        inspect: (metric, ids, origin) => this.data.inspect(metric, ids, origin),
      });
      const cfRollups = this.data.rollup.customFieldRollups;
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
      sources,
      !readOnly && this.nav.summary.render(selected,this.host.context.userId,this.host.i18n,target=>this.nav.pageLink(target),this.element),
      header,
      editProjectsPanel,
      body,
    );
  }

  private selector() {
    const {t} = this.host.i18n;
    const sidebarList = el(
      "aside",
      { cls: "prood-portfolios-list", attrs: { "aria-label": t("portfolios.tab.portfolios") } },
      ...this.data.portfolios.map((pf) => {
        const isSelected = pf.id === this.nav.selectedPortfolioId;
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
              click: () => this.nav.selectPortfolio(pf.id),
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

    if (this.data.portfolios.length>3) {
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
    const t = (key: MessageKey) => this.host.i18n.t(key);
    const readOnly = isViewerRole(this.host.context.workspaceRole);

    if (this.data.portfoliosLoading && this.data.portfolios.length === 0) {
      return loadingEl(t);
    }

    const createPanel =
      !readOnly && this.edits.createFormOpen ? this.edits.renderCreateForm() : null;

    if (this.data.portfolios.length === 0) {
      return el(
        "div",
        { cls: "prood-portfolios-tab-content" },
        createPanel,
        this.edits.archiveList(),
        el(
          "div",
          { cls: "prood-empty" },
          el("p", { text: t("portfolios.empty") }),
        ),
      );
    }

    const selected = this.data.getSelectedPortfolio();
    const detailPane = selected
      ? this.nav.page ? this.nav.pageContent(selected,this.nav.page) : this.renderPortfolioDetail(selected)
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
      !this.nav.page && this.edits.archiveList(),
    );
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
    const t = (key: MessageKey) => this.host.i18n.t(key);
    const readOnly = isViewerRole(this.host.context.workspaceRole);

    const newButton = readOnly || this.nav.activeTab === "workload"
      ? null
      : el("button", {
          cls: "prood-btn prood-btn-primary",
          attrs: { "data-testid": "portfolio-new-btn" },
          text: t("portfolios.newButton"),
          on: {
            click: () => {
              this.nav.activeTab = "portfolios";
              this.edits.createFormOpen = !this.edits.createFormOpen;
              this.render();
            },
          },
        });

    const selected = this.nav.activeTab==="workload" && this.nav.workloadPortfolioFilter ?
      this.data.portfolios.find(p=>p.id===this.nav.workloadPortfolioFilter) ?? null : this.data.getSelectedPortfolio();
    const header = el("header",{cls:"prood-portfolios-header"},
      this.nav.activeTab==="portfolios" && (this.data.portfolios.length>1 || !selected && !!this.data.portfolios.length) && this.selector(),
      el("div",{cls:"prood-portfolios-header-top"},
        el("h1",{cls:"prood-view-title"},
          el("span",{cls:"pf-emblem"},createNavIcon("projects",20)),
          el("span",{cls:"prood-portfolios-detail-title",text:selected?.name ?? t("portfolios.title")})),newButton),
      this.nav.navigation(selected));
    const feedback = alertBanner(this.host.errorMessage, this.host.noticeMessage);
    // Refreshing the list must not detach the editor and interrupt IME or focus.
    if (this.nav.surface && this.element.contains(this.nav.surface.host) && !this.edits.createFormOpen &&
        !this.element.querySelector("[data-testid=portfolio-create-form]")) {
      this.element.querySelector(":scope > .prood-auth-feedback, :scope > .prood-status-banner")?.remove();
      const updated = this.refreshHeader(header);
      if (feedback) updated.after(feedback);
      return;
    }
    const body =
      this.nav.activeTab === "portfolios"
        ? this.renderPortfoliosTab()
        : this.workloadView.renderWorkloadTab();

    this.element.replaceChildren(header, ...(feedback ? [feedback] : []), body);
    if (!this.nav.page && !readOnly && this.nav.activeTab==="portfolios") this.nav.summary.columns(this.element,this.host.i18n);
    restoreFocusState(this.element, savedFocus);
  }
}

export function renderPortfoliosView(
  options: PortfoliosViewOptions,
): PortfoliosViewController {
  return new PortfoliosViewController(options);
}
