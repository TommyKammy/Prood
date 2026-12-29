import type { PortfolioDto, TaskDto } from "@prood/contracts";
import { listProjectTasks } from "./api.js";
import { businessNow } from "./business-clock.js";
import { el } from "./dom.js";
import type { MessageKey } from "./i18n/messages.js";
import { sourceTags } from "./source-filters.js";

const metrics = ["pending", "active", "overdue", "done"] as const;
type Row = { name: string } & Record<typeof metrics[number], TaskDto[]>;

export function byApp(tasks: TaskDto[], today: string, now: number) {
  const rows = new Map<string, Row>();
  for (const task of tasks) {
    if (task.triageState === "declined" || task.triageState === "merged") continue;
    const pending = task.triageState === "pending" || task.triageState === "snoozed";
    const age = task.completedAt ? now - Date.parse(task.completedAt) : null;
    if (age !== null && !(age >= 0 && age < 30 * 86400000)) continue;
    const apps = new Map(sourceTags(task).map(tag => [tag.appId, tag.appName]));
    for (const [id, name] of apps) {
      const row: Row = rows.get(id) ?? {name, pending: [], active: [], overdue: [], done: []};
      rows.set(id, row);
      if (age !== null) row.done.push(task);
      else {
        row[pending ? "pending" : "active"].push(task);
        if (task.dueOn && task.dueOn < today) row.overdue.push(task);
      }
    }
  }
  return [...rows.values()];
}

export function portfolioSources(ids: PortfolioDto["projectIds"], t: (key: MessageKey) => string,
  open: (id: TaskDto["id"]) => void) {
  const panel = el("div", {attrs: {"aria-live": "polite"}});
  const details = el("details", {cls: "pf-quarter-summary", attrs: {"data-source-summary": true}},
    el("summary", {text: t("origin.summary")}), panel);
  let revision = 0;
  details.ontoggle = async () => {
    const current = ++revision;
    panel.replaceChildren();
    if (!details.open) return;
    panel.textContent = t("origin.loading");
    const tasks = new Map<string, TaskDto>();
    let today = "";
    try {
      for (let i = 0; i < ids.length; i += 4) {
        const pages = await Promise.all(ids.slice(i, i + 4).map(id => listProjectTasks(id, {
          source: "linked", status: "", assignee: "", dueBucket: "", completion: "all", includeSubtasks: true, asOfDate: "",
        })));
        if (current !== revision || !details.isConnected) return;
        for (const page of pages) {
          if (!page.ok) {
            if (page.status === 403 || page.status === 404) continue;
            throw new Error();
          }
          today ||= page.data.filter?.asOfDate ?? "";
          for (const task of page.data.tasks) tasks.set(task.id, task);
        }
      }
      const rows = byApp([...tasks.values()], today, businessNow().getTime());
      if (!rows.length) { panel.textContent = t("origin.empty"); return; }
      const list = el("div", {attrs: {tabindex: -1}});
      const label = (key: typeof metrics[number]) => t(`origin.${key}`);
      const table = el("table", {cls: "prood-table"},
        el("thead", {}, el("tr", {}, el("th", {text: t("origin.app")}),
          ...metrics.map(key => el("th", {text: label(key)})))),
        el("tbody", {}, ...rows.map(row => el("tr", {}, el("th", {text: row.name, attrs: {scope: "row"}}),
          ...metrics.map(key => {
            const items = row[key];
            const title = [row.name, label(key), items.length].join(" · ");
            return el("td", {}, el("button", {cls: "prood-btn-secondary", text: String(items.length),
              disabled: !items.length, attrs: {"aria-label": title, "data-source-count": key},
              on: {click: () => {
                list.replaceChildren(el("h3", {text: title}), el("ul", {}, ...items.map(task =>
                  el("li", {}, el("button", {cls: "prood-btn-secondary", text: task.title, on: {click: () => open(task.id)}})))));
                list.focus();
              }}}));
          })))));
      panel.style.overflowX = "auto";
      panel.replaceChildren(table, list);
    } catch {
      if (current === revision) panel.textContent = t("origin.error");
    }
  };
  return details;
}
