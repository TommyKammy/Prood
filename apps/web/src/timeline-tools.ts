import type { MessageKey } from "./i18n/messages.js";
import type { ScheduleViewOptions } from "./timeline-view.js";
import { el } from "./dom.js";
import { createTask } from "./api.js";
import { createProjectSection } from "./task-api.js";
import { isImeComposing } from "./ime.js";
import { makeSvgIcon } from "./task-list/state.js";
import { renderActiveFilterChips, renderFilterBar, renderQuickFilterPills } from "./task-list/filters.js";

type TimelineTools = import("@prood/feature-timeline/browser").TimelineTools;

export function sectionControl(opts: ScheduleViewOptions): HTMLElement {
  const { t } = opts.i18n;
  const input = el("input", {
    cls: "prood-input", placeholder: t("sections.namePlaceholder"),
    attrs: { maxlength: 80, "aria-label": t("sections.namePlaceholder"), "data-add-section-input": true },
  });
  const error = el("span", { cls: "prood-error", attrs: { role: "alert" } });
  const trigger = el("button", {
    cls: "prood-list-tool", text: t("sections.add"), attrs: { "data-timeline-add-section": true },
    on: { click: () => { trigger.hidden = true; form.hidden = false; input.focus(); } },
  });
  function close() {
    trigger.hidden = false;
    form.hidden = true;
    input.value = error.textContent = "";
    trigger.focus();
  }
  const form = el("form", { attrs: { hidden: true } }, input,
    el("button", { cls: "prood-list-tool", type: "submit", text: "✓", attrs: { "aria-label": t("sections.create") } }),
    el("button", { cls: "prood-list-tool", text: "×", attrs: { "aria-label": t("action.cancel") },
      on: { click: () => { if (!input.disabled) close(); } } }),
    error);
  form.addEventListener("keydown", ev => {
    if (ev.key === "Escape" && !isImeComposing(ev) && !input.disabled) {
      ev.stopPropagation();
      close();
    }
  });
  form.addEventListener("submit", async ev => {
    ev.preventDefault();
    const name = input.value.trim();
    if (!name || input.disabled) return;
    input.disabled = true;
    const result = await createProjectSection(opts.project.id, { name });
    input.disabled = false;
    if (!result.ok) {
      error.textContent = t(result.messageKey as MessageKey);
      input.focus();
      return;
    }
    close();
    await opts.onRefresh?.();
  });
  return el("div", { cls: "prood-timeline-section-add" }, trigger, form);
}

