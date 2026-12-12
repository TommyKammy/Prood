import { dayNumberToIsoDate } from "@prood/domain/schedule";

export const scale = { day: 36, week: 18, month: 7, quarter: 4, half: 2, year: 1 };
export type TimelineZoomLevel = keyof typeof scale;
export const zoomOrder = Object.keys(scale) as TimelineZoomLevel[];

// Dates here are civil-day numbers. Use UTC only for calendar arithmetic.
const dateAt = (day: number) => new Date(day * 86400000);
const monthStart = (year: number, month: number) => Date.UTC(year, month, 1) / 86400000;

export function panDays(day: number, zoom: TimelineZoomLevel, direction: number, width: number): number {
  if (zoom === "day") return direction * 7;
  // Keep a week of context in view when paging, even beside the detail pane.
  if (zoom === "week") return direction * 7 * Math.max(1, Math.floor(width / (7 * scale.week)) - 1);
  const date = dateAt(day);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth() + direction * ({ month: 1, quarter: 3, half: 6, year: 12 })[zoom];
  return Math.min(monthStart(year, month) + date.getUTCDate() - 1, monthStart(year, month + 1) - 1) - day;
}

export function renderAxis(axis: HTMLElement, lanes: HTMLElement, first: number, count: number,
                           zoom: TimelineZoomLevel, today: number, locale: string): void {
  const px = scale[zoom];
  const end = first + count;
  const close = zoom === "day" || zoom === "week" || zoom === "month";
  const monthFormat = new Intl.DateTimeFormat(locale, {
    month: close ? "long" : "short", ...(close ? { year: "numeric" } : {}), timeZone: "UTC",
  });
  const weekFormat = new Intl.DateTimeFormat(locale, { month: "numeric", day: "numeric", timeZone: "UTC" });
  function part(cls: string, start: number, stop: number, label: string) {
    const node = document.createElement("div");
    node.className = cls;
    node.style.left = (Math.max(first, start) - first) * px + "px";
    node.style.width = (Math.min(end, stop) - Math.max(first, start)) * px + "px";
    if (label) {
      const text = document.createElement("span");
      text.textContent = label;
      node.append(text);
    }
    axis.append(node);
    return node;
  }
  const origin = dateAt(first);
  const year = origin.getUTCFullYear();
  for (let y = year; !close && monthStart(y, 0) < end; y++) {
    part("prood-timeline-axis-month", monthStart(y, 0), monthStart(y + 1, 0), String(y));
  }
  for (let m = origin.getUTCMonth(); monthStart(year, m) < end; m++) {
    const start = monthStart(year, m);
    const stop = monthStart(year, m + 1);
    const label = monthFormat.format(dateAt(start));
    const band = part(close ? "prood-timeline-axis-month" : "prood-timeline-tick", start, stop, label);
    band.dataset.timelineMonth = dayNumberToIsoDate(start).slice(0, 7);
    if (start >= first) {
      const line = document.createElement("div");
      line.className = "prood-timeline-month-line";
      line.style.left = (start - first) * px + "px";
      lanes.append(line);
    }
    if (!close && today >= start && today < stop) band.classList.add("is-today");
  }
  if (!close) return;

  // Sunday starts the week, as in the calendar and the reference timeline.
  const sunday = first - origin.getUTCDay();
  const step = zoom === "day" ? 1 : 7;
  for (let day = step === 1 ? first : sunday; day < end; day += step) {
    const date = dateAt(day);
    let label = String(date.getUTCDate());
    if (zoom === "week") {
      // Sunday-based week 1 contains Jan 1. Keep year boundaries on the month row.
      const saturday = dateAt(day + 6);
      const week = 1 + Math.floor((day + 6 - monthStart(saturday.getUTCFullYear(), 0)) / 7);
      label = "W" + week + "  " + weekFormat.format(date) + "–" + weekFormat.format(saturday);
    }
    const tick = part("prood-timeline-tick", day, day + step, day < first || (zoom === "week" && day + 6 >= end) ? "" : label);
    tick.dataset.timelineDay = dayNumberToIsoDate(day);
    if (today >= day && today < day + step) tick.classList.add("is-today");
  }
  if (zoom === "week" && today >= first && today < end) {
    const marker = document.createElement("span");
    marker.className = "prood-timeline-today-badge";
    marker.style.left = (today - first) * px + "px";
    marker.textContent = String(dateAt(today).getUTCDate());
    marker.title = dayNumberToIsoDate(today);
    axis.append(marker);
  }
  lanes.style.setProperty("--tl-day", px + "px");
  lanes.style.setProperty("--tl-sat", (sunday + 6 - first) * px + "px");
  lanes.classList.add("has-weekends");
}
