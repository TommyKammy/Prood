import type { ScopeContext } from "./workspace-scope.js";
import type { WorkspaceSidebar } from "./workspace-sidebar.js";
import type { WorkspaceNavigation } from "./navigation.js";
import type { PreferencesController } from "./preferences-controller.js";

interface EventContext extends Pick<ScopeContext,
  "activeWorkspaceId" | "activeProjectId" | "activeView" | "paneHost" | "workbenchHost" | "templates"> {
  sidebar: WorkspaceSidebar;
  navigation: WorkspaceNavigation;
  prefs: PreferencesController;
  onPop(): void;
  handleGlobalKeydown(event: KeyboardEvent): void;
  reloadTabs(): void;
}

// One child signal owns all listeners and timers for this attachment.
export function attachShellEvents(ctx: EventContext, parent: AbortSignal): AbortController | null {
  if (parent.aborted || typeof window === "undefined") return null;
  const controller = new AbortController();
  const { signal } = controller;
  parent.addEventListener("abort", () => controller.abort(), { once: true, signal });
  ctx.sidebar.attach(signal);
  window.addEventListener("popstate", () => {
    ctx.onPop();
  }, { signal });
  window.addEventListener(
    "beforeunload",
    (event) => {
      if (
        ctx.workbenchHost.personal?.unsynced ||
        ctx.paneHost.taskPane?.blocksNavigation() ||
        ctx.workbenchHost.hasMyTaskChanges()
      ) {
        event.preventDefault();
        event.returnValue = true;
      }
    },
    { signal },
  );
  const hostWindow = window;
  const syncTimer = hostWindow.setInterval(() => {
    if (!document.hidden) void ctx.workbenchHost.personal?.refresh();
  }, 60_000);
  signal.addEventListener(
    "abort",
    () => {
      hostWindow.clearInterval(syncTimer);
      ctx.workbenchHost.destroyPersonalSync();
    },
    { once: true },
  );
  for (const event of ["online", "focus"]) {
    window.addEventListener(
      event,
      () => void ctx.workbenchHost.personal?.refresh(),
      { signal },
    );
  }
  window.addEventListener(
    "storage",
    (event) => {
      if (event.key?.endsWith(":sync") && event.key.startsWith("prood:")) {
        void ctx.workbenchHost.personal?.refresh();
      }
      if (
        ctx.activeWorkspaceId &&
        event.key === "prood:inbox-changed:" + ctx.activeWorkspaceId
      ) {
        if (ctx.activeView !== "home" && ctx.activeView !== "inbox") {
          ctx.workbenchHost.scheduleUnreadCount();
        }
        if (ctx.activeView !== "my-tasks" && ctx.activeView !== "trash") {
          ctx.workbenchHost.refreshWorkbenchView();
        }
      }
    },
    { signal },
  );
  window.addEventListener(
    "prood:workbench-refresh",
    () => {
      if (ctx.activeView !== "home" && ctx.activeView !== "inbox") {
        ctx.workbenchHost.scheduleUnreadCount();
      }
    },
    { signal },
  );
  signal.addEventListener("abort", () => {
    ctx.workbenchHost.cancelUnreadTimer();
    ctx.navigation.reset();
  });
  window.addEventListener(
    "keydown",
    (event) => ctx.handleGlobalKeydown(event as KeyboardEvent),
    { signal },
  );
  window.addEventListener(
    "prood:view-tabs-refresh",
    () => void ctx.reloadTabs(),
    { signal },
  );
  window.addEventListener(
    "prood:preferences-refresh",
    () => void ctx.prefs.refreshUiPreferences(),
    { signal },
  );
  window.addEventListener(
    "prood:templates-refresh",
    () => {
      if (ctx.activeWorkspaceId) {
        void ctx.templates.refreshTemplates(
          ctx.activeWorkspaceId,
          ctx.activeProjectId,
        );
      }
    },
    { signal },
  );
  window.addEventListener(
    "prood:inbox-unread",
    (event) => {
      const detail = (
        event as CustomEvent<{ count?: unknown; workspaceId?: string }>
      ).detail;
      ctx.workbenchHost.applyUnreadCountEvent(detail);
    },
    { signal },
  );
  return controller;
}
