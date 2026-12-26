import { isValidEntityId, type NoteId } from "@prood/domain";

const panes = ["[data-list-scroll]", ".prood-board-columns", "[data-timeline-scroller]", ".pf-time-scroll", ".prood-content-pane"];
const focusKeys = [
  "data-workbench-task", "data-my-action", "data-workbench-kpi", "data-inbox-filter",
  "data-outlook-entry", "data-outlook-slip", "data-pf-project-item",
  "data-board-open", "data-board-tool", "data-board-card", "data-task-row", "data-timeline-bar", "data-calendar-task",
  "data-list-tool", "data-nav-view", "data-project-id", "data-custom-view-tab",
];

function position(root: HTMLElement) {
  const active = document.activeElement;
  const key = active && root.contains(active) && focusKeys.find(name => active.hasAttribute(name));
  const scroll = panes.map(selector => {
    const el = root.querySelector(selector);
    return { top: el?.scrollTop ?? 0, left: el?.scrollLeft ?? 0 };
  });
  const id = root.querySelector<HTMLElement>('[data-knowledge-note-id][aria-current=page]')?.dataset.knowledgeNoteId;
  const note = id && isValidEntityId("not", id) ? id as NoteId : undefined;
  return { scroll, note, y: window.scrollY, x: window.scrollX,
    focus: key ? "[" + key + '="' + active.getAttribute(key)!.replace(/["\\]/g, "\\$&") + '"]' : "" };
}

// Keep positions in this document only. History entries contain no drafts or task text.
export class WorkspaceNavigation {
  private index = 0;
  private generation = 0;
  private positions = new Map<number, ReturnType<typeof position>>();
  private stopRestore?: () => void;
  private reverting: { delta: number; decision: Promise<boolean> } | null = null;

  reset() {
    this.generation++;
    this.stopRestore?.();
    this.positions.clear();
    this.reverting = null;
  }

  sync(root: HTMLElement, href: string, push: boolean) {
    const history = window.history;
    if (this.reverting !== null) return;
    const current = window.location.pathname + window.location.search;
    const indexed = Number.isSafeInteger(history.state?.proodIndex);
    if (indexed) this.index = history.state.proodIndex;
    if (push && typeof history.pushState === "function") {
      // The sidebar can navigate before the initial workspace sync. Back needs
      // an index on the source entry to return to an unsaved draft.
      if (!indexed) history.replaceState({ ...history.state, proodIndex: this.index }, "");
      this.stopRestore?.();
      this.positions.set(this.index, position(root));
      if (this.positions.size > 60) this.positions.delete(this.positions.keys().next().value!);
      this.index++;
      this.positions.delete(this.index);
      history.pushState({ proodIndex: this.index }, "", href);
    } else if (href !== current || !indexed) {
      history.replaceState({ ...history.state, proodIndex: this.index }, "", href);
    }
  }

  pop(root: HTMLElement, confirm: () => Promise<boolean> | null, apply: (note?: NoteId) => void) {
    // A leave decision can outlive the session that requested it.
    const generation = this.generation;
    const index = window.history.state?.proodIndex;
    if (this.reverting !== null) {
      if (index === this.index) {
        const { delta, decision } = this.reverting;
        this.reverting = null;
        void decision.then(allowed => { if (allowed && generation === this.generation) window.history.go(delta); });
      } else if (Number.isSafeInteger(index)) {
        window.history.go(this.index - index);
      }
      return;
    }
    const delta = Number.isSafeInteger(index) ? index - this.index : 0;
    const decision = confirm();
    if (decision) {
      // First return to the entry that owns the draft. Proceed by the same
      // distance only when the user chose discard or the save succeeded.
      if (delta) {
        this.reverting = { delta, decision };
        window.history.go(-delta);
      } else {
        void decision.then(allowed => { if (allowed && generation === this.generation) apply(); });
      }
      return;
    }
    this.stopRestore?.();
    this.positions.set(this.index, position(root));
    this.index += delta;
    const saved = this.positions.get(this.index);
    apply(saved?.note);
    if (saved) this.restore(root, saved);
  }

  private restore(root: HTMLElement, saved: ReturnType<typeof position>) {
    // Lazy views can mount their body several renders after the route changes.
    const abort = new AbortController();
    const restore = () => {
      if (abort.signal.aborted) return;
      if (saved.focus) root.querySelector<HTMLElement>(saved.focus)?.focus({ preventScroll: true });
      panes.forEach((selector, i) => {
        const el = root.querySelector(selector);
        if (el) {
          el.scrollTop = saved.scroll[i]!.top;
          el.scrollLeft = saved.scroll[i]!.left;
        }
      });
      if (window.scrollX !== saved.x || window.scrollY !== saved.y) window.scrollTo(saved.x, saved.y);
    };
    let frame = requestAnimationFrame(restore);
    const observer = new MutationObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(restore);
    });
    observer.observe(root, { childList: true, subtree: true });
    const stop = () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      clearTimeout(timer);
      abort.abort();
    };
    const timer = setTimeout(stop, 2500);
    for (const type of ["keydown", "pointerdown", "wheel", "touchstart"]) {
      window.addEventListener(type, stop, { capture: true, signal: abort.signal });
    }
    this.stopRestore = stop;
  }
}
