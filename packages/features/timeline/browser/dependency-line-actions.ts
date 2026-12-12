import type { TaskDependencyDto } from "@prood/contracts";

interface Endpoint {
  bar: HTMLElement;
  railRow: HTMLElement;
  label: string;
}

export function dependencyLineActions(
  lanes: HTMLElement,
  scroller: HTMLElement,
  removeLabel: string,
  remove: (dependency: TaskDependencyDto) => Promise<void>,
) {
  // Hit strokes sit under the rows so bars and resize handles take priority at crossings.
  const hits = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  hits.classList.add("prood-timeline-dep-hits");
  lanes.prepend(hits);

  const button = document.createElement("button");
  button.type = "button";
  button.className = "prood-timeline-unlink";
  const caption = document.createElement("span");
  const action = document.createElement("span");
  action.textContent = removeLabel;
  button.append(caption, action);
  button.hidden = true;
  lanes.append(button);

  interface Edge {
    dep: TaskDependencyDto;
    path: SVGPathElement;
    hit: SVGPathElement;
    marker: string;
    from: Endpoint;
    to: Endpoint;
    label: string;
  }
  let current: Edge | null = null;
  let timer: number | undefined;
  const hold = () => window.clearTimeout(timer);
  function highlight(edge: Edge, on: boolean) {
    edge.path.classList.toggle("is-selected", on);
    edge.path.setAttribute("marker-end", on ? "url(#prood-dep-arrow-preview)" : edge.marker);
    for (const endpoint of [edge.from, edge.to]) {
      endpoint.bar.classList.toggle("is-dep-endpoint", on);
      endpoint.railRow.classList.toggle("is-dep-endpoint", on);
    }
  }
  function close() {
    hold();
    if (current) highlight(current, false);
    current = null;
    button.hidden = true;
  }
  function leave() {
    hold();
    timer = window.setTimeout(() => {
      if (!button.matches(":hover, :focus") && !current?.hit.matches(":hover, :focus")) close();
    }, 180);
  }
  function show(edge: Edge, pointer?: PointerEvent) {
    hold();
    if (current === edge) return;
    if (current) highlight(current, false);
    current = edge;
    highlight(edge, true);
    caption.textContent = edge.label;
    button.title = `${edge.label} · ${removeLabel}`;
    button.dataset.timelineUnlink = edge.dep.id;
    button.dataset.blocker = edge.dep.blockerTaskId;
    button.hidden = false;
    const bounds = lanes.getBoundingClientRect();
    const view = scroller.getBoundingClientRect();
    const middle = edge.hit.getBoundingClientRect();
    const x = pointer?.clientX ?? (middle.left + middle.right) / 2;
    const y = pointer?.clientY ?? (middle.top + middle.bottom) / 2;
    const width = Math.min(scroller.clientWidth - 4, 340);
    button.style.maxWidth = `${Math.max(0, width)}px`;
    button.style.left = `${Math.max(view.left + 2, Math.min(x - 12, view.left + scroller.clientWidth - button.offsetWidth - 2)) - bounds.left}px`;
    const bottom = Math.min(view.bottom, bounds.bottom, window.innerHeight);
    button.style.top = `${Math.max(bounds.top, view.top, y + 5 + button.offsetHeight <= bottom ? y + 5 : y - 5 - button.offsetHeight) - bounds.top}px`;
  }
  button.addEventListener("pointerenter", hold);
  button.addEventListener("pointerleave", leave);
  button.addEventListener("blur", leave);
  button.addEventListener("click", () => {
    if (current) void remove(current.dep);
  });
  lanes.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !current) return;
    if (document.activeElement === button || document.activeElement === current.hit) {
      current.from.bar.focus({ preventScroll: true });
      event.stopPropagation();
    }
    close();
  });
  scroller.addEventListener("pointerdown", (event) => {
    if (current && event.target instanceof Element && !button.contains(event.target) && event.target !== current.hit) close();
  });
  return {
    add(dep: TaskDependencyDto, path: SVGPathElement, from: Endpoint, to: Endpoint) {
      const hit = document.createElementNS(hits.namespaceURI!, "path") as SVGPathElement;
      const label = `${from.label} → ${to.label}`;
      hit.setAttribute("d", path.getAttribute("d")!);
      hit.setAttribute("data-timeline-dep-hit", dep.id);
      hit.setAttribute("tabindex", "0");
      hit.setAttribute("role", "button");
      hit.setAttribute("aria-label", `${label} · ${removeLabel}`);
      const edge = { dep, path, hit, marker: path.getAttribute("marker-end")!, from, to, label };
      hit.addEventListener("pointerenter", (event) => { if (!event.buttons) show(edge, event); });
      hit.addEventListener("pointerdown", (event) => show(edge, event));
      hit.addEventListener("pointerleave", leave);
      hit.addEventListener("focus", () => show(edge));
      hit.addEventListener("blur", leave);
      hit.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          show(edge);
          button.focus({ preventScroll: true });
        }
      });
      hits.append(hit);
    },
  };
}
