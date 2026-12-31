import type { SectionId, TaskPublicId } from "@prood/domain";
import { dayNumberToIsoDate, isoDateToDayNumber } from "@prood/domain/schedule";
import type { timelineRows } from "./rows.js";

export interface CellTask {
  title: string;
  sectionId: SectionId | null;
  startOn: string;
  dueOn: string;
  idempotencyKey: string;
}

interface Draft {
  sectionId: SectionId | null;
  taskId: TaskPublicId | null;
  inputDay: number;
  startOn: string;
  dueOn: string;
  input: HTMLInputElement;
  dayMarker: HTMLElement;
  saving: boolean;
  lastTitle?: string;
  key: string;
  events: AbortController;
}

interface TimelineGrid {
  axis: HTMLElement;
  lanes: HTMLElement;
  scroller: HTMLElement;
  rows: ReturnType<typeof timelineRows>;
  firstDay: number;
  dayCount: number;
  pxPerDay: number;
  rowHeight: number;
  placeholder: string;
  beginSelection: (event: PointerEvent, surface: HTMLElement, finish: (suppressClick: boolean) => void,
                   save: (start: string, end: string) => void) => void;
}

const interactive = "input, button, [data-timeline-bar], [data-timeline-dep-hit], [data-timeline-connector]";

export class TimelineCellComposer {
  private draft: Draft | null = null;

  resetSubmission() {
    if (this.draft) delete this.draft.lastTitle;
  }

  constructor(private save: (task: CellTask) => Promise<boolean>, private issueKey?: () => string) {}

  get editing() { return !!this.draft; }

  close(): void {
    const draft = this.draft;
    this.draft = null;
    draft?.events.abort();
    draft?.input.remove();
    draft?.dayMarker.remove();
  }

  private async submit(draft: Draft): Promise<void> {
    if (this.draft !== draft || draft.saving) return;
    const title = draft.input.value.trim();
    if (!title) {
      this.close();
      return;
    }
    // A retry of the same request must not create another task if its response was lost.
    if (title !== draft.lastTitle) draft.key = this.issueKey?.() ?? crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    draft.lastTitle = title;
    draft.saving = true;
    draft.input.readOnly = true;
    const { sectionId, startOn, dueOn } = draft;
    const ok = await this.save({ title, sectionId, startOn, dueOn, idempotencyKey: draft.key });
    if (this.draft !== draft) return;
    if (ok) this.close();
    else {
      draft.saving = false;
      draft.input.readOnly = false;
      draft.input.focus({ preventScroll: true });
    }
  }

