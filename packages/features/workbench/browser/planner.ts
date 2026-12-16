import type { TaskDto } from "@prood/contracts";
import { addDaysToIsoDate, isTaskCompleted } from "@prood/domain";
import type { WorkbenchViewOptions } from "./index.js";
import { el } from "./shared.js";
import { personalList } from "./personal.js";

type Section = { id: string; name: string; tasks: string[] };
type Plan = { groups: Section[]; rule: null | { days: number; target: string }; applied: string[] };

function assign(plan: Plan, id: string, target: string) {
  for (const group of plan.groups) {
    group.tasks = group.tasks.filter(task => task !== id);
    if (group.id === target) group.tasks.push(id);
  }
}

// Evaluate before display filters. A manual move wins until the deadline or rule changes.
export function applyRule(plan: Plan, tasks: Pick<TaskDto, "id" | "dueOn">[], today: string) {
  const rule = plan.rule;
  if (!rule) return false;
  const end = addDaysToIsoDate(today, rule.days);
  const applied = new Set(plan.applied);
  const next = new Set<string>();
  const move = new Set<string>();
  for (const task of tasks) {
    if (!task.dueOn) continue;
    const key = task.id + "_" + task.dueOn;
    if (applied.has(key)) next.add(key);
    else if (task.dueOn >= today && task.dueOn <= end) {
      move.add(task.id);
      next.add(key);
    }
  }
  if (!move.size && next.size === applied.size) return false;
  for (const group of plan.groups) {
    group.tasks = group.tasks.filter(id => !move.has(id));
    if (group.id === rule.target) group.tasks.push(...move);
  }
  plan.applied = [...next];
  return true;
}

export function planner(opts: WorkbenchViewOptions, tasks: TaskDto[], today: string, busy: boolean,
  redraw: (saved: boolean) => void) {
  const { t } = opts;
  const store = personalList<Plan>(opts, "sections", p => Array.isArray(p?.groups) && Array.isArray(p.applied));
  const plan: Plan = structuredClone(store.read()[0] ?? { groups: [], rule: null, applied: [] });
  if (!busy && applyRule(plan, tasks, today)) store.write([plan]);
  const save = () => redraw(store.write([plan]));
  const placement = new Map(plan.groups.flatMap(group => group.tasks.map(id => [id, group.id] as const)));
  function picker(label: string, selected: string, placeholder: string, change: (id: string) => void) {
    const select = el("select", { cls: "prood-input", disabled: busy, attrs: { "aria-label": label } },
      el("option", { text: placeholder, attrs: { value: "" } }),
      ...plan.groups.map(g => el("option", { text: g.name, attrs: { value: g.id } })));
    select.value = selected;
    select.onchange = () => change(select.value);
    return select;
  }
  function editor(open: boolean, toggle: (value: boolean) => void, drafts: Map<string, string>) {
    // A quick edit may redraw the panel before the native toggle event runs.
    const saveEditor = () => { toggle(panel.open); save(); };
    const rows = [...plan.groups, null].map((group, i) => {
      // A late project response can rebuild the panel between input and Enter.
      // Keep edits local to this My Tasks view and follow the section across moves.
      const key = group?.id ?? "new";
      const name = el("input", { cls: "prood-input", disabled: busy, attrs: { maxlength: 60,
        "data-plan-name": key, "aria-label": group?.name ?? t("planner.new"), placeholder: t("planner.new"),
        value: drafts.get(key) ?? group?.name ?? "" } });
      name.oninput = () => {
        toggle(panel.open);
        if (name.value === (group?.name ?? "")) drafts.delete(key);
        else drafts.set(key, name.value);
      };
      const update = () => {
        const value = name.value.trim();
        if (!value) return name.focus();
        drafts.delete(key);
        if (group) group.name = value;
        else plan.groups.push({ id: Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-"), name: value, tasks: [] });
        saveEditor();
      };
      name.onkeydown = e => {
        if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); update(); }
      };
      const move = (by: number) => {
        plan.groups.splice(i + by, 0, plan.groups.splice(i, 1)[0]!);
        saveEditor();
      };
      return el("div", { cls: "prood-plan-line" }, name,
        el("button", { text: t(group ? "action.save" : "planner.add"), disabled: busy || (!group && i >= 100),
          on: { click: update } }),
        group && el("button", { text: "↑", disabled: busy || !i, attrs: { "aria-label": t("planner.up") + " " + group.name },
          on: { click: () => move(-1) } }),
        group && el("button", { text: "↓", disabled: busy || i === plan.groups.length - 1,
          attrs: { "aria-label": t("planner.down") + " " + group.name }, on: { click: () => move(1) } }),
        group && el("button", { text: "×", disabled: busy, attrs: { "aria-label": t("personal.remove") + " " + group.name },
          on: { click: () => {
            drafts.delete(key);
            plan.groups.splice(i, 1);
            if (plan.rule?.target === group.id) { plan.rule = null; plan.applied = []; }
            saveEditor();
          } } }));
    });
    const days = el("select", { cls: "prood-input", disabled: busy, attrs: { "aria-label": t("planner.when") } },
      ...[0, 1, 7].map(n => el("option", { attrs: { value: n }, text: t("planner.days." + n) })));
    days.value = String(plan.rule?.days ?? 0);
    function updateRule() {
      plan.rule = destination.value ? { days: Number(days.value), target: destination.value } : null;
      plan.applied = [];
      saveEditor();
    }
    const destination = picker(t("planner.target"), plan.rule?.target ?? "", t("planner.off"), updateRule);
    days.onchange = () => { if (destination.value) updateRule(); };
    const panel = el("details", { cls: "prood-plan-panel", attrs: { open } },
      el("summary", { text: t("planner.manage") }), ...rows,
      !!plan.groups.length && el("div", { cls: "prood-plan-line" }, t("planner.when"), days, "→", destination),
      el("small", { text: t("planner.hint") }));
    panel.ontoggle = () => { if (panel.isConnected) toggle(panel.open); };
    return panel;
  }
  return {
    editor, placement,
    labels: new Map([...plan.groups.map(g => [g.id, g.name] as const), ["unassigned", t("planner.none")] as const]),
    picker(task: TaskDto) {
      const input = picker(t("planner.section") + " " + task.title, placement.get(task.id) ?? "", t("planner.none"),
        target => { assign(plan, task.id, target); save(); });
      input.dataset.personalTask = task.id;
      return input;
    },
  };
}

