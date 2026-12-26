import type { ProjectId, TaskPublicId } from "@prood/domain";
import { captureFocusState, restoreFocusState } from "../realtime.js";
import { deferRender } from "../render-session.js";

const revealOnRedraw = [
  "[data-column-button]", "[data-column-resize]", "[data-column-grab]", "[data-column-width]",
  "[data-column-toggle]", "[data-task-row]", "[data-list-insertion]", "[data-subtask-quick-add]",
  "[data-section-quick-add]",
].join(",");

export function focusListTarget(root: HTMLElement, selector: string, reveal = true) {
  const target = root.querySelector<HTMLElement>(selector);
  if (!target) return;
  target.focus({ preventScroll: true });
  if (reveal || target.matches(revealOnRedraw)) {
    target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }
}

export function redrawList(container: HTMLElement, render: () => HTMLElement, focusSelector?: string) {
  const parent = container.parentNode;
  if (!parent) return;
  const viewport = container.querySelector<HTMLElement>(".prood-table-wrap");
  if (viewport && deferRender(viewport, "list", () => {
    if (container.isConnected) redrawList(container, render, focusSelector);
  })) return;
  const savedFocus = focusSelector ? null : captureFocusState(container);
  const replacement = render();
  const newTable = replacement.querySelector(".prood-table-wrap");
  const left = viewport?.scrollLeft ?? 0;
  const top = viewport?.scrollTop ?? 0;
  parent.replaceChild(replacement, container);
  if (newTable) {
    newTable.scrollLeft = left;
    newTable.scrollTop = top;
  }
  if (focusSelector) focusListTarget(replacement, focusSelector, false);
  else restoreFocusState(replacement, savedFocus);
}

// Capture the neighbor before a filtered SSE snapshot can remove the completed task.
export function completionFocus(row: HTMLElement, projectId: ProjectId, id: TaskPublicId, visible: readonly TaskPublicId[]) {
  if (!row.contains(document.activeElement)) return;
  const index = visible.indexOf(id);
  const neighbor = visible[index + 1] ?? visible[index - 1];
  return () => {
    if (document.activeElement !== document.body) return;
    const view = document.querySelector<HTMLElement>(`[data-list-scroll="${projectId}"]`);
    if (!view) return;
    const target = view.querySelector<HTMLElement>(`[data-task-row="${id}"]`) ??
      view.querySelector<HTMLElement>(`[data-task-row="${neighbor}"]`) ??
      view.closest(".prood-list-panel")?.querySelector<HTMLElement>("[data-list-add], [data-list-tool=filter]");
    (target ?? view).focus({ preventScroll: true });
  };
}