  bind({ axis, lanes, scroller, rows, firstDay, dayCount, pxPerDay, rowHeight, placeholder, beginSelection }: TimelineGrid) {
    lanes.classList.add("is-cell-editable");
    let rowElements = lanes.querySelectorAll<HTMLElement>("[data-timeline-track]");
    const hover = document.createElement("div");
    hover.className = "prood-timeline-empty-cell";
    hover.hidden = true;
    hover.style.width = `${pxPerDay}px`;
    hover.style.height = `${rowHeight}px`;
    lanes.append(hover);
    type Cell = { row: number; day: number };
    function cellAt(ev: MouseEvent): Cell | null {
      if (!(ev.target instanceof Element) || ev.target.closest(interactive)) return null;
      const bounds = lanes.getBoundingClientRect();
      const row = Math.floor((ev.clientY - bounds.top) / rowHeight);
      const col = Math.floor((ev.clientX - bounds.left) / pxPerDay);
      return rows[row] && col >= 0 && col < dayCount ? { row, day: firstDay + col } : null;
    }
    function mount(draft: Draft, row: number) {
      const left = (draft.inputDay - firstDay) * pxPerDay;
      const start = isoDateToDayNumber(draft.startOn);
      const end = isoDateToDayNumber(draft.dueOn);
      const { input, dayMarker } = draft;
      dayMarker.style.left = `${(start - firstDay) * pxPerDay}px`;
      dayMarker.style.width = `${(end - start + 1) * pxPerDay}px`;
      axis.append(dayMarker);
      function place() {
        if (!lanes.contains(input) || !input.isConnected) return;
        const width = Math.min(220, scroller.clientWidth);
        // Open leftward when the clicked day is at the right edge of the viewport.
        const x = Math.min(left, scroller.scrollLeft + scroller.clientWidth - width);
        input.style.left = `${Math.max(0, left + pxPerDay - width, x)}px`;
        input.style.width = `${width}px`;
        if (document.activeElement === document.body) input.focus({ preventScroll: true });
      }
      input.style.top = `${row * rowHeight + 5}px`;
      lanes.append(input);
      if (input.isConnected) {
        place();
        input.focus({ preventScroll: true });
      } else requestAnimationFrame(place);
    }
    const existing = this.draft;
    if (existing) {
      const row = rows.findIndex(r => r.group.sectionId === existing.sectionId && (r.task?.id ?? null) === existing.taskId);
      if (row >= 0 && existing.inputDay >= firstDay && existing.inputDay < firstDay + dayCount) mount(existing, row);
      else this.close();
    }

    let press: { cell: Cell; x: number; y: number } | null = null;
    const open = (cell: Cell, startOn: string, dueOn: string, fromDrag: boolean) => {
      const { task, group } = rows[cell.row]!;
      const input = document.createElement("input");
      input.className = "prood-input prood-timeline-cell-input";
      input.placeholder = placeholder;
      const range = startOn === dueOn ? startOn : `${startOn} – ${dueOn}`;
      input.setAttribute("aria-label", `${placeholder} · ${group.label} · ${range}`);
      const dayMarker = document.createElement("span");
      dayMarker.className = "prood-timeline-cell-day";
      dayMarker.setAttribute("aria-hidden", "true");
      const events = new AbortController();
      const draft = { sectionId: group.sectionId, taskId: task?.id ?? null, inputDay: cell.day, startOn, dueOn, input, dayMarker, events, saving: false, key: "" };
      this.draft = draft;
      input.addEventListener("blur", event => {
        if (event.relatedTarget instanceof Element) void this.submit(draft);
      });
      input.addEventListener("keydown", key => {
        key.stopPropagation();
        if (key.isComposing || key.keyCode === 229) return;
        if (key.key === "Escape") {
          key.preventDefault();
          if (!draft.saving) this.close();
        } else if (key.key === "Enter") {
          key.preventDefault();
          void this.submit(draft);
        }
      });
      // Detaching the chart during a shell refresh also blurs the input. Only a
      // user's outside click or keyboard action should commit the draft.
      // Pointerup opens a range draft before the browser dispatches its trailing click.
      let ignoreReleaseClick = fromDrag;
      if (fromDrag) document.addEventListener("pointerdown", () => { ignoreReleaseClick = false; },
        { capture: true, once: true, signal: events.signal });
      document.addEventListener("click", outside => {
        if ((!ignoreReleaseClick || outside.detail === 0) && outside.target !== input) void this.submit(draft);
      }, { capture: true, signal: events.signal });
      mount(draft, cell.row);
    };

    lanes.addEventListener("pointerdown", ev => {
      const cell = ev.isPrimary && ev.button === 0 && !this.draft ? cellAt(ev) : null;
      press = cell ? { cell, x: ev.clientX, y: ev.clientY } : null;
      hover.hidden = true;
    }, true);
    // Undated rows consume pointerdown themselves to schedule their existing
    // task. Only unclaimed empty cells reach this bubbling listener.
    lanes.addEventListener("pointerdown", ev => {
      if (!press || !ev.isPrimary || ev.button !== 0) return;
      const cell = press.cell;
      const surface = rowElements[cell.row];
      if (!surface) return;
      ev.preventDefault();
      beginSelection(ev, surface, suppress => { if (suppress) press = null; }, (start, end) => {
        const inputDay = start === dayNumberToIsoDate(cell.day) ? end : start;
        open({ row: cell.row, day: isoDateToDayNumber(inputDay) }, start, end, true);
      });
    });
    lanes.addEventListener("pointermove", ev => {
      if (press && Math.max(Math.abs(ev.clientX - press.x), Math.abs(ev.clientY - press.y)) >= 5) press = null;
      const cell = !ev.buttons && !this.draft ? cellAt(ev) : null;
      hover.hidden = !cell;
      if (cell) {
        hover.style.left = `${(cell.day - firstDay) * pxPerDay}px`;
        hover.style.top = `${cell.row * rowHeight}px`;
      }
    });
    const reset = () => { press = null; hover.hidden = true; };
    lanes.addEventListener("pointerleave", reset);
    lanes.addEventListener("pointercancel", reset);
    lanes.addEventListener("click", ev => {
      const cell = cellAt(ev);
      const down = press;
      reset();
      if (!down || !cell || cell.row !== down.cell.row || cell.day !== down.cell.day || this.draft) return;
      const date = dayNumberToIsoDate(cell.day);
      open(cell, date, date, false);
    });

    return (first: number, count: number, scale: number, tracksChanged: boolean) => {
      reset();
      firstDay = first;
      dayCount = count;
      pxPerDay = scale;
      hover.style.width = scale + "px";
      if (tracksChanged) rowElements = lanes.querySelectorAll<HTMLElement>("[data-timeline-track]");
    };
  }
}
