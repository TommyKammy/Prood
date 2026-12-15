import type { I18nInstance } from "../i18n/messages.js";
import { el } from "../dom.js";
import { holdRender } from "../render-session.js";
import { bindColumnMove } from "./column-drag.js";
import { bindResize } from "./column-resize.js";
import type { Column } from "./column-layout.js";
import type { ColumnPreferences } from "./column-preferences.js";

type Direction = "asc" | "desc";

export function columnHeader(col: Column, prefs: ColumnPreferences, t: I18nInstance["t"], actions: {
  sortDir?: Direction;
  sort?: (direction?: Direction) => void;
  filter?: () => void;
  edit?: () => void;
  remove?: () => void;
  configure: () => void;
}) {
  const { id, name, field } = col;
  const fixed = id === "title";
  const title = el("button", { cls: "prood-cf-col-title", attrs: {
    title: name + (field?.description ? " · " + field.description : ""),
    "data-column-button": id, "data-cf-menu-toggle": field?.id,
    "aria-haspopup": "menu", "aria-expanded": "false",
  } }, el("span", { text: name + (field?.required ? " *" : "") }),
    el("span", { text: actions.sortDir === "asc" ? "↑" : actions.sortDir === "desc" ? "↓" : "⌄",
      attrs: { "aria-hidden": "true" } }));
  const grip = el("span", { cls: "prood-cf-grip", attrs: { tabindex: 0, role: "separator",
    "aria-orientation": "vertical", "aria-valuenow": col.width, "aria-valuemin": col.min, "aria-valuemax": col.max,
    "data-column-resize": id, "data-cf-resize": field?.id, "aria-label": t("cf.resize", { name }) } });
  const th = el("th", { cls: fixed ? "prood-col-title" : field ? "prood-cf-col" : undefined, attrs: {
    scope: "col", "data-column-id": id, "data-cf-header": field?.id,
    "data-list-key-column": id === "issueKey", "data-list-col-header": !fixed && !field && id !== "issueKey" ? id : undefined,
    "aria-sort": actions.sortDir && (actions.sortDir === "asc" ? "ascending" : "descending"),
  } }, title, grip);
  if (field) th.style.setProperty("--cf-width", "var(--list-width-" + id + ")");
  if (prefs.unavailable) {
    title.disabled = true;
    grip.remove();
    return th;
  }
  const fit = bindResize(th, grip, col, prefs);
  bindColumnMove(title, col, prefs);
  const neighbours = () => {
    const columns = prefs.visible.filter(c => c.id !== "title" &&
      th.parentElement?.querySelector<HTMLElement>(`[data-column-id="${c.id}"]`)?.offsetWidth);
    const i = columns.indexOf(col);
    return [columns[i - 1], columns[i + 1]];
  };
  title.onkeydown = e => {
    if (fixed || !e.altKey || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
    e.preventDefault(); e.stopPropagation();
    const right = e.key === "ArrowRight";
    const target = neighbours()[right ? 1 : 0];
    if (target) prefs.move(col, target, right);
  };
  title.onclick = () => openFieldMenu(title, col, t, {
    visible: true, toggle: fixed ? undefined : () => prefs.toggle(col), edit: actions.edit, remove: actions.remove,
  }, (item, menu) => {
    const sort = actions.sort;
    if (sort) {
      item("asc", t("cf.asc"), () => sort("asc"));
      item("desc", t("cf.desc"), () => sort("desc"));
      if (actions.sortDir) item("unsort", t("cf.unsort"), () => sort());
    }
    if (actions.filter) item("filter", t("list.tools.filters"), actions.filter);
    if (sort || actions.filter) menu.append(el("hr"));
    if (!fixed) {
      const [left, right] = neighbours();
      item("left", t("cf.left"), () => left && prefs.move(col, left, false), !left);
      item("right", t("cf.right"), () => right && prefs.move(col, right, true), !right);
    }
    item("fit", t("cf.fit"), fit);
    item("reset", t("list.columnReset"), () => prefs.resize(col));
    item("columns", t("list.columnsButton"), actions.configure);
  });
  return th;
}

type MenuItem = (key: string, label: string, run: () => void, disabled?: boolean) => void;

export function openFieldMenu(title: HTMLButtonElement, field: { id: string; name: string }, t: I18nInstance["t"], actions: {
  visible: boolean;
  toggle?: () => void;
  edit?: () => void;
  remove?: () => void;
}, extras?: (item: MenuItem, menu: HTMLElement) => void) {
  const menu = el("div", { cls: "prood-cf-menu", attrs: {
    popover: "auto", role: "menu", "aria-label": field.name, "data-column-menu": field.id, "data-cf-menu": field.id.startsWith("cfd_") ? field.id : undefined,
  } });
  const items: HTMLButtonElement[] = [];
  function item(key: string, label: string, run: () => void, disabled = false) {
    const btn = el("button", { cls: "prood-popover-item", disabled, text: label,
      attrs: { role: "menuitem", "data-column-action": key, "data-cf-action": field.id.startsWith("cfd_") ? key : undefined },
      on: { click: () => { menu.hidePopover(); title.focus({ preventScroll: true }); run(); } } });
    if (key === "delete") btn.prepend(el("span", { text: "⊖", attrs: { "aria-hidden": true } }));
    if (key === "edit") btn.dataset.cfEdit = field.id;
    if (!disabled) items.push(btn);
    menu.append(btn);
  }
  extras?.(item, menu);
  if (actions.toggle) item(actions.visible ? "hide" : "show", t(actions.visible ? "cf.hide" : "cf.show"), actions.toggle);
  if (actions.edit || actions.remove) {
    menu.append(el("hr"), el("small", { text: t("cf.everyone") }));
    if (actions.edit) item("edit", t("cf.edit"), actions.edit);
    if (actions.remove) item("delete", t("cf.delete"), actions.remove);
  }
  menu.onkeydown = e => {
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") { menu.hidePopover(); title.focus(); }
    else if (e.key === "ArrowDown") items[(i + 1) % items.length]?.focus();
    else if (e.key === "ArrowUp") items[(i + items.length - 1) % items.length]?.focus();
    else if (e.key === "Home") items[0]?.focus();
    else if (e.key === "End") items.at(-1)?.focus();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  menu.addEventListener("focusout", event => {
    if (event.relatedTarget instanceof Node && !menu.contains(event.relatedTarget) &&
        menu.matches(":popover-open")) menu.hidePopover();
  });
  // A save or live update can finish between opening the menu and choosing
  // an item. Keep the trigger and popover mounted through that interaction.
  const viewport = title.closest<HTMLElement>("[data-list-scroll]");
  const release = viewport && holdRender(viewport, "menu");
  menu.addEventListener("beforetoggle", event => {
    if ((event as ToggleEvent).newState === "closed") {
      release?.();
      title.setAttribute("aria-expanded", "false");
      queueMicrotask(() => menu.remove());
    }
  });
  title.parentElement!.append(menu);
  const rect = title.getBoundingClientRect();
  menu.showPopover();
  menu.style.left = Math.max(8, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 8)) + "px";
  menu.style.top = Math.max(8, Math.min(rect.bottom + 5, window.innerHeight - menu.offsetHeight - 8)) + "px";
  title.setAttribute("aria-expanded", "true");
  items[0]?.focus({ preventScroll: true });
}
