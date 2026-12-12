import { dayNumberToIsoDate } from "@prood/domain/schedule";

export type DayRange = { startDay: number; endDay: number };

// Use civil dates even when a one-day task is drawn wider than one grid cell.
export function axisRange(axis: HTMLElement, scroller: HTMLElement, first: number, px: number, locale: string) {
  const band = document.createElement("div");
  band.className = "prood-timeline-band";
  const label = document.createElement("span");
  label.className = "prood-timeline-band-label";
  band.hidden = label.hidden = true;
  axis.append(band, label);

  const format = new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric", timeZone: "UTC" });
  const full = new Intl.DateTimeFormat(locale, { year: "numeric", month: "numeric", day: "numeric", timeZone: "UTC" });
  let selected: DayRange | undefined;
  let inspected: DayRange | undefined;
  let dragging: DayRange | undefined;
  let current: DayRange | undefined;

  // Tick geometry is static for this render. Suppress partially occluded text
  // without measuring individual ticks on every pointer move.
  const ticks = Array.from(axis.querySelectorAll<HTMLElement>(".prood-timeline-tick"), node => {
    const x = parseFloat(node.style.left);
    return { node, x, end: x + parseFloat(node.style.width) };
  });
  const covered = new Set<HTMLElement>();
  function position() {
    if (!current) return;
    const min = scroller.scrollLeft;
    const max = min + scroller.clientWidth;
    const x = (current.startDay - first) * px;
    const right = (current.endDay + 1 - first) * px;
    // Keep both dates readable if one or both ends are outside the viewport.
    const center = (Math.max(min, x) + Math.min(max, right)) / 2;
    label.classList.toggle("starts-before", x < min);
    label.classList.toggle("ends-after", right > max);
    const half = label.offsetWidth / 2 + 2;
    const anchor = Math.max(min + half, Math.min(center, max - half));
    label.style.left = anchor + "px";
    for (const tick of ticks) {
      const overlaps = tick.x < anchor + half && tick.end > anchor - half;
      if (overlaps === covered.has(tick.node)) continue;
      tick.node.classList.toggle("is-covered", overlaps);
      if (overlaps) covered.add(tick.node);
      else covered.delete(tick.node);
    }
  }

  function paint() {
    const next = dragging ?? selected ?? inspected;
    if (current?.startDay === next?.startDay && current?.endDay === next?.endDay) return;
    current = next;
    band.hidden = label.hidden = !next;
    if (!next) {
      for (const node of covered) node.classList.remove("is-covered");
      covered.clear();
      return;
    }
    const { startDay, endDay } = next;
    band.dataset.startOn = dayNumberToIsoDate(startDay);
    band.dataset.dueOn = dayNumberToIsoDate(endDay);
    band.style.left = (startDay - first) * px + "px";
    band.style.width = (endDay + 1 - startDay) * px + "px";
    const a = new Date(startDay * 86400000);
    const b = new Date(endDay * 86400000);
    const fmt = a.getUTCFullYear() === b.getUTCFullYear() ? format : full;
    label.textContent = startDay === endDay ? fmt.format(a) : fmt.format(a) + " – " + fmt.format(b);
    position();
  }
  return {
    position,
    inspect(range?: DayRange) { inspected = range; paint(); },
    select(range?: DayRange) { selected = range; paint(); },
    drag(range?: DayRange) { dragging = range; paint(); },
  };
}
