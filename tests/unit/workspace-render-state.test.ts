import type { ProjectId } from "@prood/domain";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { captureFocusState, restoreFocusState } from "../../apps/web/src/realtime.js";
import { WorkspaceRenderState } from "../../apps/web/src/workspace/render-state.js";

const project = "prj_00000000000000000000000001" as ProjectId;
const other = "prj_00000000000000000000000002" as ProjectId;

function setup() {
  const doc = new Window().document as unknown as Document;
  vi.stubGlobal("document", doc);
  const showNewProjectDialog = vi.fn<(root: HTMLElement) => void>();
  const state = new WorkspaceRenderState({ captureFocusState, restoreFocusState }, { showNewProjectDialog });
  return { root: doc.body, state, showNewProjectDialog };
}

afterEach(() => vi.unstubAllGlobals());

describe("workspace redraws", () => {
  it("restores selection after dialogs, then restores both axes on the replacement list", () => {
    const { root, state, showNewProjectDialog } = setup();
    const mount = () => {
      const list = document.createElement("div");
      list.dataset.listScroll = project;
      const input = document.createElement("input");
      input.id = "draft";
      input.value = "Release notes";
      list.append(input);
      root.replaceChildren(list);
      return { list, input };
    };
    const old = mount();
    old.input.focus();
    old.input.setSelectionRange(2, 6, "backward");
    old.list.scrollLeft = 74;
    old.list.scrollTop = 110;
    const restore = state.captureWorkspace(root, old.list, "list");
    const next = mount();
    const focused = vi.fn();
    next.input.addEventListener("focus", () => {
      focused();
      next.list.scrollLeft = 0;
    });
    restore("list", project);
    expect(showNewProjectDialog).toHaveBeenCalledWith(root);
    expect(showNewProjectDialog).toHaveBeenCalledBefore(focused);
    expect(document.activeElement).toBe(next.input);
    expect([next.input.selectionStart, next.input.selectionEnd, next.input.selectionDirection])
      .toEqual([2, 6, "backward"]);
    expect([next.list.scrollLeft, next.list.scrollTop]).toEqual([74, 110]);
  });

  it.each([
    ["board", project, project],
    ["list", other, other],
    ["list", project, other],
  ] as const)("does not transfer scroll to view %s, active project %s, rendered list %s", (view, active, rendered) => {
    const { root, state } = setup();
    const old = document.createElement("div");
    old.dataset.listScroll = project;
    old.scrollLeft = 77;
    root.append(old);
    const restore = state.captureWorkspace(root, old, "list");
    const next = document.createElement("div");
    next.dataset.listScroll = rendered;
    next.scrollLeft = 5;
    root.replaceChildren(next);
    restore(view, active);
    expect(next.scrollLeft).toBe(5);
  });

  it.each(["pf-time-scroll", "prood-portfolios-tabs", "prood-portfolios-list", "inv-cards"])(
    "restores a reattached %s but leaves a replacement at its own position", className => {
      const { root, state } = setup();
      root.className = "pf-page";
      const viewport = document.createElement("div");
      viewport.className = className;
      root.append(viewport);
      viewport.scrollLeft = 415;
      viewport.scrollTop = 92;
      const reattach = state.captureWorkspace(root, null, "portfolios");
      viewport.remove();
      viewport.scrollLeft = viewport.scrollTop = 0;
      root.append(viewport);
      reattach("portfolios", null);
      expect([viewport.scrollLeft, viewport.scrollTop]).toEqual([415, 92]);

      const replace = state.captureWorkspace(root, null, "portfolios");
      const next = document.createElement("div");
      next.className = className;
      next.scrollLeft = 50;
      root.replaceChildren(next);
      replace("portfolios", null);
      expect([next.scrollLeft, next.scrollTop]).toEqual([50, 0]);
    },
  );

  it("reopens the mobile drawer before restoring the sidebar scroll, dialog and focus", () => {
    const { root, state, showNewProjectDialog } = setup();
    const sidebar = () => {
      const el = document.createElement("aside");
      el.innerHTML = `
        <button data-mobile-menu></button>
        <dialog data-mobile-drawer>
          <div class="prood-sidebar-body"><button id="project"></button></div>
        </dialog>`;
      return el;
    };
    const old = sidebar();
    root.append(old);
    old.querySelector("dialog")!.open = true;
    old.querySelector(".prood-sidebar-body")!.scrollTop = 112;
    old.querySelector<HTMLElement>("#project")!.focus();
    const restore = state.captureSidebar(old);
    const next = sidebar();
    old.replaceWith(next);
    const drawer = next.querySelector("dialog")!;
    const body = next.querySelector(".prood-sidebar-body")!;
    next.querySelector("button")!.onclick = () => {
      drawer.open = true;
      body.scrollTop = 0;
    };
    showNewProjectDialog.mockImplementation(() => {
      expect(drawer.open).toBe(true);
      expect(body.scrollTop).toBe(112);
    });
    restore(next);
    expect(showNewProjectDialog).toHaveBeenCalledWith(next);
    expect(document.activeElement).toBe(next.querySelector("#project"));
  });
});
