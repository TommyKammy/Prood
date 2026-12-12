import { dayNumberToIsoDate } from "@prood/domain/schedule";
import { scrollTimelineAtEdge } from "./range-drag.js";

interface DateDrop {
  event: PointerEvent;
  canvas: HTMLElement;
  scroller: HTMLElement;
  surface: HTMLElement;
  firstDay: number;
  pxPerDay: number;
  title: string;
  finish: (suppressClick: boolean) => void;
  save: (date: string) => void;
}

/** The pointer chooses a date only. Preview the bar on its original row. */
export function beginDateDrop({
  event, canvas, scroller, surface, firstDay, pxPerDay, title, finish, save,
}: DateDrop): () => void {
  const origin = event.currentTarget as HTMLElement;
  const { pointerId } = event;
  const events = new AbortController();
  const options = { signal: events.signal };
  const marker = document.createElement("div");
  marker.className = "prood-timeline-drop-day";
  marker.style.width = pxPerDay + "px";
  const preview = document.createElement("div");
  preview.className = "prood-timeline-bar prood-timeline-range-preview";
  preview.style.width = Math.max(18, pxPerDay) + "px";
  const tip = document.createElement("div");
  tip.className = "prood-timeline-date-preview prood-timeline-drop-tip";
  tip.setAttribute("role", "status");
  let x = event.clientX;
  let y = event.clientY;
  let active = false;
  let date = "";
  let frame = 0;

  function paint() {
    const box = canvas.getBoundingClientRect();
    const rect = scroller.getBoundingClientRect();
    const local = x - rect.left;
    const inside = local >= 0 && local < scroller.clientWidth &&
      y >= box.top && y < box.bottom && x >= box.left && x < box.right;
    marker.hidden = preview.hidden = tip.hidden = !inside;
    surface.classList.toggle("is-drawing", inside);
    if (!inside) {
      date = "";
      return;
    }
    const day = Math.floor((x - box.left) / pxPerDay);
    const next = dayNumberToIsoDate(firstDay + day);
    if (date !== next) {
      date = next;
      tip.textContent = date + " · " + title;
      marker.style.left = preview.style.left = day * pxPerDay + "px";
    }
    tip.style.maxWidth = scroller.clientWidth - 6 + "px";
    const left = Math.min(local - tip.offsetWidth / 2, scroller.clientWidth - tip.offsetWidth - 3);
    tip.style.left = scroller.scrollLeft + Math.max(3, left) + "px";
    tip.style.top = Math.max(tip.offsetHeight, y - box.top - 12) + "px";
  }
  function advance() {
    frame = 0;
    if (date && scrollTimelineAtEdge(scroller, x)) {
      paint();
      frame = requestAnimationFrame(advance);
    }
  }
  function update(ev: PointerEvent) {
    x = ev.clientX;
    y = ev.clientY;
    if (!active) {
      if (Math.hypot(x - event.clientX, y - event.clientY) < 5) return;
      active = true;
      origin.classList.add("is-placing");
      canvas.append(marker, tip);
      surface.append(preview);
    }
    paint();
    if (date && !frame) frame = requestAnimationFrame(advance);
  }
  function cleanup(suppress: boolean) {
    events.abort();
    cancelAnimationFrame(frame);
    if (origin.hasPointerCapture(pointerId)) origin.releasePointerCapture(pointerId);
    marker.remove();
    tip.remove();
    preview.remove();
    origin.classList.remove("is-placing");
    surface.classList.remove("is-drawing");
    finish(suppress);
  }
  function cancel() { cleanup(true); }
  origin.setPointerCapture(pointerId);
  origin.addEventListener("pointermove", ev => {
    if (ev.pointerId === pointerId) update(ev);
  }, options);
  origin.addEventListener("pointerup", ev => {
    if (ev.pointerId !== pointerId) return;
    update(ev);
    cleanup(active);
    if (date) save(date);
  }, options);
  for (const type of ["pointercancel", "lostpointercapture"] as const) {
    origin.addEventListener(type, ev => { if (ev.pointerId === pointerId) cancel(); }, options);
  }
  window.addEventListener("scroll", () => { if (active) paint(); }, { ...options, capture: true });
  window.addEventListener("blur", cancel, options);
  window.addEventListener("keydown", ev => {
    if (ev.key !== "Escape") return;
    ev.preventDefault();
    ev.stopPropagation();
    cancel();
  }, { ...options, capture: true });
  return cancel;
}
