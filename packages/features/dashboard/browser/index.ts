import { GridStack, type GridItemHTMLElement } from "gridstack";
import * as echarts from "echarts/core";
import { BarChart, PieChart } from "echarts/charts";
import {
  GridComponent,
  LegendComponent,
  TooltipComponent,
} from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import {
  DASHBOARD_GRID_COLUMNS,
  MAX_DASHBOARD_WIDGET_HEIGHT,
  MAX_DASHBOARD_WIDGET_Y,
  createDefaultDashboardWidgets,
  type DashboardAssigneeBreakdownItemDto,
  type DashboardCompletionBreakdownItemDto,
  type DashboardCustomFieldSummaryDto,
  type DashboardDueBucketBreakdownItemDto,
  type DashboardLayoutResponse,
  type DashboardStatusBreakdownItemDto,
  type DashboardTaskFilterDto,
  type DashboardWidgetLayoutDto,
  type ProjectDashboardSummaryDto,
  type ProjectDashboardSummaryResponse,
} from "@prood/contracts";
import { formatCustomFieldNumber } from "@prood/domain";

echarts.use([
  BarChart,
  PieChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  CanvasRenderer,
]);

export type DashboardTranslate = (
  key: string,
  params?: Record<string, string | number>,
) => string;

export interface DashboardDrilldownFilters {
  status: string;
  assignee: string;
  dueBucket: string;
  completion: "all" | "incomplete" | "completed";
  includeSubtasks: boolean;
  asOfDate: string;
  cf?: string[];
}

export interface DashboardViewOptions {
  projectId: string;
  t: DashboardTranslate;
  onDrilldown: (filters: DashboardDrilldownFilters) => void;
}

export interface DashboardViewController {
  element: HTMLElement;
  destroy(): void;
  handleRealtimeEvent(): void;
}

type AttrValue = string | number | boolean | null | undefined;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, AttrValue>,
  ...children: Array<Node | string | null | false | undefined>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (tag === "button") {
    (node as unknown as HTMLButtonElement).type = "button";
  }
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      node.setAttribute(key, value === true ? "" : String(value));
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child);
  }
  return node;
}

function text(value: string): Text {
  return document.createTextNode(value);
}

interface JsonResult<T> {
  ok: boolean;
  status: number;
  data: T | null;
}

async function requestJson<T>(
  url: string,
  init?: RequestInit,
): Promise<JsonResult<T>> {
  try {
    const res = await fetch(url, { credentials: "same-origin", ...init });
    const data = (await res.json().catch(() => null)) as T | null;
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0, data: null };
  }
}

interface DrillItem {
  label: string;
  value: string;
  count: number;
  filter: DashboardDrilldownFilters;
}

function toDrillFilter(filter: DashboardTaskFilterDto): DashboardDrilldownFilters {
  return {
    status:
      filter.statusIds && filter.statusIds.length > 0
        ? filter.statusIds[0]!
        : filter.includeNoStatus
          ? "none"
          : "",
    assignee:
      filter.assigneeIds && filter.assigneeIds.length > 0
        ? filter.assigneeIds[0]!
        : filter.includeUnassigned
          ? "unassigned"
          : "",
    dueBucket:
      filter.dueBuckets && filter.dueBuckets.length > 0
        ? filter.dueBuckets[0]!
        : "",
    completion: filter.completion ?? "all",
    includeSubtasks: filter.includeSubtasks,
    asOfDate: filter.asOfDate,
  };
}

function statusItems(
  summary: ProjectDashboardSummaryDto,
): DrillItem[] {
  return summary.byStatus.map((entry: DashboardStatusBreakdownItemDto) => ({
    label: entry.name,
    value: entry.statusId ?? "none",
    count: entry.count,
    filter: toDrillFilter(entry.filter),
  }));
}

function dueItems(summary: ProjectDashboardSummaryDto): DrillItem[] {
  return summary.byDueBucket.map((entry: DashboardDueBucketBreakdownItemDto) => ({
    label: "",
    value: entry.bucket,
    count: entry.count,
    filter: toDrillFilter(entry.filter),
  }));
}

function completionItems(summary: ProjectDashboardSummaryDto): DrillItem[] {
  return summary.byCompletion.map(
    (entry: DashboardCompletionBreakdownItemDto) => ({
      label: "",
      value: entry.completion,
      count: entry.count,
      filter: toDrillFilter(entry.filter),
    }),
  );
}

