import { actualSummary } from "../hours.js";
import type { WorkspaceWorkloadResponse } from "@prood/contracts";
import {
  getTaskDueWeekBounds,
  canWriteProjectTasks,
  type PortfolioId,
  type UserId,
} from "@prood/domain";
import { el } from "../dom.js";
import type { MessageKey } from "../i18n/messages.js";
import { type PortfolioHost, loadingEl } from "./context.js";
import type { PortfolioNavigation } from "./navigation.js";
import type { PortfolioQueries } from "./queries.js";
import type { CapacityEditor } from "./capacity-editor.js";

export class WorkloadView {
  constructor(
    private readonly host: PortfolioHost,
    private readonly nav: PortfolioNavigation,
    private readonly data: PortfolioQueries,
    private readonly capacity: CapacityEditor,
  ) {}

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

  private closeWorkloadDetail(): void {
    const userId = this.data.detailUserId;
    const group = this.data.detailGroup;
    this.data.closeWorkloadDetail();
    this.host.render();
    this.host.element.querySelector<HTMLButtonElement>(group
      ? `[data-workload-group="${group}"]` : `[data-workload-member="${userId}"]`)?.focus();
  }

  private renderWorkloadDetail(workload: WorkspaceWorkloadResponse): HTMLElement | null {
    const t = (key: MessageKey) => this.host.i18n.t(key);
    const detail = workload.detail ?? workload.groupDetail;
    if (!detail || ("userId" in detail ? detail.userId !== this.data.detailUserId : detail.group !== this.data.detailGroup)) return null;
    const member = workload.members.find(m => m.userId === this.data.detailUserId);
    if (!member && !this.data.detailGroup) return null;
    const total = member?.openTasks ?? (this.data.detailGroup === "previous"
      ? workload.previousOpenTasks ?? 0 : workload.unassignedOpenTasks);
    const names = new Map(this.host.context.projects.map(p => [p.id, p.name]));
    for (const project of member?.byProject ?? []) names.set(project.projectId, project.projectName);
    return el("section", {
      cls: "prood-workload-detail",
      attrs: { "aria-labelledby": "workload-detail-title", "data-testid": "workload-detail" },
    },
      el("div", { cls: "prood-workload-heading" },
        el("strong", { id: "workload-detail-title",
          text: !member ? t(this.data.detailGroup === "previous" ? "workload.previous" : "workload.kpi.unassignedOpen")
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
            on: { click: () => this.host.onOpenTask?.(task.id) },
          }),
          el("span", { cls: "prood-muted", text: names.get(task.projectId) }),
          el("span", { text: task.dueOn ?? t("workload.none") }),
          task.allocatedHours != null && el("span", {
            cls: "prood-workload-hours",
          }, task.allocatedHours + t("workload.hoursUnit") + (task.estimateHours == null ? " · " + t("planning.default") : ""),
          el("small", { cls: "prood-muted", attrs: { "data-actual-summary": task.id },
            text: actualSummary(this.host.i18n, task.estimateHours, task.actualHours) })),
          task.version && canWriteProjectTasks(this.host.context.projects.find(p => p.id === task.projectId)?.myRole ?? null) ?
            el("button", { cls: "prood-btn-secondary prood-btn-compact", text: t("planning.move"),
              attrs: { "data-reassign": task.id },
              on: { click: () => void import("../planning.js").then(m =>
                m.reassign(task, workload, this.host.i18n, () => void this.data.loadWorkload())) },
            }) : null,
        )),
      ),
    );
  }

  private async toggleDetail(userId: UserId | null, group?: "unassigned" | "previous") {
    if (this.data.detailUserId === userId && this.data.detailGroup === group) return this.closeWorkloadDetail();
    const current = await this.data.openWorkloadDetail(userId, group);
    if (current && this.nav.activeTab === "workload" && document.activeElement === document.body) {
      this.host.element.querySelector<HTMLButtonElement>("#workload-detail-close")?.focus();
    }
  }

  private groupCard(group: "unassigned" | "previous", count: number) {
    const label = this.host.i18n.t(group === "unassigned" ? "workload.kpi.unassignedOpen" : "workload.previous");
    if (!count) return this.renderKpiCard(label, "0");
    return el("button", { cls: "prood-portfolios-kpi", type: "button",
      attrs: { "data-workload-group": group, "aria-expanded": String(this.data.detailGroup === group) },
      on: { click: () => void this.toggleDetail(null, group) } },
      el("span", { cls: "prood-portfolios-kpi-label", text: label }),
      el("strong", { cls: "prood-portfolios-kpi-value", text: String(count) }));
  }

  renderWorkloadTab(): HTMLElement {
    const t = (key: MessageKey) => this.host.i18n.t(key);

    const periods = el("div", {
      cls: "prood-workload-periods",
      attrs: { role: "group", "aria-label": t("workload.period") },
    }, ...(["this_week", "next_week", "none", "all"] as const).map((period) =>
      el("button", {
        id: `workload-period-${period}`,
        text: t(`workload.${period}`),
        attrs: { "aria-pressed": String(this.nav.workloadPeriod === period) },
        on: { click: () => {
          if (this.nav.workloadPeriod === period && this.data.workload) return;
          this.nav.workloadPeriod = period;
          if (this.data.detailGroup === "previous") this.data.detailGroup = undefined;
          this.host.onRouteChange?.();
          void this.data.loadWorkload();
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
            this.nav.workloadPortfolioFilter = (e.target as HTMLSelectElement)
              .value as PortfolioId | "";
            this.data.detailUserId = null;
            this.data.detailGroup = undefined;
            this.host.onRouteChange?.();
            void this.data.loadWorkload();
          },
        },
      },
      el("option", {
        val: "",
        text: t("workload.scopeAll"),
        selected: this.nav.workloadPortfolioFilter === "",
      }),
      this.data.scopeMissing() && el("option", { val: this.nav.workloadPortfolioFilter, selected: true, disabled: true,
        text: t("pf.unavailable") }),
      ...this.data.portfolios.map((pf) =>
        el("option", {
          val: pf.id,
          text: pf.name,
          selected: this.nav.workloadPortfolioFilter === pf.id,
        }),
      ),
    );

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
            void this.data.loadWorkload();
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
        el("input", { type: "checkbox", checked: this.nav.distribute, attrs: { "data-distribute": true },
          on: { change: e => {
            this.nav.distribute = (e.target as HTMLInputElement).checked;
            this.host.onRouteChange?.();
            try { localStorage.setItem(this.nav.allocationKey(), this.nav.distribute ? "1" : "0"); }
            catch { /* Remain usable without browser storage. */ }
            void this.data.loadWorkload();
          } },
        }), t("planning.distribute")),
    );

    if (this.data.scopeMissing()) {
      return el("div", { cls: "prood-portfolios-tab-content" }, controls);
    }
    if (this.data.workloadLoading && !this.data.workload) {
      return el("div", { cls: "prood-portfolios-tab-content" }, controls, loadingEl(t));
    }

    if (!this.data.workload) {
      return el("div", { cls: "prood-portfolios-tab-content" }, controls);
    }

    const workload = this.data.workload;
    const { members, period } = workload;
    const ratio = (value: number, limit: number) => limit > 0 ? Math.round(1000 * value / limit) / 10 + "%" : "—";
    const week = period === "this_week" || period === "next_week"
      ? getTaskDueWeekBounds(workload.asOfDate, period) : null;
    const hint = el("div", { cls: "prood-workload-summary", attrs: { role: "status" } },
      week && el("strong", { text: `${week.start} – ${week.end}` }),
      el("span", { cls: "prood-muted", text: t(
        week ? (this.nav.distribute ? "planning.noHours" : "workload.weeklyHint")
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
                    "aria-expanded": String(this.data.detailUserId === member.userId),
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
              el("td", {}, this.capacity.capacityControl(member)),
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
}
