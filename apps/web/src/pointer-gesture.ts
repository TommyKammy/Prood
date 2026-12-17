import { holdRender } from "./render-session.js";

type Gesture = { update: (e: PointerEvent) => void; finish: (commit: boolean) => void };

// Track a single pointer and keep the original DOM alive across live updates.
// Release on cancellation too, so deferred renders never strand a gesture.
export function bindPointerGesture(handle: HTMLElement, vertical: boolean, threshold: number,
  begin: (start: PointerEvent) => Gesture, input?: "touch" | "non-touch") {
  let suppressClick = false;
  handle.addEventListener("click", e => {
    if (suppressClick && e.detail) { e.stopImmediatePropagation(); e.preventDefault(); }
  }, true);
  handle.addEventListener("pointerdown", start => {
    if (input && (input === "touch") !== (start.pointerType === "touch")) return;
    // Touch devices implicitly capture the pointer on the original target
    // before pointerdown, including a grip with no child elements.
    if (!start.isPrimary || start.button !== 0) return;
    if (start.pointerType === "mouse") start.preventDefault();
    const viewport = handle.closest<HTMLElement>("[data-project-view-tabs]") ?? handle.closest(".prood-list-panel")?.querySelector<HTMLElement>("[data-list-scroll]");
    const release = viewport && holdRender(viewport, "press");
    handle.setPointerCapture(start.pointerId);
    suppressClick = false;
    const events = new AbortController();
    const options = { signal: events.signal, capture: true };
    let gesture: Gesture | undefined;
    function finish(commit: boolean) {
      if (events.signal.aborted) return;
      events.abort();
      if (handle.hasPointerCapture(start.pointerId)) handle.releasePointerCapture(start.pointerId);
      release?.();
      gesture?.finish(commit && handle.isConnected);
    }
    function update(e: PointerEvent) {
      if (e.pointerId !== start.pointerId) return;
      if (!gesture && Math.abs(vertical ? e.clientY - start.clientY : e.clientX - start.clientX) >= threshold) {
        suppressClick = true;
        gesture = begin(start);
      }
      gesture?.update(e);
    }
    window.addEventListener("pointermove", update, options);
    window.addEventListener("pointerup", e => {
      if (e.pointerId === start.pointerId) { update(e); finish(true); }
    }, options);
    const cancel = () => { suppressClick = true; finish(false); };
    window.addEventListener("pointercancel", e => { if (e.pointerId === start.pointerId) cancel(); }, options);
    handle.addEventListener("lostpointercapture", cancel, options);
    window.addEventListener("blur", cancel, { signal: events.signal });
    window.addEventListener("pagehide", cancel, options);
    window.addEventListener("keydown", e => {
      if (e.key !== "Escape") return;
      e.preventDefault(); e.stopPropagation(); cancel();
    }, options);
  });
}
