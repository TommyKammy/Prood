// A native click or drag is tied to the original DOM nodes. Replacing them
// between pointerdown and click (or mousedown and drop) cancels the action.
interface RenderSession {
  shell?: () => void;
  sidebar?: () => void;
  list?: () => void;
}
const sessions = new WeakMap<HTMLElement, RenderSession>();

export function deferRender(
  element: HTMLElement,
  scope: keyof RenderSession,
  render: () => void,
): boolean {
  const session = sessions.get(element);
  if (!session) return false;
  session[scope] = render;
  return true;
}

export function holdRender(element: HTMLElement, interaction: "drag" | "press" | "menu"): (() => void) | undefined {
  if (sessions.has(element)) return;
  const session: RenderSession = {};
  sessions.set(element, session);
  const controller = new AbortController();
  const finish = () => {
    if (controller.signal.aborted) return;
    controller.abort();
    sessions.delete(element);
    // Let the drop or click handler apply its optimistic change first.
    const render = session.shell ?? session.sidebar ?? session.list;
    if (render) setTimeout(render, 0);
  };
  const end = interaction === "menu" ? ["popstate"] :
    interaction === "drag" ? ["mouseup", "drop", "dragend"] : ["pointerup", "pointercancel"];
  for (const event of [...end, "blur", "pagehide"]) {
    window.addEventListener(event, finish, { signal: controller.signal, capture: event !== "blur" });
  }
  return finish;
}
