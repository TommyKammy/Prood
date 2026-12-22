import type { WorkbenchViewOptions } from "./index.js";
import { personalIds } from "./personal.js";
import { el } from "./shared.js";

const defaults = ["metrics", "agenda", "tasks", "waiting", "projects", "approvals"];
const widgets = [...defaults, "search", "saved", "load", "completedWeek"];

export function homeSettings(opts: WorkbenchViewOptions, open: boolean, toggle: (value: boolean) => void,
  changed: () => void) {
  const { t } = opts;
  const store = personalIds(opts, "home");
  const saved = store.read().filter(id => widgets.includes(id));
  const order = saved.length ? saved : defaults;
  const save = (next: string[]) => {
    if (store.write(next)) changed();
  };
  const rows = [...order, ...widgets.filter(id => !order.includes(id))].map((id, index) => {
    const active = order.includes(id);
    const label = t("home.widget." + id);
    const move = (by: number) => {
      const next = [...order];
      next.splice(index + by, 0, next.splice(index, 1)[0]!);
      save(next);
    };
    return el("div", { cls: "prood-plan-line" },
      el("label", {}, el("input", { type: "checkbox", disabled: active && order.length === 1,
        attrs: { checked: active, "data-widget-toggle": id },
        on: { change: () => save(active ? order.filter(other => other !== id) : [...order, id]) } }), label),
      active && el("button", { text: "↑", disabled: index === 0, attrs: { "aria-label": t("planner.up") + " " + label,
        "data-widget-up": id }, on: { click: () => move(-1) } }),
      active && el("button", { text: "↓", disabled: index + 1 === order.length,
        attrs: { "aria-label": t("planner.down") + " " + label }, on: { click: () => move(1) } }));
  });
  const panel = el("details", { cls: "prood-plan-panel prood-home-settings", attrs: { open } },
    el("summary", { text: t("home.customize") }), ...rows,
    el("button", { text: t("home.reset"), attrs: { "data-widget-reset": true }, on: { click: () => save([]) } }));
  panel.ontoggle = () => { if (panel.isConnected) toggle(panel.open); };
  return { panel, order, standard: defaults.join() === order.join() };
}
