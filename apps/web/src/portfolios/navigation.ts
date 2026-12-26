import { PortfolioItem } from "../portfolio-item.js";
import { createNavIcon } from "../nav-icons.js";
import { PortfolioSummary } from "../portfolio-summary.js";
import {
  readPortfolioPage,
  writePortfolioPage,
  planRoute,
  outlookRoute,
  type PortfolioPage,
  type PortfolioSurface,
} from "../portfolio-route.js";
import type { PortfolioDto, WorkloadPeriod } from "@prood/contracts";
import type { PortfolioId } from "@prood/domain";
import { el } from "../dom.js";
import {
  type PortfolioHost,
  isViewerRole,
  validPeriod,
  loadingEl,
  type PortfoliosSubTab,
  type PortfoliosViewOptions,
} from "./context.js";

interface NavigationEvents {
  portfolios: () => PortfolioDto[];
  onUnmount: () => void;
  onSelectionChange: () => void;
  onPageChange: () => void;
  onTabChange: () => void;
}

// Owns the route and the lifetime of the lazily mounted plan/outlook.
// Route updates within a mounted page must not replace the editing surface.
export class PortfolioNavigation {
  constructor(
    private readonly host: PortfolioHost,
    private readonly events: NavigationEvents,
    private readonly onDelivery: PortfoliosViewOptions["onDelivery"],
  ) {}

  activeTab: PortfoliosSubTab = "portfolios";
  selectedPortfolioId: PortfolioId | null = null;
  includeSubtasks = true;
  workloadPortfolioFilter: PortfolioId | "" = "";
  distribute = false;
  allocationKey() { return "prood:workdays:" + this.host.context.userId + ":" + this.host.context.workspaceId; }
  restoreAllocation() {
    try { this.distribute = localStorage.getItem(this.allocationKey()) === "1"; }
    catch { this.distribute = false; }
  }
  workloadPeriod: WorkloadPeriod = "this_week";
  page?: PortfolioPage;
  surface?: Pick<PortfolioSurface<PortfolioPage>,"host"|"canLeave">;
  private updateOutlookChoices?: (list:PortfolioDto[])=>void;
  private lifetime?: AbortController;
  private digestRequest = 0;
  readonly summary = new PortfolioSummary();

  readonly item = new PortfolioItem(()=>this.host.i18n,push=>this.host.onRouteChange?.(push),row=>{
    if (!row.quarter || !row.item || !row.revision ||
        !this.events.portfolios().some(p=>p.id===row.portfolio) || isViewerRole(this.host.context.workspaceRole)) return;
    if (this.selectedPortfolioId!==row.portfolio) {
      this.selectedPortfolioId = row.portfolio;
      this.events.onSelectionChange();
    }
    this.openPage({...planRoute(row.quarter),version:row.revision,item:row.item});
  });

