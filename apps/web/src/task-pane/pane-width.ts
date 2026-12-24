import { el } from "../dom.js";
import type { TaskPaneOptions } from "./types.js";

export function paneWidth(panel: HTMLElement, opts: TaskPaneOptions) {
  const key = opts.currentUserId && "prood:pane-width:" + opts.currentUserId;
  const min = 500;
  const max = () => Math.max(min, Math.min(880, window.innerWidth - 32));
  const clamp = (value: number) => Math.max(min, Math.min(max(), Math.round(value)));
  const handle = el("div", {
    cls: "prood-width-grip",
    attrs: { role: "separator", tabindex: 0, "aria-orientation": "vertical",
      "aria-label": opts.i18n.t("taskPane.quick.width"), "aria-valuemin": min, "data-quick-width": true },
  });
  let preferred = 608;
  try {
    const width = key && Number(localStorage.getItem(key));
    if (width && width >= min && width <= 880) preferred = width;
  } catch { /* Preferences are optional. */ }

  const apply = () => {
    const width = clamp(preferred);
    panel.style.setProperty("--prood-task-pane-width", width + "px");
    handle.setAttribute("aria-valuenow", String(width));
    handle.setAttribute("aria-valuemax", String(max()));
  };
  const persist = () => {
    try { if (key) localStorage.setItem(key, String(preferred)); } catch { /* session only */ }
  };
  const direction = () => getComputedStyle(panel).direction === "rtl" ? 1 : -1;
  let start: { x: number; width: number; id: number } | undefined;
  handle.addEventListener("pointerdown", e => {
    if (!e.isPrimary || e.button !== 0) return;
    handle.setPointerCapture(e.pointerId);
    start = { x: e.clientX, width: panel.getBoundingClientRect().width, id: e.pointerId };
    panel.classList.add("is-resizing");
  });
  handle.addEventListener("pointermove", e => {
    if (start?.id !== e.pointerId) return;
    preferred = clamp(start.width + direction() * (e.clientX - start.x));
    apply();
  });
  handle.addEventListener("lostpointercapture", () => {
    start = undefined;
    panel.classList.remove("is-resizing");
    persist();
  });
  handle.addEventListener("dblclick", () => { preferred = 608; apply(); persist(); });
  handle.addEventListener("keydown", e => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    preferred = e.key === "Home" ? min : e.key === "End" ? max() :
      clamp(clamp(preferred) + (e.key === "ArrowLeft" ? -32 : 32) * direction());
    apply();
    persist();
  });
  apply();
  window.addEventListener("resize", apply);
  return { element: el("div", { cls: "prood-width-track" }, handle),
    destroy: () => window.removeEventListener("resize", apply) };
}