export function renderTimelineTools(
  host: HTMLElement, opts: ScheduleViewOptions, tools: TimelineTools,
): void {
  const { t } = opts.i18n;
  const left = el("div", { cls: "prood-schedule-toolbar-group" });
  const right = el("div", { cls: "prood-schedule-toolbar-group" });
  host.append(left, right);

  let opened: { button: HTMLButtonElement; panel: HTMLElement } | undefined;
  function close(restore = false) {
    if (!opened) return;
    opened.button.setAttribute("aria-expanded", "false");
    opened.panel.hidden = true;
    if (restore) opened.button.focus();
    opened = undefined;
  }
  function popover(key: string, label: string, path: string, fill: (panel: HTMLElement) => void) {
    const panel = el("div", {
      cls: "prood-list-popover",
      attrs: { "data-list-panel": key, hidden: true, "aria-label": label, role: "group" },
    });
    const button = el("button", {
      cls: "prood-list-tool",
      attrs: { "data-timeline-tool": key, "aria-expanded": "false", title: label },
      on: { click: () => {
        const same = opened?.panel === panel;
        close();
        if (same) return;
        panel.replaceChildren();
        fill(panel);
        panel.hidden = false;
        button.setAttribute("aria-expanded", "true");
        opened = { button, panel };
        const focus = panel.querySelector<HTMLElement>("[data-timeline-sort][aria-pressed=true]") ??
          panel.querySelector<HTMLElement>("input:not([hidden]), select, button:not([hidden])");
        focus?.focus({ preventScroll: true });
      } },
    }, makeSvgIcon(path), el("span", { text: label }));
    const wrap = el("div", { cls: key === "add" ? "prood-list-add" : "prood-tool-wrap" }, button, panel);
    (key === "add" ? left : right).append(wrap);
    return { button, panel };
  }
  document.addEventListener("pointerdown", ev => {
    if (opened && !opened.button.parentElement?.contains(ev.target as Node)) close();
  }, { signal: tools.signal, capture: true });
  document.addEventListener("keydown", ev => {
    if (opened && ev.key === "Escape" && !isImeComposing(ev)) {
      ev.preventDefault();
      ev.stopPropagation();
      close(true);
    }
  }, { signal: tools.signal, capture: true });

  if (opts.canWrite && !opts.sectionsLoadError) {
    popover("add", t("list.tools.add"), "M8 3v10M3 8h10", panel => {
      const title = el("input", {
        cls: "prood-input", required: true, placeholder: t("task.titlePlaceholder"),
        attrs: { "aria-label": t("taskPane.title"), "data-timeline-new-title": true },
      });
      const section = el("select", { cls: "prood-select", attrs: { "aria-label": t("taskPane.section") } },
        el("option", { val: "", text: opts.unsectioned?.name || t("sections.noSection") }),
        ...(opts.sections ?? []).map(item => el("option", {
          val: item.id, text: item.name, selected: opts.filters?.section === item.id,
        })));
      const date = el("input", { type: "date", cls: "prood-input", val: tools.today, required: true,
        attrs: { "aria-label": t("taskPane.dueOn") } });
      const save = el("button", { type: "submit", cls: "prood-btn-primary prood-btn-compact", text: t("action.createTask") });
      const error = el("span", { cls: "prood-error", attrs: { role: "alert" } });
      const form = el("form", { cls: "prood-timeline-new" }, title, section, date, error, save);
      let key: string | undefined;
      form.addEventListener("input", () => { key = undefined; });
      form.addEventListener("submit", async ev => {
        ev.preventDefault();
        if (!title.value.trim() || save.disabled) return;
        title.readOnly = section.disabled = date.readOnly = save.disabled = true;
        key ??= crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const result = await createTask(opts.project.id, {
          title: title.value.trim(), sectionId: opts.sections?.find(item => item.id === section.value)?.id ?? null,
          startOn: date.value, dueOn: date.value, idempotencyKey: key,
        });
        title.readOnly = section.disabled = date.readOnly = save.disabled = false;
        if (!result.ok) {
          error.textContent = t(result.messageKey as MessageKey);
          return;
        }
        close(true);
        if (tools.signal.aborted) void opts.onRefresh?.();
        else opts.onTaskUpdated(result.data.task);
      });
      panel.append(form);
    });
  }
  for (const step of [-1, 0, 1] as const) {
    const label = t(step === -1 ? "timeline.panPrev" : step ? "timeline.panNext" : "schedule.today");
    left.append(el("button", {
      cls: "prood-list-tool", attrs: { "aria-label": label, title: label,
        ...(step ? { "data-timeline-pan": step < 0 ? "prev" : "next" } : { "data-timeline-today": "true" }) },
      on: { click: () => tools.pan(step) },
    }, step ? makeSvgIcon(step < 0 ? "M10 3L5 8l5 5" : "M6 3l5 5-5 5") : label));
  }
  left.append(tools.selection);
  const layout = el("select", {
    cls: "prood-list-tool", attrs: { "data-timeline-layout": true, "aria-label": t("timeline.layout") },
  }, ...(["list", "compact"] as const).map(key => el("option", {
    val: key, text: t(`timeline.layout.${key}`), selected: tools.compact === (key === "compact"),
  })));
  layout.title = t(tools.compact ? "timeline.compactMove" : "timeline.layout");
  layout.addEventListener("change", () => tools.setCompact(layout.value === "compact"));
  right.append(layout);
  const zoom = el("select", {
    cls: "prood-list-tool", attrs: { "data-timeline-scale": true, "aria-label": t("timeline.scale") },
  }, ...tools.levels.map(level => el("option", {
    val: level, text: t(`timeline.zoom.${level}`), selected: level === tools.zoom,
  })));
  zoom.addEventListener("change", () => tools.setZoom(tools.levels[zoom.selectedIndex]!));
  right.append(zoom);
  for (const step of [1, -1]) {
    const next = tools.levels[tools.levels.indexOf(tools.zoom) + step];
    const label = t(step === 1 ? "timeline.zoomOut" : "timeline.zoomIn");
    right.append(el("button", {
      cls: "prood-list-tool", disabled: !next, attrs: { "aria-label": label, title: label, "data-zoom-step": step },
      on: { click: () => { if (next) tools.setZoom(next); } },
    }, makeSvgIcon(step === 1 ? "M2 8h12" : "M2 8h12M8 2v12")));
  }

  const filters = {
    ...opts,
    onFiltersChange: (next: NonNullable<ScheduleViewOptions["filters"]>) => { close(true); opts.onFiltersChange?.(next); },
    onResetFilters: () => { close(true); opts.onResetFilters?.(); },
  };
  const chips = renderActiveFilterChips({ ...filters, tasks: [...opts.tasks] });
  const filter = popover("filter", t("list.tools.filters"), "M2 4h12M4 8h8M6 12h4", panel => {
    const bar = renderFilterBar(filters, "submit");
    if (!chips) bar.querySelector("[data-task-filter-reset]")?.remove();
    panel.append(renderQuickFilterPills(filters), ...(chips ? [chips] : []), bar);
  });
  if (chips) {
    filter.button.append(el("b", { text: String(chips.childElementCount) }));
    right.append(el("button", { cls: "prood-list-tool", text: "×",
      attrs: { "data-timeline-clear": true, title: t("filter.reset"), "aria-label": t("filter.reset") },
      on: { click: filters.onResetFilters } }));
  }
  const sorted = tools.sort !== "manual";
  const sort = popover("sort", sorted ? t(`list.sortBy.${tools.sort}`) + " ↑" : t("list.tools.sort"),
    "M5 14V2L2 5M11 2v12l3-3", panel => {
      for (const key of ["manual", "start", "due", "assignee"] as const) {
        panel.append(el("button", {
          cls: "prood-list-tool",
          text: tools.compact && key === "manual" ? t("list.groupBy.none") : t(`list.sortBy.${key}`),
          attrs: { "data-timeline-sort": key, "aria-pressed": String(key === tools.sort) },
          on: { click: () => { close(true); tools.setSort(key); } },
        }));
      }
      if (tools.compact || sorted) panel.append(el("span", {
        cls: "prood-count", text: t(tools.compact ? "timeline.compactSort" : "timeline.manualOnly"),
      }));
    });
  if (sorted) {
    sort.button.dataset.sorted = tools.sort;
    if (!tools.compact) sort.button.title = t("timeline.manualOnly");
  }
  const tz = el("span", { cls: "prood-count prood-schedule-tz",
    attrs: { "data-schedule-timezone": tools.timezone, "data-schedule-today": tools.today },
    text: tools.timezone + " · " + tools.today });
  const optionToneMap: Record<string, string> = {
    blue: "blue", green: "emerald", emerald: "emerald", amber: "amber",
    red: "rose", rose: "rose", purple: "violet", violet: "violet",
    pink: "rose", teal: "cyan", cyan: "cyan", indigo: "indigo",
    gray: "slate", slate: "slate",
  };
  const buildCfLegendItems = (cfDef: NonNullable<ScheduleViewOptions["customFields"]>[number]) =>
    cfDef.fieldType === "boolean"
      ? [
          el("span", { text: t("board.cf.boolTrue"), attrs: { "data-timeline-tone": "emerald" } }),
          el("span", { text: t("board.cf.boolFalse"), attrs: { "data-timeline-tone": "slate" } }),
          el("span", { text: t("timeline.color.cfUnset"), attrs: { "data-timeline-tone": "neutral" } }),
        ]
      : [
          ...cfDef.options.filter((o) => !o.archived).map((o) =>
            el("span", {
              text: o.label,
              attrs: { "data-timeline-tone": (o.color && optionToneMap[o.color]) || "blue" },
            }),
          ),
          el("span", { text: t("timeline.color.cfUnset"), attrs: { "data-timeline-tone": "neutral" } }),
        ];
  const cfToolbarLegend = el("div", {
    cls: "prood-timeline-color-legend",
    attrs: { "data-testid": "timeline-color-legend", hidden: true },
  });
  const paintToolbarLegend = (selectedColor: string) => {
    if (!selectedColor.startsWith("cf:")) {
      cfToolbarLegend.hidden = true;
      cfToolbarLegend.replaceChildren();
      return;
    }
    const cfDef = (tools.customFields ?? opts.customFields ?? []).find(
      (f) => f.deletedAt === null && `cf:${f.id}` === selectedColor,
    );
    if (!cfDef) {
      cfToolbarLegend.hidden = true;
      cfToolbarLegend.replaceChildren();
      return;
    }
    cfToolbarLegend.hidden = false;
    cfToolbarLegend.setAttribute("aria-label", `${t("timeline.color.cfLegend")}: ${cfDef.name}`);
    cfToolbarLegend.replaceChildren(
      el("strong", { cls: "prood-muted", text: `${cfDef.name}:` }),
      ...buildCfLegendItems(cfDef),
    );
  };

  const options = popover("options", t("list.tools.options"), "M2 5h3m3 0h6M2 11h6m3 0h3M5 3h3v4H5zM8 9h3v4H8z", panel => {
    const colorableFields = (tools.customFields ?? opts.customFields ?? []).filter(
      (f) => f.deletedAt === null && (f.fieldType === "single_select" || f.fieldType === "boolean"),
    );
    const colors: Array<import("@prood/feature-timeline/browser").TimelineTools["color"]> = [
      "standard",
      "status",
      "none",
      ...colorableFields.map((f) => `cf:${f.id}` as const),
    ];
    const color = el("select", { cls: "prood-list-tool", attrs: {
      "data-timeline-palette": true,
      "data-testid": "timeline-color-select",
      "aria-label": t("timeline.color"),
    } }, ...colors.map(value => {
      if (value.startsWith("cf:")) {
        const f = colorableFields.find((item) => `cf:${item.id}` === value);
        return el("option", {
          val: value,
          text: f ? f.name : value,
          selected: value === tools.color,
        });
      }
      return el("option", {
        val: value,
        text: t(`timeline.color.${value}` as MessageKey),
        selected: value === tools.color,
      });
    }));
    const legend = el("div", {
      cls: "prood-timeline-legend",
      attrs: { hidden: tools.color !== "status" },
    });
    const paintLegend = (selectedColor: string) => {
      if (selectedColor === "status") {
        legend.hidden = false;
        legend.replaceChildren(
          ...opts.project.statuses.map(status => el("span", {
            text: status.name, attrs: { "data-timeline-tone": tools.tones.get(status.id) ?? "neutral" },
          })),
          el("span", { text: t("project.status.none"), attrs: { "data-timeline-tone": "neutral" } }),
        );
      } else {
        legend.hidden = true;
        legend.replaceChildren();
      }
    };
    paintLegend(tools.color);
    color.addEventListener("change", () => {
      const next = colors[color.selectedIndex] ?? "standard";
      tools.setColor(next);
      paintLegend(next);
      paintToolbarLegend(next);
    });
    panel.append(el("label", { cls: "prood-timeline-color" }, t("timeline.color"), color), legend,
      el("label", { cls: "prood-checkbox-row" },
      el("input", { type: "checkbox", checked: tools.critical, attrs: { "data-timeline-critical-toggle": true },
        on: { change: () => { close(true); tools.toggleCritical(); } } }),
      tools.criticalDays ? t("timeline.criticalPathDays", { days: tools.criticalDays }) : t("timeline.criticalPath")),
      tz);
  });
  options.panel.append(tz);
  paintToolbarLegend(tools.color);
  if (opts.onOpenShortcuts) {
    right.append(el("button", {
      type: "button",
      cls: "prood-list-tool prood-shortcuts-btn",
      attrs: {
        "data-shortcuts-trigger": true,
        "aria-label": t("shortcuts.open"),
        title: t("shortcuts.open"),
      },
      text: "?",
      on: { click: () => opts.onOpenShortcuts?.() },
    }));
  }
  host.append(cfToolbarLegend);
}

