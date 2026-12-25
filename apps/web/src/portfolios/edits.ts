import type { PortfolioDto } from "@prood/contracts";
import { PORTFOLIO_COLORS, type PortfolioColor, type ProjectId } from "@prood/domain";
import { el } from "../dom.js";
import type { MessageKey } from "../i18n/messages.js";
import { type PortfolioHost, isViewerRole, resolveApiMessage } from "./context.js";
import type { PortfolioNavigation } from "./navigation.js";
import type { PortfolioQueries } from "./queries.js";

export class PortfolioEdits {
  constructor(
    private readonly host: PortfolioHost,
    private readonly nav: PortfolioNavigation,
    private readonly data: PortfolioQueries,
  ) {}

  createFormOpen = false;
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

  private createSeq = 0;
  private projectsSeq = 0;
  private deleteSeq = 0;
  private investmentDialog?: HTMLDialogElement;

  cancelProjects() {
    this.projectsSeq++;
    this.editingProjects = false;
    this.editProjectIds.clear();
    this.editPortfolioVersion = null;
    this.savingProjects = false;
  }

  reset() {
    this.investmentDialog?.close();
    this.investmentDialog = undefined;
    this.createSeq++;
    this.deleteSeq++;
    this.cancelProjects();
    this.createFormOpen = false;
    this.createName = "";
    this.createDescription = "";
    this.createColor = "blue";
    this.createProjectIds.clear();
    this.creatingPortfolio = false;
    this.deletingPortfolio = false;
  }

  private async handleCreateSubmit(event: Event): Promise<void> {
    event.preventDefault();
    if (this.creatingPortfolio || isViewerRole(this.host.context.workspaceRole)) return;
    const name = this.createName.trim();
    if (!name) return;

    const seq = ++this.createSeq;
    const origin = this.nav.selectedPortfolioId;
    const workspaceId = this.host.context.workspaceId;
    this.creatingPortfolio = true;
    this.host.errorMessage = "";
    this.host.noticeMessage = "";
    this.host.render();

    const projectIds = Array.from(this.createProjectIds);
    const res = await this.host.api.createPortfolio(workspaceId, {
      name,
      description: this.createDescription.trim(),
      color: this.createColor,
      ...(projectIds.length > 0 ? { projectIds } : {}),
    });

    if (
      !this.host.canRender() ||
      seq !== this.createSeq ||
      workspaceId !== this.host.context.workspaceId
    ) {
      return;
    }

    this.creatingPortfolio = false;
    if (!res.ok) {
      this.host.errorMessage = resolveApiMessage(this.host.i18n, res.messageKey);
      this.host.render();
      return;
    }

    this.createFormOpen = false;
    this.createName = "";
    this.createDescription = "";
    this.createColor = "blue";
    this.createProjectIds.clear();
    // The created scope is valid even if the user switches tabs before the list refresh finishes.
    this.data.addPortfolio(res.data.portfolio);
    this.nav.selectAfterSave(origin, res.data.portfolio.id, true);
    await this.data.loadPortfoliosList();
  }

  private async handleSaveProjects(): Promise<void> {
    const selected = this.data.getSelectedPortfolio();
    if (!selected || this.savingProjects || isViewerRole(this.host.context.workspaceRole)) {
      return;
    }

    const seq = ++this.projectsSeq;
    const workspaceId = this.host.context.workspaceId;
    this.savingProjects = true;
    this.host.errorMessage = "";
    this.host.noticeMessage = "";
    this.host.render();

    const res = await this.host.api.setPortfolioProjects(workspaceId, selected.id, {
      expectedVersion: this.editPortfolioVersion ?? selected.version,
      projectIds: Array.from(this.editProjectIds),
    });

    if (
      !this.host.canRender() ||
      seq !== this.projectsSeq ||
      workspaceId !== this.host.context.workspaceId
    ) {
      return;
    }

    this.savingProjects = false;
    if (!res.ok) {
      this.host.errorMessage = resolveApiMessage(this.host.i18n, res.messageKey);
      this.host.render();
      return;
    }

    this.editingProjects = false;
    this.editPortfolioVersion = null;
    this.data.mergePortfolio(res.data.portfolio);
    this.host.render();
    if (!this.nav.page && this.nav.activeTab === "portfolios") void this.data.loadSelectedRollup();
    if (this.nav.activeTab === "workload") {
      void this.data.loadWorkload();
    }
  }

  private canArchive(portfolio: PortfolioDto) {
    return this.host.context.workspaceRole === "admin" || portfolio.ownerUserId === this.host.context.userId;
  }

  private async archivePortfolio(portfolio: PortfolioDto, archived: boolean) {
    const { t } = this.host.i18n;
    if (this.deletingPortfolio || !this.canArchive(portfolio)) return;
    if (archived && !window.confirm(portfolio.name + "\n" + t("wf.archiveAsk"))) return;
    const origin = this.nav.selectedPortfolioId;
    const seq = ++this.deleteSeq;
    this.deletingPortfolio = true;
    this.host.errorMessage = "";
    this.host.render();
    const update = (name?: string) => this.host.api.updatePortfolio(portfolio.workspaceId,portfolio.id,
      { expectedVersion: portfolio.version, archived, ...(name && {name}) });
    let res = await update();
    if (!this.host.canRender() || seq !== this.deleteSeq) return;
    if (!res.ok && !archived && res.messageKey === "error.portfolioDuplicateName") {
      const name = window.prompt(t("wf.rename"),portfolio.name)?.trim();
      if (name) res = await update(name);
    }
    if (!this.host.canRender() || seq !== this.deleteSeq) return;
    this.deletingPortfolio = false;
    if (!res.ok) {
      this.host.errorMessage = res.messageKey === "error.portfolioDuplicateName" ? t("wf.rename") :
        resolveApiMessage(this.host.i18n,res.messageKey);
      this.host.render();
      return;
    }
    this.nav.selectAfterSave(origin, archived ? null : portfolio.id);
    await this.data.loadPortfoliosList();
  }

