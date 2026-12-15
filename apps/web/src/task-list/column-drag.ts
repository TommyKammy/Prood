import { el } from "../dom.js";
import { holdRender } from "../render-session.js";
import type { Column } from "./column-layout.js";
import type { ColumnPreferences } from "./column-preferences.js";

type Gesture = { update: (e: PointerEvent) => void; finish: (commit: boolean) => void };

// Track a single pointer and keep the original DOM alive across live updates.
// The same boundary is used for resize, header moves and the options panel.
export function bindColumnGesture(handle: HTMLElement, vertical: boolean, threshold: number,
  begin: (start: PointerEvent) => Gesture) {
  let suppressClick = false;
  handle.addEventListener("click", e => {
    if (suppressClick && e.detail) { e.stopImmediatePropagation(); e.preventDefault(); }
  }, true);
  handle.onpointerdown = start => {
    if (!start.isPrimary || start.button !== 0 || handle.hasPointerCapture(start.pointerId)) return;
    if (start.pointerType === "mouse") start.preventDefault();
    const viewport = handle.closest(".prood-list-panel")?.querySelector<HTMLElement>("[data-list-scroll]");
    const release = viewport && holdRender(viewport, "press");
    handle.setPointerCapture(start.pointerId);
    suppressClick = false;
    const events = new AbortController();
    const options = { signal: events.signal, capture: true };
    let gesture: Gesture | undefined;
    function finish(commit: boolean) {
      if (events.signal.aborted) return;
      events.abort();
      if (handle.hasPointerCapture(start.pointerId)) handle.releasePointerCapture(start.pointerId);
      release?.();
      gesture?.finish(commit && handle.isConnected);
    }
    function update(e: PointerEvent) {
      if (e.pointerId !== start.pointerId) return;
      if (!gesture && Math.abs(vertical ? e.clientY - start.clientY : e.clientX - start.clientX) >= threshold) {
        suppressClick = true;
        gesture = begin(start);
      }
      gesture?.update(e);
    }
    window.addEventListener("pointermove", update, options);
    window.addEventListener("pointerup", e => {
      if (e.pointerId === start.pointerId) { update(e); finish(true); }
    }, options);
    const cancel = () => { suppressClick = true; finish(false); };
    window.addEventListener("pointercancel", e => { if (e.pointerId === start.pointerId) cancel(); }, options);
    handle.addEventListener("lostpointercapture", cancel, options);
    window.addEventListener("blur", cancel, { signal: events.signal });
    window.addEventListener("pagehide", cancel, options);
    window.addEventListener("keydown", e => {
      if (e.key !== "Escape") return;
      e.preventDefault(); e.stopPropagation(); cancel();
    }, options);
  };
}

export function bindColumnMove(handle: HTMLElement, source: Column, prefs: ColumnPreferences, panel = false) {
  if (source.id === "title") return;
  bindColumnGesture(handle, panel, 5, start => {
    const viewport = handle.closest<HTMLElement>(panel ? "[data-list-columns-menu]" : "[data-list-scroll]")!;
    const items = [...viewport.querySelectorAll<HTMLElement>(panel ? "[data-list-column-row]" : "[data-column-id]")];
    const id = (item: HTMLElement) => panel ? item.dataset.listColumnRow : item.dataset.columnId;
    const origin = items.find(item => id(item) === source.id)!;
    origin.classList.add("is-column-moving");
    const preview = el("div", { cls: "prood-column-ghost", text: source.name, attrs: { "aria-hidden": true } });
    const line = el("div", { cls: "prood-column-line", attrs: { hidden: true, "aria-hidden": true } });
    document.body.append(preview, line);
    let event = start, frame = 0;
    let drop: { target: Column; after: boolean } | undefined;
    const paint = () => {
      frame = 0;
      if (!viewport.isConnected) return;
      const rect = viewport.getBoundingClientRect();
      const x = event.clientX, y = event.clientY;
      preview.style.transform = `translate3d(${x + 10}px,${y + 12}px,0)`;
      drop = undefined;
      line.hidden = true;
      if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return;
      const top = document.elementFromPoint(x, y)?.closest<HTMLElement>(panel ? "[data-list-column-row]" : "[data-column-id]");
      if (top && items.includes(top)) {
        const target = prefs.all.find(c => c.id === id(top));
        if (target && target !== source && target.id !== "title") {
          const r = top.getBoundingClientRect();
          const after = panel ? y >= r.top + r.height / 2 : x >= r.left + r.width / 2;
          drop = { target, after };
          line.hidden = false;
          line.style.left = (panel || !after ? r.left : r.right) - 1 + "px";
          line.style.top = (panel && after ? r.bottom : r.top) - 1 + "px";
          line.style.width = (panel ? r.width : 2) + "px";
          line.style.height = (panel ? 2 : Math.min(rect.bottom, window.innerHeight) - r.top) + "px";
        }
      }
      const left = panel ? rect.top : (items[0]?.getBoundingClientRect().right ?? rect.left);
      const right = panel ? rect.bottom : rect.right - (viewport.querySelector<HTMLElement>("thead .prood-cf-end")?.offsetWidth ?? 0);
      const p = panel ? y : x;
      const delta = p > right - 30 ? 12 : p < Math.min(left + 30, right - 30) ? -12 : 0;
      if (delta) {
        const axis = panel ? "scrollTop" : "scrollLeft";
        const old = viewport[axis];
        viewport[axis] += delta;
        if (viewport[axis] !== old) frame = requestAnimationFrame(paint);
      }
    };
    return {
      update(e) { event = e; if (!frame) frame = requestAnimationFrame(paint); },
      finish(commit) {
        cancelAnimationFrame(frame);
        if (commit) paint();
        cancelAnimationFrame(frame);
        origin.classList.remove("is-column-moving");
        preview.remove(); line.remove();
        if (commit && drop) prefs.move(source, drop.target, drop.after, panel);
      },
    };
  });
}
