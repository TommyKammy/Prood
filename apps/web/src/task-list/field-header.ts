import type { CustomFieldDefinitionDto as Field } from "@prood/contracts";
import { el } from "../dom.js";
import type { I18nInstance } from "../i18n/messages.js";

type Direction = "asc" | "desc";

export function fieldHeader(field: Field, width: number, t: I18nInstance["t"], actions: {
  sortDir?: Direction;
  sort: (direction?: Direction) => void;
  filter: () => void;
  edit?: () => void;
  remove?: () => void;
  hide: () => void;
  move: (delta: number) => void;
  first: boolean;
  last: boolean;
  resize: (width: number) => void;
}) {
  const title = el("button", { cls: "prood-cf-col-title", attrs: {
    title: field.name + (field.description ? " · " + field.description : ""),
    "data-cf-menu-toggle": field.id, "aria-haspopup": "menu", "aria-expanded": "false",
  } }, el("span", { text: field.name + (field.required ? " *" : "") }),
    el("span", { text: actions.sortDir === "asc" ? "↑" : actions.sortDir === "desc" ? "↓" : "⌄",
      attrs: { "aria-hidden": "true" } }));
  const grip = el("span", { cls: "prood-cf-grip", attrs: { tabindex: 0, role: "separator",
    "aria-orientation": "vertical", "aria-valuenow": width, "aria-valuemin": 96, "aria-valuemax": 480,
    "data-cf-resize": field.id, "aria-label": t("cf.resize", { name: field.name }) } });
  const th = el("th", { cls: "prood-cf-col", attrs: {
    scope: "col", "data-cf-header": field.id,
    "aria-sort": actions.sortDir && (actions.sortDir === "asc" ? "ascending" : "descending"),
  } }, title, grip);
  th.style.setProperty("--cf-width", width + "px");
  const cells = () => Array.from(th.closest("table")!.querySelectorAll<HTMLElement>(
    `[data-cf-cell="${field.id}"]`));
  const clamp = (pixels: number) => Math.min(480, Math.max(96, Math.round(pixels)));
  function fit() {
    const ctx = document.createElement("canvas").getContext("2d");
    if (!ctx) return;
    const measure = (node: HTMLElement) => {
      ctx.font = getComputedStyle(node).font;
      return ctx.measureText(node.textContent ?? "").width;
    };
    let size = measure(title) + 44;
    for (const cell of cells()) {
      const value = cell.querySelector<HTMLElement>(".prood-cf-display");
      if (value) size = Math.max(size, measure(value) + 32 + value.childElementCount * 23);
    }
    actions.resize(clamp(size));
  }
  grip.ondblclick = fit;
  grip.onkeydown = event => {
    if (event.key === "Enter") fit();
    else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      actions.resize(clamp(width + (event.key === "ArrowLeft" ? -8 : 8)));
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };
  grip.onpointerdown = event => {
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    grip.setPointerCapture(event.pointerId);
    const nodes = [th, ...cells()];
    const paint = (value: number) => {
      for (const node of nodes) node.style.setProperty("--cf-width", value + "px");
      grip.setAttribute("aria-valuenow", String(value));
    };
    const size = (e: PointerEvent) => clamp(width + e.clientX - event.clientX);
    grip.onpointermove = e => { if (e.pointerId === event.pointerId) paint(size(e)); };
    grip.onlostpointercapture = () => { paint(width); grip.onpointermove = grip.onpointerup = null; };
    grip.onpointerup = e => {
      if (e.pointerId !== event.pointerId) return;
      grip.onlostpointercapture = grip.onpointermove = grip.onpointerup = null;
      const next = size(e);
      if (next !== width) actions.resize(next);
      else paint(width);
    };
  };

  title.onclick = () => openFieldMenu(title, field, t, {
    visible: true, toggle: actions.hide, edit: actions.edit, remove: actions.remove,
  }, (item, menu) => {
    item("asc", t("cf.asc"), () => actions.sort("asc"));
    item("desc", t("cf.desc"), () => actions.sort("desc"));
    if (actions.sortDir) item("unsort", t("cf.unsort"), () => actions.sort());
    item("filter", t("list.tools.filters"), actions.filter);
    menu.append(el("hr"));
    item("left", t("cf.left"), () => actions.move(-1), actions.first);
    item("right", t("cf.right"), () => actions.move(1), actions.last);
    item("fit", t("cf.fit"), fit);
  });
  return th;
}

type MenuItem = (key: string, label: string, run: () => void, disabled?: boolean) => void;

export function openFieldMenu(title: HTMLButtonElement, field: Field, t: I18nInstance["t"], actions: {
  visible: boolean;
  toggle: () => void;
  edit?: () => void;
  remove?: () => void;
}, extras?: (item: MenuItem, menu: HTMLElement) => void) {
  const menu = el("div", { cls: "prood-cf-menu", attrs: {
    popover: "auto", role: "menu", "aria-label": field.name, "data-cf-menu": field.id,
  } });
  const items: HTMLButtonElement[] = [];
  function item(key: string, label: string, run: () => void, disabled = false) {
    const btn = el("button", { cls: "prood-popover-item", disabled, text: label,
      attrs: { role: "menuitem", "data-cf-action": key },
      on: { click: () => { menu.hidePopover(); title.focus({ preventScroll: true }); run(); } } });
    if (key === "delete") btn.prepend(el("span", { text: "⊖", attrs: { "aria-hidden": true } }));
    if (key === "edit") btn.dataset.cfEdit = field.id;
    if (!disabled) items.push(btn);
    menu.append(btn);
  }
  extras?.(item, menu);
  item(actions.visible ? "hide" : "show", t(actions.visible ? "cf.hide" : "cf.show"), actions.toggle);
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
  menu.addEventListener("beforetoggle", event => {
    if ((event as ToggleEvent).newState === "closed") {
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
