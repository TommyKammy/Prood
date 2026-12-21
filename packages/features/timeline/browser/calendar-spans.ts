export interface CalendarSpanInput<T> {
  readonly id: string;
  readonly item: T;
  readonly startDay: number;
  readonly endDay: number;
}

export interface CalendarWeekSegment<T> {
  readonly id: string;
  readonly item: T;
  readonly segStartDay: number;
  readonly segEndDay: number;
  /** 1-based grid column start (1..7). */
  readonly colStart: number;
  /** Number of columns spanned within the week (1..7). */
  readonly colSpan: number;
  readonly continuesLeft: boolean;
  readonly continuesRight: boolean;
}

/**
 * Splits multi-day calendar items across the 7-day week starting at `weekStartDay`
 * and greedily packs non-overlapping segments into lanes. Single-day items are ignored.
 */
export function packCalendarWeekSpans<T>(
  items: readonly CalendarSpanInput<T>[],
  weekStartDay: number,
): CalendarWeekSegment<T>[][] {
  const weekEndDay = weekStartDay + 6;
  const overlapping: CalendarWeekSegment<T>[] = [];
  for (const entry of items) {
    if (entry.endDay <= entry.startDay) continue;
    if (entry.endDay < weekStartDay || entry.startDay > weekEndDay) continue;
    const segStartDay = Math.max(entry.startDay, weekStartDay);
    const segEndDay = Math.min(entry.endDay, weekEndDay);
    overlapping.push({
      id: entry.id,
      item: entry.item,
      segStartDay,
      segEndDay,
      colStart: segStartDay - weekStartDay + 1,
      colSpan: segEndDay - segStartDay + 1,
      continuesLeft: entry.startDay < weekStartDay,
      continuesRight: entry.endDay > weekEndDay,
    });
  }

  overlapping.sort((a, b) => {
    if (a.segStartDay !== b.segStartDay) return a.segStartDay - b.segStartDay;
    const aSpan = a.segEndDay - a.segStartDay;
    const bSpan = b.segEndDay - b.segStartDay;
    if (aSpan !== bSpan) return bSpan - aSpan;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const lanes: CalendarWeekSegment<T>[][] = [];
  const laneLastEnd: number[] = [];
  for (const seg of overlapping) {
    let targetLane = -1;
    for (let i = 0; i < laneLastEnd.length; i += 1) {
      if (laneLastEnd[i]! < seg.segStartDay) {
        targetLane = i;
        break;
      }
    }
    if (targetLane === -1) {
      lanes.push([seg]);
      laneLastEnd.push(seg.segEndDay);
    } else {
      lanes[targetLane]!.push(seg);
      laneLastEnd[targetLane] = seg.segEndDay;
    }
  }
  return lanes;
}