  unmountPage() {
    this.digestRequest++;
    this.events.onUnmount();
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

  openPage(target?:PortfolioPage, confirmed=false) {
    if (this.activeTab==="workload") {
      this.page = target;
      this.switchTab("portfolios");
      return;
    }
    if (!confirmed && this.surface?.canLeave && !this.surface.canLeave()) return;
    this.unmountPage();
    this.page = target;
    this.events.onPageChange();
    this.host.element.querySelector<HTMLElement>(".prood-portfolios-tab.is-active")?.focus({preventScroll:true});
  }

  pageLink(target?:PortfolioPage,workload=false) {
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

  navigation(selected:PortfolioDto|null) {
    const {t} = this.host.i18n;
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
    const available = selected && !selected.archivedAt && !isViewerRole(this.host.context.workspaceRole);
    if (available) {
      const q = this.page?.view==="investment" ? this.page.quarter :
        this.page?.from===this.page?.to ? this.page?.from : undefined;
      tab(t("inv.title"),this.page?.view==="investment" ? this.page : planRoute(q));
      tab(t("wf.outlook"),this.page?.view==="outlook" ? this.page : outlookRoute(selected.id,q));
    }
    tab(t("portfolios.tab.workload"),undefined,true);
    if (available && this.host.personal) nav.append(el("button",{cls:"prood-portfolios-tab",text:t("pf.digest"),
      attrs:{"data-pf-weekly":true},on:{click:()=>void this.openDigest(selected.id)}}));
    return nav;
  }

  private async openDigest(id: PortfolioId) {
    const request = ++this.digestRequest;
    const { workspaceId, userId } = this.host.context;
    const tab = this.activeTab;
    const { digest } = await import("../portfolio-editors.js");
    // A rollup refresh replaces the tab strip without changing the user's destination.
    const { context, personal, element } = this.host;
    const selectedId = this.activeTab === "workload" && this.workloadPortfolioFilter
      ? this.workloadPortfolioFilter : this.selectedPortfolioId;
    if (request !== this.digestRequest || !this.host.canRender() || !element.isConnected ||
        tab !== this.activeTab || id !== selectedId || !personal ||
        context.workspaceId !== workspaceId || context.userId !== userId || isViewerRole(context.workspaceRole)) return;
    const current = this.events.portfolios().find(p => p.id === id);
    if (current && !current.archivedAt) await digest(current, this.host.i18n, personal, userId);
  }

  pageContent(selected:PortfolioDto,route:PortfolioPage) {
    if (this.surface) return this.surface.host;
    const host = el("section",{cls:"pf-page",attrs:{"data-pf-page":route.view}},loadingEl(this.host.i18n.t));
    const {signal} = this.lifetime = new AbortController();
    const close = ()=>{ if (!signal.aborted) this.openPage(undefined,true); };
    const update = (next:PortfolioPage)=>{
      if (signal.aborted) return;
      this.page = next;
      this.host.onRouteChange?.();
      const nav = this.host.element.querySelector(".prood-portfolios-tabs");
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
      if (!signal.aborted) host.replaceChildren(el("p",{text:this.host.i18n.t("planning.failed"),attrs:{role:"alert"}}),
        el("button",{text:this.host.i18n.t("pf.retry"),on:{click:()=>this.openPage(route)}}));
    };
    if (route.view==="investment") {
      const page:PortfolioSurface<typeof route> = {...common,route};
      this.surface = page;
      void import("../investment-view.js").then(m=>{
        if (!signal.aborted) m.mountInvestments(host,selected,this.host.context.userId,this.host.context.projects,this.host.i18n,undefined,this.onDelivery,page,
          quarter=>{ if (!signal.aborted) this.openPage(outlookRoute(selected.id,quarter)); });
      }).catch(failed);
    } else {
      const page:PortfolioSurface<typeof route> = {...common,route};
      this.surface = page;
      void import("../portfolio-insights.js").then(m=>{
        if (!signal.aborted) this.updateOutlookChoices = m.outlook(selected,this.events.portfolios(),this.host.i18n,page,this.item);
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

  readScope(params: URLSearchParams) {
    const period = validPeriod(params.get("workload"));
    this.page = period || isViewerRole(this.host.context.workspaceRole) ? undefined : readPortfolioPage(params);
    const entry = params.get("pfEntry") ?? "";
    if (!period && !isViewerRole(this.host.context.workspaceRole) && this.page?.view!=="investment" &&
        /^[a-zA-Z0-9_/-]{1,200}$/.test(entry)) this.item.restore(entry,params);
    this.activeTab = period ? "workload" : "portfolios";
    this.workloadPeriod = period ?? validPeriod(params.get("pfPeriod")) ?? "this_week";
    this.includeSubtasks = params.get("pfSub") !== "0";
    if (params.has("pfAllocation")) this.distribute = params.get("pfAllocation") === "workdays";
    const id = params.get("portfolio") as PortfolioId | null;
    this.selectedPortfolioId = id || null;
    this.workloadPortfolioFilter = id || "";
  }

  restoreRoute(params: URLSearchParams): boolean {
    if (!this.leavePortfolio()) {
      this.host.onRouteChange?.(false);
      return false;
    }
    this.summary.clear();
    this.readScope(params);
    return true;
  }

  reconcilePortfolios(portfolios: PortfolioDto[]) {
    if (!this.selectedPortfolioId && portfolios.length) {
      this.selectedPortfolioId = portfolios[0]!.id;
      if (this.activeTab === "portfolios") this.host.onRouteChange?.(false);
    }
    if (this.page?.view !== "outlook") return;
    if (this.page.ids.some(id => !portfolios.some(p => p.id === id))) this.unmountPage();
    else this.updateOutlookChoices?.(portfolios);
  }

  // A completed mutation must not redirect a user who has since opened a plan or another scope.
  selectAfterSave(origin: PortfolioId | null, id: PortfolioId | null, push = false) {
    if (this.page || this.activeTab !== "portfolios" || this.selectedPortfolioId !== origin) return;
    this.selectedPortfolioId = id;
    this.events.onSelectionChange();
    this.host.onRouteChange?.(push);
  }

  selectPortfolio(id: PortfolioId) {
    if (this.selectedPortfolioId === id || !this.leavePortfolio()) return;
    this.summary.clear();
    if (this.page?.view === "outlook") this.page = { ...this.page, ids: [id] };
    if (this.page?.view === "investment") this.page = planRoute(this.page.quarter, this.page.section);
    this.selectedPortfolioId = id;
    this.events.onSelectionChange();
    this.host.errorMessage = "";
    this.events.onPageChange();
  }

  reset() {
    this.unmountPage();
    this.page = undefined;
    this.selectedPortfolioId = null;
    this.workloadPortfolioFilter = "";
    this.activeTab = "portfolios";
    this.workloadPeriod = "this_week";
    this.includeSubtasks = true;
    this.restoreAllocation();
  }

  private switchTab(tab: PortfoliosSubTab): void {
    if (this.activeTab === tab) return;
    if (!this.leavePortfolio()) return;
    if (tab==="workload") this.page = undefined;
    this.summary.clear();
    if (tab === "workload") {
      this.workloadPortfolioFilter = this.selectedPortfolioId ?? "";
    } else if (this.workloadPortfolioFilter && this.selectedPortfolioId !== this.workloadPortfolioFilter) {
      this.selectedPortfolioId = this.workloadPortfolioFilter;
      this.events.onSelectionChange();
    }
    this.activeTab = tab;
    this.host.onRouteChange?.();
    this.events.onTabChange();
  }
}