function assigneeItems(
  summary: ProjectDashboardSummaryDto,
): DrillItem[] {
  return summary.byAssignee.map(
    (entry: DashboardAssigneeBreakdownItemDto) => ({
      label: "",
      value: entry.assigneeId ?? "unassigned",
      count: entry.count,
      filter: toDrillFilter(entry.filter),
    }),
  );
}

export function createDashboardView(
  options: DashboardViewOptions,
): DashboardViewController {
  const { t, projectId } = options;
  const root = h("section", {
    class: "prood-dashboard",
    "data-dashboard-root": true,
    "data-dashboard-project": projectId,
    "aria-label": t("dashboard.title"),
  });

  let summary: ProjectDashboardSummaryDto | null = null;
  let layoutWidgets: DashboardWidgetLayoutDto[] =
    createDefaultDashboardWidgets();
  let includeSubtasks = true;
  let layoutVersion: string | null = null;
  let initialized = false;
  let pendingRefresh = false;
  let loading = true;
  let error = "";
  let dirty = false;
  let saving = false;
  let resetting = false;
  let saveError = "";
  let savedOnce = false;
  let destroyed = false;
  let renderGen = 0;
  let loadSeq = 0;
  let summarySeq = 0;
  let editVersion = 0;
  let refreshTimer: number | null = null;
  let grid: GridStack | null = null;
  let gridEl: HTMLDivElement | null = null;
  let saveStatusEl: HTMLElement | null = null;
  let saveButton: HTMLButtonElement | null = null;
  let resetButton: HTMLButtonElement | null = null;
  const charts: echarts.ECharts[] = [];
  const observers: ResizeObserver[] = [];

  function statusText(): string {
    if (saveError) return saveError;
    if (saving) return t("dashboard.saving");
    if (dirty) return t("dashboard.unsaved");
    if (savedOnce) return t("dashboard.saved");
    return "";
  }

  function updateStatus(): void {
    if (!saveStatusEl) return;
    saveStatusEl.textContent = statusText();
    saveStatusEl.setAttribute(
      "data-dashboard-save-status",
      saveError ? "error" : dirty ? "dirty" : savedOnce ? "saved" : "idle",
    );
    if (saveButton) saveButton.disabled = !initialized || saving || resetting || !dirty;
    if (resetButton) resetButton.disabled = !initialized || saving || resetting;
  }

  function destroyMount(): void {
    renderGen += 1;
    for (const chart of charts.splice(0)) chart.dispose();
    for (const observer of observers.splice(0)) observer.disconnect();
    if (grid) {
      grid.destroy(false);
      grid = null;
    }
    gridEl = null;
  }

  function syncFromGrid(): void {
    if (!gridEl) return;
    for (const widget of layoutWidgets) {
      const item = gridEl.querySelector<GridItemHTMLElement>(
        `[data-widget-id="${widget.id}"]`,
      );
      const node = item?.gridstackNode;
      if (!node) continue;
      if (typeof node.x === "number") widget.x = node.x;
      if (typeof node.y === "number") widget.y = node.y;
      if (typeof node.w === "number") widget.w = node.w;
      if (typeof node.h === "number") widget.h = node.h;
    }
  }

  function markDirty(): void {
    editVersion += 1;
    dirty = true;
    savedOnce = false;
    saveError = "";
    updateStatus();
  }

  function moveWidget(id: string, direction: -1 | 1): void {
    syncFromGrid();
    layoutWidgets.sort(
      (a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id),
    );
    const index = layoutWidgets.findIndex((widget) => widget.id === id);
    const neighbour = index + direction;
    if (index < 0 || neighbour < 0 || neighbour >= layoutWidgets.length) return;
    const first = layoutWidgets[index]!;
    const second = layoutWidgets[neighbour]!;
    const geometry = {
      x: first.x,
      y: first.y,
      w: first.w,
      h: first.h,
    };
    first.x = second.x;
    first.y = second.y;
    first.w = second.w;
    first.h = second.h;
    second.x = geometry.x;
    second.y = geometry.y;
    second.w = geometry.w;
    second.h = geometry.h;
    if (!summary) return;
    editVersion += 1;
    dirty = true;
    savedOnce = false;
    saveError = "";
    render();
  }

  function applyDrill(filter: DashboardDrilldownFilters): void {
    options.onDrilldown(filter);
  }

  function renderA11yList(
    title: string,
    kind: string,
    items: DrillItem[],
    resolveLabel: (item: DrillItem) => string,
  ): HTMLUListElement {
    const list = h("ul", {
      class: "prood-dashboard-list",
      "aria-label": title,
    });
    for (const item of items) {
      const button = h(
        "button",
        {
          class: "prood-dashboard-drill",
          "data-drilldown-kind": kind,
          "data-drilldown-value": item.value,
          "data-drilldown-count": item.count,
        },
        h("span", { class: "prood-dashboard-drill-label" }, text(resolveLabel(item))),
        h("span", { class: "prood-dashboard-list-count" }, text(String(item.count))),
      );
      button.addEventListener("click", () => applyDrill(item.filter));
      list.append(h("li", {}, button));
    }
    return list;
  }

  function renderChart(
    container: HTMLDivElement,
    kind: "bar" | "pie",
    items: DrillItem[],
    labels: string[],
  ): void {
    const chart = echarts.init(container, undefined, { renderer: "canvas" });
    charts.push(chart);
    const counts = items.map((item) => item.count);
    if (kind === "pie") {
      chart.setOption({
        animation: false,
        tooltip: { trigger: "item", renderMode: "richText" },
        legend: { type: "scroll", bottom: 0 },
        series: [
          {
            type: "pie",
            radius: ["32%", "66%"],
            avoidLabelOverlap: true,
            label: { formatter: "{b}: {c}" },
            data: labels.map((label, index) => ({
              name: label,
              value: counts[index] ?? 0,
            })),
          },
        ],
      });
    } else {
      chart.setOption({
        animation: false,
        tooltip: { trigger: "item", renderMode: "richText" },
        grid: { left: 8, right: 12, top: 12, bottom: 8, containLabel: true },
        xAxis: {
          type: "category",
          data: labels,
          axisLabel: { interval: 0, hideOverlap: true },
        },
        yAxis: { type: "value", minInterval: 1 },
        series: [
          {
            type: "bar",
            data: counts,
            barMaxWidth: 36,
            itemStyle: { borderRadius: [4, 4, 0, 0] },
          },
        ],
      });
    }
    chart.on("click", (params) => {
      const item = items[params.dataIndex];
      if (item) applyDrill(item.filter);
    });
    const observer = new ResizeObserver(() => chart.resize());
    observer.observe(container);
    observers.push(observer);
  }

  function widgetTitle(widget: DashboardWidgetLayoutDto): string {
    if (widget.title) return widget.title;
    switch (widget.type) {
      case "summary_kpi":
        return t("dashboard.summary.title");
      case "status_chart":
        return t("dashboard.status.title");
      case "due_bucket_chart":
        return t("dashboard.due.title");
      case "completion_chart":
        return t("dashboard.completion.title");
      case "assignee_chart":
        return t("dashboard.assignee.title");
      case "custom_field_chart":
        return t("dashboard.cf.title");
    }
  }

  function widgetLabel(widget: DashboardWidgetLayoutDto): string {
    return widgetTitle(widget);
  }

  function dueLabel(value: string): string {
    switch (value) {
      case "overdue":
        return t("dashboard.due.overdue");
      case "today":
        return t("dashboard.due.today");
      case "next_7_days":
        return t("dashboard.due.next7Days");
      case "later":
        return t("dashboard.due.later");
      default:
        return t("dashboard.due.none");
    }
  }

  function completionLabel(value: string): string {
    return value === "completed"
      ? t("dashboard.completion.completed")
      : t("dashboard.completion.open");
  }

  function assigneeLabel(
    entry: DashboardAssigneeBreakdownItemDto,
  ): string {
    if (entry.assigneeId === null) return t("dashboard.assignee.unassigned");
    return entry.displayName ?? entry.assigneeId;
  }

  function renderCustomFieldAnalytics(
    currentSummary: ProjectDashboardSummaryDto,
  ): HTMLElement | null {
    const summaries = currentSummary.customFieldSummaries;
    if (!summaries || summaries.length === 0) return null;

    const section = h("section", {
      class: "prood-dashboard-cf-analytics",
      "data-testid": "dashboard-cf-analytics",
      "aria-label": t("dashboard.cf.title"),
    });
    section.append(
      h("h3", { class: "prood-section-title" }, text(t("dashboard.cf.title"))),
    );
    const gridWrap = h("div", { class: "prood-dashboard-cf-grid" });

    for (const cf of summaries) {
      gridWrap.append(renderCustomFieldCard(cf, currentSummary));
    }
    section.append(gridWrap);
    return section;
  }

  function renderCustomFieldCard(
    cf: DashboardCustomFieldSummaryDto,
    currentSummary: ProjectDashboardSummaryDto,
  ): HTMLElement {
    const card = h("article", {
      class: "prood-dashboard-cf-card",
      "data-testid": "dashboard-cf-card",
      "data-cf-id": cf.fieldId,
    });
    const head = h(
      "div",
      { class: "prood-dashboard-cf-head" },
      h("strong", { class: "prood-dashboard-cf-name" }, text(cf.name)),
      cf.unit
        ? h("span", { class: "prood-cf-unit-pill" }, text(cf.unit))
        : null,
      h(
        "span",
        {
          class: "prood-cf-scope-badge",
          "data-scope": cf.libraryFieldId ? "library" : "project",
        },
        text(
          cf.libraryFieldId
            ? t("cf.scope.library")
            : t("cf.scope.project"),
        ),
      ),
    );
    card.append(head);

    if (cf.fieldType === "number" && cf.numeric) {
      const noVals = cf.populatedCount === 0;
      const fmt = (val: number | null) =>
        noVals || val === null
          ? t("dashboard.cf.noValues")
          : formatCustomFieldNumber(val, cf.unit);
      const metrics = h(
        "dl",
        { class: "prood-dashboard-cf-metrics" },
        ...(
          [
            ["dashboard.cf.sum", fmt(cf.numeric.sum)],
            ["dashboard.cf.avg", fmt(cf.numeric.avg)],
            ["dashboard.cf.min", fmt(cf.numeric.min)],
            ["dashboard.cf.max", fmt(cf.numeric.max)],
          ] as const
        ).map(([labelKey, value]) =>
          h(
            "div",
            { class: "prood-dashboard-cf-metric" },
            h("dt", {}, text(t(labelKey))),
            h("dd", {}, text(value)),
          ),
        ),
      );
      card.append(metrics);
    } else if (cf.buckets && cf.buckets.length > 0) {
      const maxCount = Math.max(1, ...cf.buckets.map((b) => b.count));
      const list = h("div", { class: "prood-dashboard-cf-bars" });
      for (const bucket of cf.buckets) {
        const pct = Math.round((bucket.count / maxCount) * 100);
        const btn = h(
          "button",
          {
            class: "prood-dashboard-cf-bar-row",
            "data-dashboard-cf-drill": bucket.cfFilter ?? `${cf.fieldId}:${bucket.key}`,
            "aria-label": `${bucket.label}: ${bucket.count}`,
          },
          h("span", { class: "prood-dashboard-cf-bar-label" }, text(bucket.label)),
          h(
            "span",
            { class: "prood-dashboard-cf-bar-track", "aria-hidden": "true" },
            (() => {
              const fill = h("span", { class: "prood-dashboard-cf-bar-fill" });
              fill.style.width = `${pct}%`;
              return fill;
            })(),
          ),
          h("span", { class: "prood-dashboard-cf-bar-count" }, text(String(bucket.count))),
        );
        btn.addEventListener("click", () => {
          applyDrill({
            status: "",
            assignee: "",
            dueBucket: "",
            completion: "all",
            includeSubtasks: currentSummary.includeSubtasks,
            asOfDate: currentSummary.asOfDate,
            cf: [bucket.cfFilter ?? `${cf.fieldId}:${bucket.key}`],
          });
        });
        list.append(btn);
      }
      card.append(list);
    }

    card.append(
      h(
        "p",
        { class: "prood-dashboard-cf-coverage prood-muted" },
        text(
          t("dashboard.cf.denominator", {
            populated: cf.populatedCount,
            total: cf.totalCount,
            empty: cf.emptyCount,
          }),
        ),
      ),
    );
    return card;
  }

  function buildWidget(
    widget: DashboardWidgetLayoutDto,
    currentSummary: ProjectDashboardSummaryDto,
  ): HTMLElement {
    const item = h("div", {
      class: "grid-stack-item",
      "gs-x": widget.x,
      "gs-y": widget.y,
      "gs-w": widget.w,
      "gs-h": widget.h,
      "gs-min-w": 1,
      "gs-max-w": DASHBOARD_GRID_COLUMNS,
      "gs-min-h": 1,
      "gs-max-h": MAX_DASHBOARD_WIDGET_HEIGHT,
      "gs-id": widget.id,
      "data-widget-id": widget.id,
      "data-dashboard-widget": widget.type,
      "data-dashboard-y": widget.y,
    });
    const content = h("div", { class: "grid-stack-item-content" });
    const title = widgetTitle(widget);
    const actions = h("div", {
      class: "prood-dashboard-widget-actions",
      "gs-no-move": true,
    });
    const up = h("button", {
      "data-dashboard-move-up": widget.id,
      "aria-label": t("dashboard.moveUp", { widget: widgetLabel(widget) }),
      title: t("dashboard.moveUp", { widget: widgetLabel(widget) }),
    }, text("↑"));
    up.addEventListener("click", (event) => {
      event.stopPropagation();
      moveWidget(widget.id, -1);
    });
    const down = h("button", {
      "data-dashboard-move-down": widget.id,
      "aria-label": t("dashboard.moveDown", { widget: widgetLabel(widget) }),
      title: t("dashboard.moveDown", { widget: widgetLabel(widget) }),
    }, text("↓"));
    down.addEventListener("click", (event) => {
      event.stopPropagation();
      moveWidget(widget.id, 1);
    });
    actions.append(up, down);
    content.append(
      h(
        "div",
        { class: "prood-dashboard-widget-header" },
        h("h3", { class: "prood-dashboard-widget-title" }, text(title)),
        actions,
      ),
    );

    const mountGen = renderGen;
    const scheduleChart = (
      chartEl: HTMLDivElement,
      kind: "bar" | "pie",
      items: DrillItem[],
    ) => {
      queueMicrotask(() => {
        if (destroyed || mountGen !== renderGen || !chartEl.isConnected) return;
        renderChart(
          chartEl,
          kind,
          items,
          items.map((item) => item.label),
        );
      });
    };

    if (widget.type === "summary_kpi") {
      content.append(
        h(
          "div",
          { class: "prood-dashboard-kpis" },
          ...[
            { key: "total", label: t("dashboard.kpi.total"), value: currentSummary.totalTasks },
            { key: "open", label: t("dashboard.kpi.open"), value: currentSummary.openTasks },
            {
              key: "completed",
              label: t("dashboard.kpi.completed"),
              value: currentSummary.completedTasks,
            },
          ].map(({ key, label, value }) =>
            h(
              "div",
              { class: "prood-dashboard-kpi" },
              h(
                "span",
                {
                  class: "prood-dashboard-kpi-value",
                  "data-dashboard-kpi": key,
                },
                text(String(value)),
              ),
              h("span", { class: "prood-dashboard-kpi-label" }, text(label)),
            ),
          ),
        ),
      );
    } else if (widget.type === "status_chart") {
      const items = statusItems(currentSummary);
      const chartEl = h("div", {
        class: "prood-dashboard-chart",
        "data-dashboard-chart": widget.type,
      });
      content.append(
        chartEl,
        renderA11yList(title, "status", items, (item) => item.label),
      );
      scheduleChart(chartEl, "bar", items);
    } else if (widget.type === "due_bucket_chart") {
      const items = dueItems(currentSummary);
      for (const item of items) item.label = dueLabel(item.value);
      const chartEl = h("div", {
        class: "prood-dashboard-chart",
        "data-dashboard-chart": widget.type,
      });
      content.append(
        chartEl,
        renderA11yList(title, "due", items, (item) => item.label),
      );
      scheduleChart(chartEl, "bar", items);
    } else if (widget.type === "completion_chart") {
      const items = completionItems(currentSummary);
      for (const item of items) item.label = completionLabel(item.value);
      const chartEl = h("div", {
        class: "prood-dashboard-chart",
        "data-dashboard-chart": widget.type,
      });
      content.append(
        chartEl,
        renderA11yList(title, "completion", items, (item) => item.label),
      );
      scheduleChart(chartEl, "pie", items);
    } else if (widget.type === "custom_field_chart") {
      const cfSection = renderCustomFieldAnalytics(currentSummary);
      if (cfSection) content.append(cfSection);
      else content.append(h("p", { class: "prood-muted" }, text(t("dashboard.cf.noValues"))));
    } else {
      const items = assigneeItems(currentSummary);
      for (let index = 0; index < items.length; index += 1) {
        items[index]!.label = assigneeLabel(currentSummary.byAssignee[index]!);
      }
      const chartEl = h("div", {
        class: "prood-dashboard-chart",
        "data-dashboard-chart": widget.type,
      });
      content.append(
        chartEl,
        renderA11yList(title, "assignee", items, (item) => item.label),
      );
      scheduleChart(chartEl, "bar", items);
    }
    item.append(content);
    return item;
  }

  function mountGrid(currentSummary: ProjectDashboardSummaryDto): void {
    if (!gridEl) return;
    const sorted = [...layoutWidgets].sort(
      (a, b) => a.y - b.y || a.x - b.x || a.id.localeCompare(b.id),
    );
    for (const widget of sorted) {
      gridEl.append(buildWidget(widget, currentSummary));
    }
    const gridInstance = GridStack.init(
      {
        column: DASHBOARD_GRID_COLUMNS,
        maxRow: MAX_DASHBOARD_WIDGET_Y,
        cellHeight: 70,
        margin: 8,
        mode: "top",
      },
      gridEl,
    );
    if (!gridInstance) return;
    grid = gridInstance;
    gridInstance.on("change", () => {
      syncFromGrid();
      markDirty();
    });
    syncFromGrid();
  }

  function render(): void {
    destroyMount();
    root.replaceChildren();

    const includeInput = h("input", {
      type: "checkbox",
      "data-dashboard-include-subtasks": true,
    });
    (includeInput as HTMLInputElement).checked = includeSubtasks;
    includeInput.addEventListener("change", () => {
      syncFromGrid();
      includeSubtasks = (includeInput as HTMLInputElement).checked;
      void refreshSummary();
    });

    const save = h("button", {
      class: "prood-btn-secondary",
      "data-dashboard-save": true,
      disabled: !initialized || saving || resetting || !dirty,
    }, text(t("dashboard.save")));
    save.addEventListener("click", () => void saveLayout());

    const reset = h("button", {
      class: "prood-btn-secondary",
      "data-dashboard-reset": true,
      disabled: !initialized || saving || resetting,
    }, text(t("dashboard.reset")));
    reset.addEventListener("click", () => void resetLayout());

    saveButton = save as HTMLButtonElement;
    resetButton = reset as HTMLButtonElement;
    saveStatusEl = h("span", {
      class: "prood-dashboard-status",
      "data-dashboard-save-status": "idle",
      "aria-live": "polite",
    });

    root.append(
      h(
        "div",
        { class: "prood-dashboard-header" },
        h("h2", { class: "prood-view-title" }, text(t("dashboard.title"))),
        h(
          "div",
          { class: "prood-dashboard-controls" },
          h(
            "label",
            { class: "prood-dashboard-toggle" },
            includeInput,
            h("span", {}, text(t("dashboard.includeSubtasks"))),
          ),
          save,
          reset,
          saveStatusEl,
        ),
      ),
    );

    if (loading) {
      root.append(
        h("p", {
          class: "prood-dashboard-state",
          "data-dashboard-loading": true,
        }, text(t("dashboard.loading"))),
      );
    } else if (error) {
      root.append(
        h(
          "div",
          { class: "prood-dashboard-state", "data-dashboard-error": true },
          h("p", { role: "alert" }, text(error)),
          (() => {
            const retry = h("button", {
              class: "prood-btn-secondary",
              "data-dashboard-retry": true,
            }, text(t("dashboard.retry")));
            retry.addEventListener("click", () => {
              void (initialized ? refreshSummary() : load());
            });
            return retry;
          })(),
        ),
      );
    } else if (summary) {
      if (summary.totalTasks === 0) {
        root.append(
          h("p", {
            class: "prood-dashboard-state",
            "data-dashboard-empty": true,
          }, text(t("dashboard.empty"))),
        );
      }
      gridEl = h("div", {
        class: "grid-stack prood-dashboard-grid",
        "data-dashboard-grid": true,
      });
      root.append(gridEl);
      mountGrid(summary);
      const cfAnalytics = renderCustomFieldAnalytics(summary);
      if (cfAnalytics) {
        root.append(cfAnalytics);
      }
    }
    updateStatus();
  }

  async function load(): Promise<void> {
    if (destroyed) return;
    const initSeq = ++loadSeq;
    summarySeq += 1;
    initialized = false;
    pendingRefresh = false;
    loading = true;
    error = "";
    render();
    const requestedSubtasks = includeSubtasks;
    const query = `?includeSubtasks=${requestedSubtasks ? "true" : "false"}`;
    const [summaryResult, layoutResult] = await Promise.all([
      requestJson<ProjectDashboardSummaryResponse>(
        `/api/v1/projects/${projectId}/dashboard${query}`,
      ),
      requestJson<DashboardLayoutResponse>(
        `/api/v1/projects/${projectId}/dashboard/layout`,
      ),
    ]);
    if (destroyed || initSeq !== loadSeq) return;
    loading = false;
    if (
      !summaryResult.ok ||
      !summaryResult.data ||
      !layoutResult.ok ||
      !layoutResult.data
    ) {
      summary = null;
      error = t("dashboard.error");
      render();
      return;
    }
    summary = summaryResult.data.summary;
    layoutVersion = layoutResult.data.layout.updatedAt;
    layoutWidgets = layoutResult.data.layout.widgets.map((widget) => ({
      ...widget,
    }));
    initialized = true;
    dirty = false;
    saveError = "";
    render();
    if (pendingRefresh || includeSubtasks !== requestedSubtasks) {
      pendingRefresh = false;
      void refreshSummary();
    }
  }

  async function refreshSummary(): Promise<void> {
    if (destroyed) return;
    if (!initialized) {
      if (loading) {
        pendingRefresh = true;
      }
      return;
    }
    const seq = ++summarySeq;
    const query = `?includeSubtasks=${includeSubtasks ? "true" : "false"}`;
    const result = await requestJson<ProjectDashboardSummaryResponse>(
      `/api/v1/projects/${projectId}/dashboard${query}`,
    );
    if (destroyed || !initialized || seq !== summarySeq) return;
    syncFromGrid();
    if (!result.ok || !result.data) {
      error = t("dashboard.error");
      render();
      return;
    }
    error = "";
    summary = result.data.summary;
    render();
  }

  async function saveLayout(): Promise<void> {
    if (destroyed || !initialized || saving || resetting) return;
    syncFromGrid();
    const submittedVersion = editVersion;
    const payloadWidgets = layoutWidgets.map((widget) => ({ ...widget }));
    saving = true;
    saveError = "";
    updateStatus();
    const result = await requestJson<DashboardLayoutResponse>(
      `/api/v1/projects/${projectId}/dashboard/layout`,
      {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ widgets: payloadWidgets, expectedUpdatedAt: layoutVersion }),
      },
    );
    saving = false;
    if (destroyed) return;
    if (!result.ok || !result.data) {
      saveError = t("dashboard.error");
      updateStatus();
      return;
    }
    layoutVersion = result.data.layout.updatedAt;
    if (editVersion !== submittedVersion) {
      dirty = true;
      savedOnce = false;
      updateStatus();
      return;
    }
    layoutWidgets = result.data.layout.widgets.map((widget) => ({ ...widget }));
    dirty = false;
    savedOnce = true;
    render();
  }

  async function resetLayout(): Promise<void> {
    if (destroyed || !initialized || saving || resetting) return;
    const submittedVersion = editVersion;
    resetting = true;
    saveError = "";
    updateStatus();
    const result = await requestJson<DashboardLayoutResponse>(
      `/api/v1/projects/${projectId}/dashboard/layout`,
      { method: "DELETE", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedUpdatedAt: layoutVersion }) },
    );
    resetting = false;
    if (destroyed) return;
    if (!result.ok || !result.data) {
      saveError = t("dashboard.error");
      updateStatus();
      return;
    }
    layoutVersion = result.data.layout.updatedAt;
    if (editVersion !== submittedVersion) {
      dirty = true;
      savedOnce = false;
      updateStatus();
      return;
    }
    layoutWidgets = result.data.layout.widgets.map((widget) => ({ ...widget }));
    dirty = false;
    saveError = "";
    savedOnce = true;
    render();
  }

  function handleRealtimeEvent(): void {
    if (destroyed || refreshTimer !== null) return;
    refreshTimer = window.setTimeout(() => {
      refreshTimer = null;
      void refreshSummary();
    }, 150);
  }

  const lifecycle = new AbortController();
  window.addEventListener("prood:dashboard-refresh", handleRealtimeEvent, {
    signal: lifecycle.signal,
  });

  function destroy(): void {
    destroyed = true;
    loadSeq += 1;
    summarySeq += 1;
    lifecycle.abort();
    if (refreshTimer !== null) {
      window.clearTimeout(refreshTimer);
      refreshTimer = null;
    }
    destroyMount();
    root.remove();
  }

  render();
  void load();

  return { element: root, destroy, handleRealtimeEvent };
}
