import { dayNumberToIsoDate } from "@prood/domain/schedule";

/** Advance the visible calendar while a date gesture is held against either edge. */
export function scrollTimelineAtEdge(scroller: HTMLElement, clientX: number): boolean {
  const rect = scroller.getBoundingClientRect();
  const margin = Math.min(28, rect.width / 4);
  const left = clientX - rect.left;
  const right = rect.right - clientX;
  const step = left < margin ? -Math.min(16, Math.ceil((margin - left) / 2))
    : right < margin ? Math.min(16, Math.ceil((margin - right) / 2)) : 0;
  const before = scroller.scrollLeft;
  scroller.scrollLeft += step;
  return scroller.scrollLeft !== before;
}

export interface RangeAction {
  milestone: boolean;
  title: string;
  finish: (suppressClick: boolean) => void;
  save: (start: string, end: string) => void;
}

interface RangeOptions extends RangeAction {
  event: PointerEvent;
  surface: HTMLElement;
  canvas: HTMLElement;
  scroller: HTMLElement;
  firstDay: number;
  dayCount: number;
  pxPerDay: number;
  describe: (start: string, end: string) => string;
}

export function beginRangeDrag({
  event, surface, canvas, scroller, firstDay, dayCount, pxPerDay, milestone, title, describe, finish, save,
}: RangeOptions): () => void {
  event.stopPropagation();
  const origin = event.currentTarget as HTMLElement;
  const { pointerId, clientX: originX } = event;
  const dayAt = (x: number) => Math.min(dayCount - 1, Math.max(0,
    Math.floor((x - canvas.getBoundingClientRect().left) / pxPerDay)));
  const anchor = dayAt(originX);
  const draft = document.createElement("div");
  draft.className = "prood-timeline-bar prood-timeline-range-preview";
  draft.textContent = title;
  draft.setAttribute("aria-hidden", "true");
  const tip = document.createElement("div");
  tip.className = "prood-timeline-date-preview";
  tip.setAttribute("role", "status");
  let x = originX;
  let active = false;
  let vertical = false;
  let frame = 0;
  let start = "";
  let end = "";

  function paint() {
    const day = dayAt(x);
    const first = milestone ? day : Math.min(anchor, day);
    const last = milestone ? day : Math.max(anchor, day);
    const nextStart = dayNumberToIsoDate(firstDay + first);
    const nextEnd = dayNumberToIsoDate(firstDay + last);
    if (start !== nextStart || end !== nextEnd) {
      start = nextStart;
      end = nextEnd;
      tip.textContent = describe(start, end);
      draft.style.left = `${first * pxPerDay}px`;
      draft.style.width = `${(last - first + 1) * pxPerDay}px`;
    }
    const canvasRect = canvas.getBoundingClientRect();
    const localX = x - scroller.getBoundingClientRect().left;
    const left = Math.max(2, Math.min(localX - tip.offsetWidth / 2, scroller.clientWidth - tip.offsetWidth - 2));
    tip.style.left = `${scroller.scrollLeft + left}px`;
    tip.style.top = `${surface.getBoundingClientRect().top - canvasRect.top + 2}px`;
  }

  function advance() {
    frame = 0;
    if (scrollTimelineAtEdge(scroller, x)) {
      paint();
      frame = requestAnimationFrame(advance);
    }
  }
  function update(ev: PointerEvent) {
    x = ev.clientX;
    if (!active) {
      const dx = Math.abs(x - originX);
      const dy = Math.abs(ev.clientY - event.clientY);
      if (dy >= 5 && dy > dx) vertical = true;
      if (vertical || dx < 5) return;
      active = true;
      surface.classList.add("is-drawing");
      surface.append(draft);
      canvas.append(tip);
    }
    paint();
    if (!frame) frame = requestAnimationFrame(advance);
  }
  const events = new AbortController();
  const options = { signal: events.signal };
  function cleanup(suppressClick: boolean) {
    events.abort();
    cancelAnimationFrame(frame);
    if (origin.hasPointerCapture(pointerId)) origin.releasePointerCapture(pointerId);
    draft.remove();
    tip.remove();
    surface.classList.remove("is-drawing");
    finish(suppressClick);
  }
  function cancel() { cleanup(true); }
  origin.setPointerCapture(pointerId);
  origin.addEventListener("pointermove", ev => { if (ev.pointerId === pointerId) update(ev); }, options);
  origin.addEventListener("pointerup", ev => {
    if (ev.pointerId !== pointerId) return;
    update(ev);
    cleanup(active || vertical);
    if (active) save(start, end);
  }, options);
  for (const type of ["pointercancel", "lostpointercapture"] as const) {
    origin.addEventListener(type, ev => { if (ev.pointerId === pointerId) cancel(); }, options);
  }
  window.addEventListener("blur", cancel, options);
  scroller.addEventListener("scroll", () => { if (active) paint(); }, options);
  window.addEventListener("keydown", ev => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      cancel();
    }
  }, { ...options, capture: true });
  return cancel;
}