  archiveList() {
    const { t } = this.host.i18n;
    if (!this.data.archived.length || isViewerRole(this.host.context.workspaceRole)) return null;
    // A late list or rollup redraw must preserve disclosure state and keyboard focus.
    const open = this.host.element.querySelector<HTMLDetailsElement>("[data-pf-archives]")?.open;
    return el("details",{cls:"wf-archive",attrs:{"data-pf-archives":true,open}},
      el("summary",{attrs:{"data-pf-archives-toggle":true},text:t("wf.archives") + " · " + this.data.archived.length}),
      ...this.data.archived.map(p=>el("div",{cls:"inv-row"},el("strong",{text:p.name}),
        el("button",{cls:"prood-btn-secondary",text:t("wf.historyOpen"),attrs:{"data-pf-history":p.id},
          on:{click:()=>void import("../investment-view.js").then(m=>{
            const current = this.data.archived.find(item => item.id === p.id);
            if (!this.host.canRender() || isViewerRole(this.host.context.workspaceRole) || !current) return;
            this.investmentDialog = m.investments(current,this.host.context.userId,this.host.context.projects,this.host.i18n);
          })}}),
        this.canArchive(p) && el("button",{cls:"prood-btn-secondary",text:t("wf.restore"),
          disabled:this.deletingPortfolio,attrs:{"data-pf-restore":p.id},on:{click:()=>void this.archivePortfolio(p,false)}}))));
  }

  private async handleDeleteSelected(): Promise<void> {
    const selected = this.data.getSelectedPortfolio();
    if (
      !selected || selected.deletionProtected ||
      this.deletingPortfolio ||
      isViewerRole(this.host.context.workspaceRole)
    ) {
      return;
    }

    if (!window.confirm(selected.name + "\n" + this.host.i18n.t("wf.deleteAsk"))) return;
    const seq = ++this.deleteSeq;
    const workspaceId = this.host.context.workspaceId;
    this.deletingPortfolio = true;
    this.host.errorMessage = "";
    this.host.noticeMessage = "";
    this.host.render();

    const res = await this.host.api.deletePortfolio(
      workspaceId,
      selected.id,
      selected.version,
    );

    if (
      !this.host.canRender() ||
      seq !== this.deleteSeq ||
      workspaceId !== this.host.context.workspaceId
    ) {
      return;
    }

    this.deletingPortfolio = false;
    if (!res.ok) {
      this.host.errorMessage = resolveApiMessage(this.host.i18n, res.messageKey);
      this.host.render();
      return;
    }

    this.nav.selectAfterSave(selected.id, null);
    await this.data.loadPortfoliosList();
  }

  renderCreateForm(): HTMLElement {
    const t = (key: MessageKey) => this.host.i18n.t(key);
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

    const activeProjects = this.host.context.projects.filter((proj) => !proj.archivedAt);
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
              this.host.render();
            },
          },
        }),
      ),
    );
  }

  private canManage(selected: PortfolioDto) {
    return this.host.canRender() && !isViewerRole(this.host.context.workspaceRole) &&
      this.data.getSelectedPortfolio()?.id === selected.id && this.host.context.workspaceId === selected.workspaceId;
  }

  management(selected: PortfolioDto) {
    const t = (key: MessageKey) => this.host.i18n.t(key);
    const readOnly = isViewerRole(this.host.context.workspaceRole);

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
                this.host.render();
              },
            },
          }),
          el("button", { cls: "prood-btn-secondary", text: t("pf.edit"), attrs: { "data-pf-edit": true },
            on: { click: () => void import("../portfolio-editors.js").then(m => {
              if (this.canManage(selected)) void m.editPortfolio(selected, this.host.i18n, () => this.host.refresh());
            }) } }),
          this.host.context.workspaceRole === "admin" && selected.deletionProtected &&
            el("button",{cls:"prood-btn-secondary",text:t("wf.recovery"),attrs:{"data-pf-recovery":true},
              on:{click:()=>void import("../portfolio-editors.js").then(m => {
                if (this.canManage(selected) && this.host.context.workspaceRole === "admin") {
                  void m.recover(selected, this.host.i18n, () => this.host.refresh());
                }
              })}}),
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
      const openMenu = this.host.element.querySelector<HTMLDetailsElement>(".pf-admin[open]");
      actions.open = openMenu?.dataset.pfAdminId === selected.id;
    }

    const editableProjects: Array<{
      id: ProjectId;
      name: string;
      archivedAt: string | null;
    }> = [];
    if (!readOnly && this.editingProjects) {
      const seenIds = new Set<ProjectId>();
      for (const proj of this.host.context.projects) {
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
      if (this.data.rollup && this.data.rollup.portfolio.id === selected.id) {
        for (const r of this.data.rollup.projects) {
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
                    this.host.render();
                  },
                },
              }),
            ),
          )
        : null;

    return { actions, editProjectsPanel };
  }
}
