import { isImeComposing } from "../ime.js";
import type { ProodShellElement } from "../shell.js";
import type { TaskPaneController } from "../task-pane.js";

const nestedLayer = "dialog[open], [role='dialog']:not([hidden]), [role='menu'], [role='listbox']";
const focusable = "button, input, select, textarea, a[href], summary, [tabindex], [contenteditable='true']";

function visible(element: Element): boolean {
  return element.getClientRects().length > 0 && getComputedStyle(element).visibility === "visible";
}

function tabStops(root: HTMLElement | ShadowRoot): HTMLElement[] {
  const stops: HTMLElement[] = [];
  const visit = (child: Element) => {
    if (!(child instanceof HTMLElement) || child.hidden || child.inert) return;
    if (child.matches(focusable) && child.tabIndex >= 0 && !child.matches(":disabled") && visible(child)) {
      stops.push(child);
    }
    const slot = child instanceof HTMLSlotElement ? child.assignedElements({ flatten: true }) : [];
    for (const next of slot.length ? slot : (child.shadowRoot ?? child).children) visit(next);
  };
  for (const child of root.children) visit(child);
  return stops;
}

/** Owns the backdrop gesture and focus boundary around the task pane. */
export class TaskPaneOverlay {
  private pane: TaskPaneController | null = null;
  private backdrop: HTMLElement | null = null;
  private inertRoot: HTMLElement | null = null;
  private cleanup: AbortController | null = null;
  private observer: MutationObserver | null = null;

  constructor(
    private readonly host: ProodShellElement,
    private readonly dismiss: () => void,
    private readonly setFeedbackLayer: (panel: HTMLElement | null) => void,
  ) {}

  hasNestedLayer(): boolean {
    const document = this.host.ownerDocument;
    if (document.querySelector("dialog[open]")) return true;
    const panel = this.pane?.element;
    return Boolean(panel && [...panel.querySelectorAll(nestedLayer)].some(visible));
  }

  update(pane: TaskPaneController | null, show: boolean, comparing: boolean): void {
    const panel = pane?.element;
    if (!panel && !this.pane) return;
    const modal = Boolean(panel && show && !comparing);
    this.host.toggleAttribute("data-task-pane-overlay", modal);
    this.host.toggleAttribute("data-task-pane-comparison", show && comparing);
    if (panel) {
      panel.hidden = !show;
      panel.classList.toggle("is-comparing", show && comparing);
      panel.tabIndex = -1;
      if (modal) {
        panel.setAttribute("role", "dialog");
        panel.setAttribute("aria-modal", "true");
      } else {
        panel.removeAttribute("role");
        panel.removeAttribute("aria-modal");
      }
    }
    const previousPane = this.pane;
    this.pane = pane;
    if (!modal || !pane) {
      this.close();
      this.setFeedbackLayer(null);
      return;
    }
    if (!this.backdrop) this.open();
    this.setFeedbackLayer(pane.element);
    if (previousPane !== pane || !this.observer) this.observePane(pane);
  }

  private observePane(pane: TaskPaneController): void {
    this.observer?.disconnect();
    const panel = pane.element;
    let heading = panel.querySelector("[data-task-pane-heading]");
    const focusIfOutside = () => {
      if (!panel.isConnected || panel.hidden || this.hasNestedLayer()) return;
      const active = panel.ownerDocument.activeElement;
      if (!panel.contains(active) || active === panel) pane.focusHeading();
    };
    const Observer = panel.ownerDocument.defaultView?.MutationObserver;
    if (Observer) {
      this.observer = new Observer(() => {
        this.setFeedbackLayer(panel);
        const nextHeading = panel.querySelector("[data-task-pane-heading]");
        if (nextHeading === heading) return;
        heading = nextHeading;
        focusIfOutside();
      });
      this.observer.observe(panel, { childList: true, subtree: true });
    }
    focusIfOutside();
  }

  private open(): void {
    const panel = this.pane?.element;
    if (!panel) return;
    const document = panel.ownerDocument;
    const backdrop = document.createElement("div");
    backdrop.className = "prood-task-pane-backdrop";
    backdrop.setAttribute("data-task-pane-backdrop", "");
    backdrop.setAttribute("aria-hidden", "true");
    panel.before(backdrop);
    this.backdrop = backdrop;

    const root = this.host.ensureMountNodes();
    if (root && !root.inert) {
      this.inertRoot = root;
      root.inert = true;
    }
    this.cleanup = new AbortController();
    const { signal } = this.cleanup;
    let gesture: { id: number; x: number; y: number } | null = null;
    let canDismiss = false;
    document.addEventListener("pointerdown", () => {
      canDismiss = false;
      gesture = null;
    }, { capture: true, signal });
    backdrop.addEventListener("pointerdown", (event) => {
      gesture = event.button === 0 && event.isPrimary && !this.hasNestedLayer() && !this.pane?.isPaneComposing()
        ? { id: event.pointerId, x: event.clientX, y: event.clientY } : null;
    }, { signal });
    backdrop.addEventListener("mousedown", (event) => event.preventDefault(), { signal });
    backdrop.addEventListener("wheel", (event) => event.preventDefault(), { passive: false, signal });
    const moved = (event: PointerEvent) => Boolean(gesture &&
      Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) > 6);
    document.addEventListener("pointermove", (event) => {
      if (gesture?.id === event.pointerId && moved(event)) gesture = null;
    }, { capture: true, signal });
    document.addEventListener("pointerup", (event) => {
      if (gesture?.id !== event.pointerId) return;
      canDismiss = !moved(event) && document.elementFromPoint(event.clientX, event.clientY) === backdrop;
      gesture = null;
    }, { capture: true, signal });
    document.addEventListener("pointercancel", () => { gesture = null; canDismiss = false; }, { signal });
    backdrop.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!canDismiss) return;
      canDismiss = false;
      if (!this.hasNestedLayer()) this.dismiss();
    }, { signal });

    document.addEventListener("focusin", (event) => {
      const currentPane = this.pane;
      if (currentPane && !event.composedPath().includes(currentPane.element) && !this.hasNestedLayer()) {
        currentPane.focusHeading();
      }
    }, { signal });
    document.defaultView?.addEventListener("keydown", (event) => {
      if (event.key !== "Tab" || event.defaultPrevented || isImeComposing(event) ||
          document.querySelector("dialog[open]")) return;
      const currentPane = this.pane;
      if (!currentPane) return;
      const stops = tabStops(currentPane.element).sort((a, b) =>
        (a.tabIndex || Number.MAX_SAFE_INTEGER) - (b.tabIndex || Number.MAX_SAFE_INTEGER));
      const active = event.composedPath()[0];
      const boundary = event.shiftKey ? stops[0] : stops.at(-1);
      if (active !== boundary && (stops.includes(active as HTMLElement) ||
          (event.composedPath().includes(currentPane.element) && !event.shiftKey && stops.length))) return;
      event.preventDefault();
      const target = event.shiftKey ? stops.at(-1) : stops[0];
      if (target) target.focus({ preventScroll: true });
      else currentPane.focusHeading();
    }, { signal });
  }

  private close(): void {
    this.observer?.disconnect();
    this.observer = null;
    this.cleanup?.abort();
    this.cleanup = null;
    this.backdrop?.remove();
    this.backdrop = null;
    if (this.inertRoot) this.inertRoot.inert = false;
    this.inertRoot = null;
  }
}