export function calendar(opts: WorkbenchViewOptions, tasks: TaskDto[], today: string, month: string,
  change: (first: string) => void) {
  const { t, locale } = opts;
  const first = new Date(month + "T00:00:00Z");
  const shift = (by: number) => new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + by, 1))
    .toISOString().slice(0, 10);
  const label = new Intl.DateTimeFormat(locale, { month: "long", year: "numeric", timeZone: "UTC" });
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
  const projects = new Map(opts.projects?.map(p => [p.id, p]));
  const dates = new Map<string, HTMLElement[]>();
  for (const task of tasks) {
    const date = task.dueOn ?? "";
    if (date && !date.startsWith(month.slice(0, 7))) continue;
    const items = dates.get(date) ?? [];
    const project = projects.get(task.effectiveProjectId);
    const done = isTaskCompleted(task, project?.statuses.find(s => s.id === task.statusId)?.category ?? null);
    const label = [task.title, project?.name, done && t("filter.completionCompleted")].filter(Boolean).join(" · ");
    items.push(el("button", { text: task.title, cls: done ? "is-completed" : "",
      attrs: { "data-calendar-task": task.id, "aria-label": label, title: label },
      on: { click: () => opts.onOpenTask(task.id) } }));
    dates.set(date, items);
  }
  const grid = el("div", { cls: "prood-plan-grid" });
  const start = addDaysToIsoDate(month, -first.getUTCDay());
  for (let n = 0; n < 7; n++) grid.append(el("b", { text: weekday.format(new Date(addDaysToIsoDate(start, n))) }));
  const end = shift(1);
  for (let date = start; date < end; date = addDaysToIsoDate(date, 1)) {
    grid.append(date < month ? el("div") : el("section", { attrs: { "data-plan-date": date,
      "aria-current": date === today ? "date" : undefined } },
      el("time", { attrs: { datetime: date }, text: String(Number(date.slice(-2))) }), ...dates.get(date) ?? []));
  }
  return el("div", { cls: "prood-plan-month" },
    el("div", { cls: "prood-plan-line" },
      el("button", { text: "‹", attrs: { "aria-label": t("planner.previous") }, on: { click: () => change(shift(-1)) } }),
      el("strong", { text: label.format(first), attrs: { "aria-live": "polite" } }),
      el("button", { text: "›", attrs: { "aria-label": t("planner.next") }, on: { click: () => change(shift(1)) } }),
      el("button", { text: t("workbench.home.today"), on: { click: () => change(today.slice(0, 7) + "-01") } })),
    grid, el("section", { attrs: { "data-plan-date": "none" } },
      el("strong", { text: t("workbench.myTasks.noDue") + " · " + (dates.get("")?.length ?? 0) }), ...dates.get("") ?? []));
}
