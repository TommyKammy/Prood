import type { TaskDependencyDto, TaskDependencyType } from "@prood/contracts";
import type { TaskPublicId } from "@prood/domain";
import { wouldCreateDependencyCycle } from "@prood/domain/schedule";

export function dependencyPath(x1: number, y1: number, x2: number, y2: number, rowHeight: number, externalLabel = false): string {
  // Keep the horizontal run in the gutter when sharing a row or leaving
  // an externally labelled bar. This also keeps the unlink hit area clear.
  if (y1 === y2 || externalLabel) {
    const gutter = y1 === y2 ? y1 - rowHeight / 2 + 2 : y1 + Math.sign(y2 - y1) * rowHeight / 2;
    return `M ${x1} ${y1} h 5 V ${gutter} H ${x2 - 5} V ${y2} H ${x2}`;
  }
  if (x2 >= x1 + 12) {
    const middle = Math.round((x1 + x2) / 2);
    return `M ${x1} ${y1} H ${middle} V ${y2} H ${x2}`;
  }
  const jog = y1 + (y1 < y2 ? rowHeight / 2 : -rowHeight / 2);
  return `M ${x1} ${y1} h 10 V ${jog} H ${x2 - 10} V ${y2} H ${x2}`;
}

interface DragOptions {
  event: PointerEvent;
  port: HTMLElement;
  source: HTMLElement;
  svg: SVGSVGElement;
  canvas: HTMLElement;
  scroller: HTMLElement;
  rowHeight: number;
  dependencies: readonly TaskDependencyDto[];
  t: (key: string, params?: Record<string, string | number>) => string;
  finish: () => void;
  save: (source: TaskPublicId, target: TaskPublicId, type: TaskDependencyType) => void;
  notify: (message: string) => void;
}

export function beginDependencyDrag({
  event, port, source, svg, canvas, scroller, rowHeight, dependencies, t, finish, save, notify,
}: DragOptions): () => void {
  event.stopPropagation();
  event.preventDefault();
  const pointerId = event.pointerId;
  const sourceId = source.dataset.timelineBar as TaskPublicId;
  const outgoing = port.dataset.timelineConnector === "end";
  const type = outgoing ? "blocks" : "blocked_by";
  port.setPointerCapture(pointerId);
  source.classList.add("is-link-source");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("class", "prood-timeline-link-preview");
  path.setAttribute("marker-end", "url(#prood-dep-arrow-preview)");
  svg.append(path);
  const label = document.createElement("div");
  label.className = "prood-timeline-date-preview prood-timeline-link-label";
  label.setAttribute("role", "status");
  label.hidden = true;
  canvas.append(label);

  let target: HTMLElement | null = null;
  let reason = "";
  let x = event.clientX;
  let y = event.clientY;
  let frame = 0;
  function paint() {
    const hit = document.elementFromPoint(x, y)?.closest("[data-timeline-bar], [data-timeline-connector]");
    const bar = hit && canvas.contains(hit)
      ? hit.closest("[data-timeline-lane]")?.querySelector<HTMLElement>("[data-timeline-bar]") : null;
    const next = bar && bar !== source ? bar : null;
    if (next !== target) {
      target?.removeAttribute("data-link-target");
      target = next;
      reason = "";
      label.hidden = !target;
      if (target) {
        const id = target.dataset.timelineBar!;
        const from = outgoing ? sourceId : id;
        const to = outgoing ? id : sourceId;
        if (dependencies.some((d) => d.blockerTaskId === from && d.blockedTaskId === to)) {
          reason = t("error.dependencyExists");
        } else if (wouldCreateDependencyCycle(dependencies, from, to)) {
          reason = t("error.dependencyCycle");
        }
        target.dataset.linkTarget = reason ? "invalid" : "valid";
        label.textContent = reason || t(outgoing ? "timeline.successor" : "timeline.predecessor", {
          title: target.querySelector(".prood-timeline-bar-label")!.textContent ?? "",
        });
      }
    }
    const origin = source.getBoundingClientRect();
    const bounds = svg.getBoundingClientRect();
    const dest = target?.getBoundingClientRect();
    const sx = (outgoing ? origin.right : origin.left) - bounds.left;
    const sy = origin.top + origin.height / 2 - bounds.top;
    const tx = (dest ? (outgoing ? dest.left : dest.right) : x) - bounds.left;
    const ty = (dest ? dest.top + dest.height / 2 : y) - bounds.top;
    path.setAttribute("d", outgoing
      ? dependencyPath(sx, sy, tx, ty, rowHeight) : dependencyPath(tx, ty, sx, sy, rowHeight));
    if (dest) {
      const clip = scroller.getBoundingClientRect();
      const left = Math.max(2, Math.min(x - clip.left - label.offsetWidth / 2, scroller.clientWidth - label.offsetWidth - 2));
      label.style.left = `${scroller.scrollLeft + left}px`;
      label.style.top = `${dest.top - canvas.getBoundingClientRect().top - 4}px`;
    }
  }
  function scrollAtEdge() {
    frame = 0;
    const rect = scroller.getBoundingClientRect();
    if (y < rect.top || y > rect.bottom) return;
    const before = scroller.scrollLeft;
    if (x > rect.right - 28) scroller.scrollLeft += 12;
    else if (x < rect.left + 28) scroller.scrollLeft -= 12;
    if (before !== scroller.scrollLeft) {
      paint();
      frame = requestAnimationFrame(scrollAtEdge);
    }
  }
  function move(ev: PointerEvent) {
    if (ev.pointerId !== pointerId) return;
    x = ev.clientX;
    y = ev.clientY;
    paint();
    if (!frame) frame = requestAnimationFrame(scrollAtEdge);
  }
  function cleanup() {
    cancelAnimationFrame(frame);
    window.removeEventListener("keydown", key, true);
    window.removeEventListener("blur", cleanup);
    window.removeEventListener("scroll", paint, true);
    port.removeEventListener("pointermove", move);
    port.removeEventListener("pointerup", up);
    port.removeEventListener("pointercancel", cancel);
    port.removeEventListener("lostpointercapture", cancel);
    if (port.hasPointerCapture(pointerId)) port.releasePointerCapture(pointerId);
    source.classList.remove("is-link-source");
    target?.removeAttribute("data-link-target");
    path.remove();
    label.remove();
    finish();
  }
  function cancel(ev: PointerEvent) {
    if (ev.pointerId === pointerId) cleanup();
  }
  function key(ev: KeyboardEvent) {
    if (ev.key !== "Escape") return;
    ev.preventDefault();
    ev.stopPropagation();
    cleanup();
  }
  function up(ev: PointerEvent) {
    if (ev.pointerId !== pointerId) return;
    x = ev.clientX;
    y = ev.clientY;
    paint();
    const id = target?.dataset.timelineBar as TaskPublicId | undefined;
    cleanup();
    if (reason) notify(reason);
    else if (id) save(sourceId, id, type);
  }
  window.addEventListener("keydown", key, true);
  window.addEventListener("blur", cleanup);
  window.addEventListener("scroll", paint, true);
  port.addEventListener("pointermove", move);
  port.addEventListener("pointerup", up);
  port.addEventListener("pointercancel", cancel);
  port.addEventListener("lostpointercapture", cancel);
  paint();
  return cleanup;
}
