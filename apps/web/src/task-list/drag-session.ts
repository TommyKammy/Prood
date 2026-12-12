// A native drag is tied to the actual DOM nodes. Replacing the table between
// mousedown and drop cancels it, even if the new rows have identical IDs.
interface DragSession {
  shell?: () => void;
  list?: () => void;
}
const sessions = new WeakMap<HTMLElement, DragSession>();

export function deferListRender(
  viewport: HTMLElement,
  scope: keyof DragSession,
  render: () => void,
): boolean {
  const session = sessions.get(viewport);
  if (!session) return false;
  session[scope] = render;
  return true;
}

export function holdListDrag(viewport: HTMLElement): void {
  if (sessions.has(viewport)) return;
  const session: DragSession = {};
  sessions.set(viewport, session);
  const controller = new AbortController();
  const finish = () => {
    controller.abort();
    sessions.delete(viewport);
    // Let the drop or click handler apply its optimistic change first.
    const render = session.shell ?? session.list;
    if (render) setTimeout(render, 0);
  };
  for (const event of ["mouseup", "drop", "dragend", "blur", "pagehide"]) {
    window.addEventListener(event, finish, { signal: controller.signal, capture: event !== "blur" });
  }
}
