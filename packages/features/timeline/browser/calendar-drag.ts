import { isoDateToDayNumber } from "@prood/domain/schedule";

export type CalendarDragMode = "move" | "resize-start" | "resize-end" | "place";

export interface CalendarPointerDragOptions {
  readonly event: PointerEvent;
  readonly sourceEl: HTMLElement;
  readonly grid: HTMLElement;
  readonly mode: CalendarDragMode;
  readonly sourceDay: number;
  readonly taskId?: string;
  readonly onPreviewRange?: (hoverDay: number, delta: number) => {
    startDay: number;
    endDay: number;
  } | null;
  readonly onCommit: (hoverDay: number, hoverIso: string, delta: number) => void;
  readonly onDragCompleted?: () => void;
  readonly onCleanup?: () => void;
}

export function resolveCalendarDayOffset(
  target: HTMLElement,
  clientX: number,
  spanCols: number,
): number {
  if (spanCols <= 1) return 0;
  const rect = target.getBoundingClientRect();
  if (!rect || rect.width <= 0) return 0;
  const ratio = (clientX - rect.left) / rect.width;
  return Math.max(0, Math.min(spanCols - 1, Math.floor(ratio * spanCols)));
}

/**
 * Pure Pointer Events drag/resize/place controller for the Calendar view.
 * Zero inline `style` attributes are written so strict CSP and DOM `[style]`
 * invariants remain satisfied at all times.
 */
export function beginCalendarPointerDrag(
  opts: CalendarPointerDragOptions,
): () => void {
  const { event, sourceEl, grid, mode, sourceDay } = opts;
  if (event.button !== 0 || !event.isPrimary || event.pointerType === "touch") {
    return () => {};
  }

  const pointerId = event.pointerId;
  const startX = event.clientX;
  const startY = event.clientY;
  const events = new AbortController();
  const { signal } = events;

  let moved = false;
  let cleaned = false;
  let highlightedCell: HTMLElement | null = null;
  let rangeCells: HTMLElement[] = [];
  let lastHoverDay: number | null = null;
  let lastHoverIso: string | null = null;

  const sourceNodes = opts.taskId
    ? [...grid.querySelectorAll<HTMLElement>(`[data-calendar-task="${opts.taskId}"]`)]
    : [];
  if (!sourceNodes.includes(sourceEl)) {
    sourceNodes.push(sourceEl);
  }

  const clearPreview = (): void => {
    highlightedCell?.classList.remove("is-drop-target");
    highlightedCell = null;
    for (const cell of rangeCells) {
      cell.classList.remove("is-drag-range");
    }
    rangeCells = [];
  };

  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    const wasMoved = moved;
    events.abort();
    clearPreview();
    grid.classList.remove("is-calendar-dragging");
    for (const node of sourceNodes) {
      node.classList.remove("is-dragging");
    }
    if (
      typeof sourceEl.hasPointerCapture === "function" &&
      typeof sourceEl.releasePointerCapture === "function"
    ) {
      try {
        if (sourceEl.hasPointerCapture(pointerId)) {
          sourceEl.releasePointerCapture(pointerId);
        }
      } catch {
        // Ignore capture release errors on detached elements.
      }
    }
    if (wasMoved) {
      opts.onDragCompleted?.();
    }
    opts.onCleanup?.();
  };

  const resolveDayCell = (ev: PointerEvent): HTMLElement | null => {
    if (typeof document.elementFromPoint === "function") {
      const hit = document.elementFromPoint(ev.clientX, ev.clientY);
      const cell = hit?.closest<HTMLElement>("[data-calendar-day]") ?? null;
      return cell && grid.contains(cell) ? cell : null;
    }
    if (ev.target instanceof Element) {
      const cell = ev.target.closest<HTMLElement>("[data-calendar-day]");
      if (cell && grid.contains(cell)) return cell;
    }
    return null;
  };

  const updatePreview = (cell: HTMLElement | null): void => {
    if (!cell) {
      clearPreview();
      lastHoverDay = null;
      lastHoverIso = null;
      return;
    }
    const iso = cell.getAttribute("data-calendar-day");
    if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
      clearPreview();
      lastHoverDay = null;
      lastHoverIso = null;
      return;
    }
    const hoverDay = isoDateToDayNumber(iso);
    if (hoverDay === lastHoverDay && highlightedCell === cell) return;
    clearPreview();
    highlightedCell = cell;
    highlightedCell.classList.add("is-drop-target");
    lastHoverDay = hoverDay;
    lastHoverIso = iso;

    const delta = mode === "place" ? 0 : hoverDay - sourceDay;
    const range = opts.onPreviewRange?.(hoverDay, delta) ?? null;
    if (range) {
      const minDay = Math.min(range.startDay, range.endDay);
      const maxDay = Math.max(range.startDay, range.endDay);
      for (const candidate of grid.querySelectorAll<HTMLElement>("[data-calendar-day]")) {
        const cIso = candidate.getAttribute("data-calendar-day");
        if (!cIso || !/^\d{4}-\d{2}-\d{2}$/.test(cIso)) continue;
        const cDay = isoDateToDayNumber(cIso);
        if (cDay >= minDay && cDay <= maxDay) {
          candidate.classList.add("is-drag-range");
          rangeCells.push(candidate);
        }
      }
    }
  };

  if (typeof sourceEl.setPointerCapture === "function") {
    try {
      sourceEl.setPointerCapture(pointerId);
    } catch {
      // Synthetic pointer events in unit tests may omit active pointer registration.
    }
  }

  const onMove = (ev: PointerEvent): void => {
    if (ev.pointerId !== pointerId || cleaned) return;
    if (!moved) {
      if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < 5) return;
      moved = true;
      grid.classList.add("is-calendar-dragging");
      for (const node of sourceNodes) {
        node.classList.add("is-dragging");
      }
    }
    ev.preventDefault();
    updatePreview(resolveDayCell(ev));
  };

  const onUp = (ev: PointerEvent): void => {
    if (ev.pointerId !== pointerId || cleaned) return;
    const wasMoved = moved;
    const finalCell = wasMoved ? resolveDayCell(ev) : null;
    if (wasMoved) {
      updatePreview(finalCell);
    }
    const commitDay = lastHoverDay;
    const commitIso = lastHoverIso;
    cleanup();
    if (!wasMoved) return;
    if (commitDay !== null && commitIso !== null) {
      const delta = mode === "place" ? 0 : commitDay - sourceDay;
      opts.onCommit(commitDay, commitIso, delta);
    }
  };

  const onCancel = (ev: Event): void => {
    if (ev instanceof PointerEvent && ev.pointerId !== pointerId) return;
    cleanup();
  };

  const onKeydown = (ev: KeyboardEvent): void => {
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      cleanup();
    }
  };

  const win = sourceEl.ownerDocument?.defaultView ?? window;
  win.addEventListener("pointermove", onMove, { signal });
  win.addEventListener("pointerup", onUp, { signal });
  win.addEventListener("pointercancel", onCancel, { signal });
  win.addEventListener("blur", cleanup, { signal });
  win.addEventListener("keydown", onKeydown, { capture: true, signal });
  sourceEl.addEventListener("lostpointercapture", onCancel, { signal });

  return cleanup;
}
