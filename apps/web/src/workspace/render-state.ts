import type { ProjectId } from "@prood/domain";
import type { ShellView } from "../shell-views.js";
import type { ProjectLifecycleController } from "./project-lifecycle-controller.js";
import type { WorkspaceRealtimeBridge } from "./realtime-bridge.js";

type Focus = Pick<WorkspaceRealtimeBridge, "captureFocusState" | "restoreFocusState">;
type Dialogs = Pick<ProjectLifecycleController, "showNewProjectDialog">;

// Each restore callback belongs to a single synchronous redraw. Browser history
// and its longer-lived scroll positions are handled by WorkspaceNavigation.
export class WorkspaceRenderState {
  constructor(
    private readonly focus: Focus,
    private readonly dialogs: Dialogs,
  ) {}

  captureWorkspace(root: HTMLElement, listViewport: HTMLElement | null, view: ShellView) {
    const list = listViewport && {
      project: listViewport.dataset.listScroll,
      left: listViewport.scrollLeft,
      top: listViewport.scrollTop,
    };
    const portfolioOffsets = view === "portfolios"
      ? [...root.querySelectorAll<HTMLElement>(
          ".prood-portfolios-list, .prood-portfolios-tabs, .pf-time-scroll, .pf-page .inv-cards",
        )].map(node => ({ node, left: node.scrollLeft, top: node.scrollTop }))
      : [];
    const restoreControls = this.captureControls(root);

    return (activeView: ShellView, projectId: ProjectId | null) => {
      restoreControls(root);
      // Reattaching resets scroll. Only restore the original portfolio controls.
      if (activeView === "portfolios") {
        for (const { node, left, top } of portfolioOffsets) {
          if (!root.contains(node)) continue;
          node.scrollLeft = left;
          node.scrollTop = top;
        }
      }
      if (list && activeView === "list" && projectId === list.project) {
        const next = root.querySelector<HTMLElement>("[data-list-scroll]");
        if (next && next.dataset.listScroll === projectId) {
          next.scrollLeft = list.left;
          next.scrollTop = list.top;
        }
      }
    };
  }

  captureSidebar(current: HTMLElement) {
    const restoreControls = this.captureControls(current);
    const scrollTop = current.querySelector(".prood-sidebar-body")?.scrollTop ?? 0;
    return (next: HTMLElement) => restoreControls(next, scrollTop);
  }

  private captureControls(root: HTMLElement) {
    const savedFocus = this.focus.captureFocusState(root);
    const drawerOpen = !!root.querySelector("[data-mobile-drawer][open]");
    return (next: HTMLElement, sidebarScrollTop?: number) => {
      if (drawerOpen) {
        next.querySelector<HTMLButtonElement>("[data-mobile-menu]")?.click();
      }
      // Sidebar-only redraws restore the scroll before dialog and popover focus.
      if (sidebarScrollTop !== undefined) {
        const body = next.querySelector(".prood-sidebar-body");
        if (body) body.scrollTop = sidebarScrollTop;
      }
      this.dialogs.showNewProjectDialog(next);
      this.focus.restoreFocusState(next, savedFocus);
    };
  }
}
