import { el } from "../dom.js";
import { bindColumnGesture } from "./column-drag.js";
import { clampWidth, type Column } from "./column-layout.js";
import type { ColumnPreferences } from "./column-preferences.js";

export function sizeListTable(table: HTMLTableElement, prefs: ColumnPreferences, add: boolean) {
  const group = el("colgroup");
  group.append(el("col", { cls: "prood-column-gutter" }));
  const parts = [add ? "6.5rem" : "4rem"];
  for (const col of prefs.visible) {
    const node = el("col");
    const key = "--list-width-" + col.id;
    if (col.id !== "title" || !prefs.autoTitle) table.style.setProperty(key, col.width + "px");
    node.style.width = "var(" + key + ", auto)";
    parts.push(col.id === "title" ? "var(--list-width-title, var(--list-min-title, 220px))"
      : "var(--track-" + col.id + ", var(" + key + "))");
    group.append(node);
  }
  if (add) group.append(el("col", { cls: "prood-column-add" }));
  table.querySelector("thead")!.before(group);
  table.style.setProperty("--list-width", "calc(" + parts.join(" + ") + ")");
  table.toggleAttribute("data-auto-title", prefs.autoTitle);
  table.toggleAttribute("data-compactable", !prefs.visible.some(c => c.field));
}

export function bindResize(th: HTMLTableCellElement, grip: HTMLElement, col: Column, prefs: ColumnPreferences) {
  const table = () => th.closest("table")!;
  const titleSize = () => prefs.autoTitle && col.id !== "title"
    ? table().querySelector<HTMLElement>("thead .prood-col-title")?.offsetWidth : undefined;
  const width = () => col.id === "title" && prefs.autoTitle ? th.offsetWidth || col.width : col.width;
  if (col.id === "title" && prefs.autoTitle) {
    const sync = () => {
      if (th.isConnected) grip.setAttribute("aria-valuenow", String(clampWidth(col, width())));
    };
    grip.onfocus = sync;
    if (typeof requestAnimationFrame !== "undefined") requestAnimationFrame(sync);
  }
  function fit() {
    const ctx = document.createElement("canvas").getContext("2d");
    if (!ctx) return;
    ctx.font = getComputedStyle(th).font;
    let size = ctx.measureText(col.name).width + 44;
    const index = th.cellIndex;
    for (const row of table().querySelectorAll<HTMLTableRowElement>("tr[data-task-row],tr[data-placement]")) {
      const cell = row.cells[index];
      if (!cell) continue;
      const value = cell.querySelector<HTMLElement>(".prood-cf-display,[data-inline-edit-title],.prood-inline-cell-inner") ?? cell;
      ctx.font = getComputedStyle(value).font;
      const extra = col.id === "title" ? 110 : col.field ? 32 + value.childElementCount * 23 : 42;
      size = Math.max(size, ctx.measureText(value.innerText.trim()).width + extra);
    }
    prefs.resize(col, size);
  }
  grip.ondblclick = fit;
  grip.onkeydown = event => {
    if (event.key === "Enter") fit();
    else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      prefs.resize(col, width() + (event.key === "ArrowLeft" ? -8 : 8));
    } else return;
    event.preventDefault();
    event.stopPropagation();
  };
  bindColumnGesture(grip, false, 2, start => {
    const host = table(), original = width(), title = titleSize();
    const key = "--list-width-" + col.id;
    const previous = host.style.getPropertyValue(key);
    const badge = el("div", { cls: "prood-column-ghost", attrs: { "aria-hidden": true } });
    document.body.append(badge);
    // Freeze only during preview. Automatic title widths can exceed the manual limit.
    if (title) host.style.setProperty("--list-width-title", title + "px");
    host.removeAttribute("data-auto-title");
    th.classList.add("is-column-sizing");
    let frame = 0, size = original, x = start.clientX;
    function paint() {
      frame = 0;
      host.style.setProperty(key, size + "px");
      grip.setAttribute("aria-valuenow", String(size));
      badge.textContent = size + " px";
      badge.style.transform = `translate3d(${Math.max(4, Math.min(window.innerWidth - 90, x + 10))}px,${start.clientY + 16}px,0)`;
    }
    return {
      update(e) {
        x = e.clientX;
        size = clampWidth(col, original + x - start.clientX);
        if (!frame) frame = requestAnimationFrame(paint);
      },
      finish(commit) {
        cancelAnimationFrame(frame);
        badge.remove();
        th.classList.remove("is-column-sizing");
        if (prefs.autoTitle) host.style.removeProperty("--list-width-title");
        host.toggleAttribute("data-auto-title", prefs.autoTitle);
        host.style.setProperty(key, previous);
        grip.setAttribute("aria-valuenow", String(original));
        if (commit && size !== original) prefs.resize(col, size);
      },
    };
  });
  return fit;
}