export function renderCalendarTools(
  host: HTMLElement,
  opts: ScheduleViewOptions,
  signal: AbortSignal,
): void {
  const { t } = opts.i18n;
  let opened: { button: HTMLButtonElement; panel: HTMLElement } | undefined;
  function close(restore = false) {
    if (!opened) return;
    opened.button.setAttribute("aria-expanded", "false");
    opened.panel.hidden = true;
    if (restore) opened.button.focus();
    opened = undefined;
  }

  if (opts.onFiltersChange) {
    const filters = {
      ...opts,
      onFiltersChange: (next: NonNullable<ScheduleViewOptions["filters"]>) => {
        close(true);
        opts.onFiltersChange?.(next);
      },
      onResetFilters: () => {
        close(true);
        opts.onResetFilters?.();
      },
    };
    const chips = renderActiveFilterChips({ ...filters, tasks: [...opts.tasks] });
    const panel = el("div", {
      cls: "prood-list-popover",
      attrs: { "data-list-panel": "filter", hidden: true, "aria-label": t("list.tools.filters"), role: "group" },
    });
    const filterBtn = el("button", {
      type: "button",
      cls: "prood-list-tool",
      attrs: { "data-calendar-tool": "filter", "aria-expanded": "false", title: t("list.tools.filters") },
      on: {
        click: () => {
          const same = opened?.panel === panel;
          close();
          if (same) return;
          panel.replaceChildren();
          const bar = renderFilterBar(filters, "submit");
          if (!chips) bar.querySelector("[data-task-filter-reset]")?.remove();
          panel.append(renderQuickFilterPills(filters), ...(chips ? [chips] : []), bar);
          panel.hidden = false;
          filterBtn.setAttribute("aria-expanded", "true");
          opened = { button: filterBtn, panel };
          const focus = panel.querySelector<HTMLElement>("input:not([hidden]), select, button:not([hidden])");
          focus?.focus({ preventScroll: true });
        },
      },
    }, makeSvgIcon("M2 4h12M4 8h8M6 12h4"), el("span", { text: t("list.tools.filters") }));
    if (chips) {
      filterBtn.append(el("b", { text: String(chips.childElementCount) }));
    }
    const wrap = el("div", { cls: "prood-tool-wrap" }, filterBtn, panel);
    host.append(wrap);
    if (chips) {
      host.append(el("button", {
        type: "button",
        cls: "prood-list-tool",
        text: "×",
        attrs: { "data-calendar-clear": true, title: t("filter.reset"), "aria-label": t("filter.reset") },
        on: { click: filters.onResetFilters },
      }));
    }

    document.addEventListener("pointerdown", (ev) => {
      if (opened && !opened.button.parentElement?.contains(ev.target as Node)) close();
    }, { signal, capture: true });
    document.addEventListener("keydown", (ev) => {
      if (opened && ev.key === "Escape" && !isImeComposing(ev)) {
        ev.preventDefault();
        ev.stopPropagation();
        close(true);
      }
    }, { signal, capture: true });
  }

  if (opts.onOpenShortcuts) {
    host.append(el("button", {
      type: "button",
      cls: "prood-list-tool prood-shortcuts-btn",
      attrs: {
        "data-shortcuts-trigger": true,
        "aria-label": t("shortcuts.open"),
        title: t("shortcuts.open"),
      },
      text: "?",
      on: { click: () => opts.onOpenShortcuts?.() },
    }));
  }
}
