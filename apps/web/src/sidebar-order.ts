import type { MoveSidebarProjectRequest } from "@prood/contracts";
import type { ProjectId } from "@prood/domain";

export type OrderScope = NonNullable<MoveSidebarProjectRequest["scope"]>;

export function inSidebarOrder<T>(items: T[], ids: ProjectId[], id: (item: T) => ProjectId): T[] {
  if (!ids.length) return items;
  const remaining = new Map(items.map(item => [id(item), item]));
  const ordered: T[] = [];
  for (const key of ids) {
    const item = remaining.get(key);
    if (item) ordered.push(item);
    remaining.delete(key);
  }
  return ordered.concat([...remaining.values()]);
}

// Reorder inside one section only. A short press remains a normal navigation
// click. On touch screens the leading icon can be dragged while text scrolls.
export function bindProjectOrder(
  list: HTMLElement, scope: OrderScope, hint: string,
  move: (request: MoveSidebarProjectRequest) => void,
): void {
  const buttons = [...list.querySelectorAll<HTMLButtonElement>(".prood-project-btn")];
  if (buttons.length < 2) return;
  list.dataset.orderScope = scope;
  const id = (button: HTMLButtonElement) => (button.dataset.projectId ?? button.dataset.favoriteItem) as ProjectId;
  const sourceOf = (event: Event) => (event.target as Element).closest<HTMLButtonElement>(".prood-project-btn");
  for (const button of buttons) {
    button.setAttribute("aria-keyshortcuts", "Alt+ArrowUp Alt+ArrowDown");
    button.setAttribute("aria-description", hint);
    button.title += " · " + hint;
  }

  list.addEventListener("keydown", event => {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return;
    const delta = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
    const source = sourceOf(event);
    if (!source || !delta) return;
    event.preventDefault();
    event.stopPropagation();
    const target = buttons[buttons.indexOf(source) + delta];
    if (target) move({ scope, projectId: id(source), targetId: id(target), placement: delta < 0 ? "before" : "after" });
  });

  let suppressClick = false;
  list.addEventListener("click", event => {
    if (!suppressClick || event.detail === 0) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    suppressClick = false;
  }, true);
  list.addEventListener("pointerdown", event => {
    if (!event.isPrimary || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
    const source = sourceOf(event);
    if (!source) return;
    suppressClick = false;
    const scroll = list.closest<HTMLElement>(".prood-sidebar-body, .prood-sidebar-picker");
    const controller = new AbortController();
    const { signal } = controller;
    const pointer = event.pointerId;
    let frame = 0;
    let x = event.clientX;
    let y = event.clientY;
    let target: HTMLElement | null = null;
    let pending: MoveSidebarProjectRequest | null = null;
    const mark = () => {
      if (target) delete target.dataset.insert;
      target = null;
      pending = null;
      const hit = document.elementFromPoint(x, y)?.closest<HTMLElement>(".prood-project-row");
      if (!hit || !list.contains(hit)) return;
      const button = hit.querySelector<HTMLButtonElement>(".prood-project-btn");
      if (!button || source === button) return;
      const box = hit.getBoundingClientRect();
      const placement = y < box.top + box.height / 2 ? "before" : "after";
      const neighbor = buttons.indexOf(button) + (placement === "before" ? -1 : 1);
      if (buttons[neighbor] === source) return;
      target = hit;
      hit.dataset.insert = placement;
      pending = { scope, projectId: id(source), targetId: id(button), placement };
    };
    const cancel = () => {
      controller.abort();
      cancelAnimationFrame(frame);
      if (target) delete target.dataset.insert;
      source.classList.remove("is-moving");
      if (source.hasPointerCapture(pointer)) source.releasePointerCapture(pointer);
    };
    const autoScroll = () => {
      frame = 0;
      if (!scroll || !source.isConnected) return cancel();
      const rect = scroll.getBoundingClientRect();
      if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return;
      const step = y < rect.top + 26 ? -7 : y > rect.bottom - 26 ? 7 : 0;
      const top = scroll.scrollTop;
      scroll.scrollTop += step;
      if (top !== scroll.scrollTop) {
        mark();
        frame = requestAnimationFrame(autoScroll);
      }
    };
    window.addEventListener("pointermove", e => {
      if (e.pointerId !== pointer) return;
      x = e.clientX;
      y = e.clientY;
      if (!suppressClick) {
        if (Math.hypot(x - event.clientX, y - event.clientY) < 5) return;
        if (!source.isConnected) return cancel();
        suppressClick = true;
        source.setPointerCapture(pointer);
        source.classList.add("is-moving");
      }
      mark();
      if (!frame) frame = requestAnimationFrame(autoScroll);
    }, { signal });
    window.addEventListener("pointerup", e => {
      if (e.pointerId !== pointer) return;
      if (suppressClick) {
        x = e.clientX;
        y = e.clientY;
        mark();
      }
      cancel();
      if (source.isConnected && pending) move(pending);
    }, { signal });
    window.addEventListener("keydown", e => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      cancel();
    }, { capture: true, signal });
    window.addEventListener("blur", cancel, { signal });
    window.addEventListener("pointercancel", e => {
      if (e.pointerId === pointer) cancel();
    }, { signal });
    source.addEventListener("lostpointercapture", e => {
      // Touch starts with implicit capture on the icon. Its loss bubbles up
      // when the button takes over the drag and must not cancel that transfer.
      if (e.target === source && e.pointerId === pointer) cancel();
    }, { signal });
  });
}

// Keep pending moves relative to their neighbors. A second drag can start
// before the first save completes, without writing a stale full order.
export class SidebarOrders {
  private saved: Record<OrderScope, ProjectId[]> = { projects: [], favorites: [] };
  private pending: MoveSidebarProjectRequest[] = [];
  revision = 0;
  error = false;

  load(scope: OrderScope, ids: ProjectId[], revision: number) {
    if (revision === this.revision) this.saved[scope] = ids;
  }

  ordered<T>(scope: OrderScope, items: T[], id: (item: T) => ProjectId): T[] {
    const result = inSidebarOrder(items, this.saved[scope], id);
    if (!this.pending.length) return result;
    const rows = result.slice();
    for (const request of this.pending) {
      if ((request.scope ?? "projects") !== scope) continue;
      const from = rows.findIndex(item => id(item) === request.projectId);
      const to = rows.findIndex(item => id(item) === request.targetId);
      if (from < 0 || to < 0 || from === to) continue;
      const [row] = rows.splice(from, 1);
      rows.splice(to - Number(from < to) + Number(request.placement === "after"), 0, row!);
    }
    return rows;
  }

  async move(
    request: MoveSidebarProjectRequest,
    save: (move: MoveSidebarProjectRequest) => Promise<ProjectId[] | null>,
    refresh: (saved: boolean) => void,
  ) {
    this.pending.push(request);
    this.error = false;
    refresh(false);
    if (this.pending.length !== 1) return;
    while (this.pending.length) {
      const next = this.pending[0]!;
      const ordered = await save(next);
      this.pending.shift();
      if (!ordered) {
        this.error = true;
        this.pending = [];
      } else {
        this.revision++;
        this.saved[next.scope ?? "projects"] = ordered;
      }
      refresh(!this.error && !this.pending.length);
    }
  }
}
