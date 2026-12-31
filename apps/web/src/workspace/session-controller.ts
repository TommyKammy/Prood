import { setSubmissionUser } from "../submission-key.js";
import type { MeResponse } from "@prood/contracts";
import type { AuthoritySnapshot } from "./generation-guard.js";
import type { PreferencesController } from "./preferences-controller.js";
import { parseRouteState } from "./routing.js";
import type { createWorkspaceScope, ScopeContext } from "./workspace-scope.js";

interface SessionDependencies {
  scope: Pick<ReturnType<typeof createWorkspaceScope>,
    "resetWorkspaceState" | "cancelPendingWorkspaceMutations" | "clearWorkspaceScopedData">;
  prefs: Pick<PreferencesController, "applySessionPreferences" | "reset">;
  isSpecialRoute(): boolean;
  resetHistory(): void;
}

export function createSessionController(ctx: ScopeContext, deps: SessionDependencies) {
  async function applySession(profile: MeResponse): Promise<void> {
    // A reset or a newer profile can supersede either asynchronous step.
    const token = ctx.guard.begin("applySession", "session");
    ctx.routeExplicitView = parseRouteState().explicitView;
    // Warm the controller alongside translation loading. Only sync() may open
    // the stream, once the current user and workspace have been selected.
    if (profile.memberships?.length && !deps.isSpecialRoute() && typeof EventSource === "function") {
      void import("../realtime.js").catch(() => undefined);
    }
    await ctx.host.ensureViewMessages(profile.preferences?.locale ?? undefined);
    if (!ctx.guard.isCurrent(token)) return;
    await deps.prefs.applySessionPreferences(profile.preferences);
    if (!ctx.guard.isCurrent(token)) return;

    const userChanged =
      ctx.activeUserId !== null && ctx.activeUserId !== profile.user.id;
    if (userChanged) {
      deps.resetHistory();
      ctx.paneHost.clearSessionDrafts();
      deps.scope.resetWorkspaceState();
      ctx.projectViews.resetViewSingletons();
    }
    ctx.activeUserId = profile.user.id;
    setSubmissionUser(profile.user.id, profile.replayPolicy);

    const memberships = profile.memberships ?? [];
    if (memberships.length > 0 && !deps.isSpecialRoute()) {
      const initial = parseRouteState();
      ctx.routeExplicitView = initial.explicitView;
      const validWs = memberships.find(
        (membership) => membership.workspaceId === initial.workspaceId,
      );
      if (
        !ctx.activeWorkspaceId ||
        !memberships.some(
          (membership) => membership.workspaceId === ctx.activeWorkspaceId,
        )
      ) {
        if (ctx.activeWorkspaceId) deps.scope.resetWorkspaceState();
        ctx.activeWorkspaceId = validWs
          ? validWs.workspaceId
          : memberships[0]!.workspaceId;
        if (initial.projectId) ctx.activeProjectId = initial.projectId;
        ctx.activeView = initial.view;
        ctx.workbenchHost.personalViews.enter(
          profile.user.id,
          ctx.activeWorkspaceId,
          new URLSearchParams(window.location.search),
        );
        ctx.tabs.activeCustomViewTabId = initial.customViewTabId;
        ctx.taskFilters = initial.filters;
        ctx.activeTaskId = initial.taskId;
        if (initial.view === "messages") {
          ctx.projectViews.setPendingMessageId(initial.messageId);
        }
      }
      ctx.tabs.allowDefaultViewTab =
        !initial.explicitView && initial.customViewTabId === null;
      ctx.tabs.defaultAppliedForProject = null;
      syncAuthorityState();
      ctx.render();
      await ctx.loadWorkspaceData(ctx.activeWorkspaceId);
      return;
    }

    if (ctx.activeWorkspaceId) {
      deps.scope.resetWorkspaceState();
    }
    ctx.render();
  }

  function resetSession(options: { clearPreferences: boolean }): void {
    ctx.paneHost.clearSessionDrafts();
    deps.resetHistory();
    deps.scope.cancelPendingWorkspaceMutations();
    ctx.realtimeBridge.close();
    ctx.guard.invalidateSession();
    ctx.activeUserId = null;
    setSubmissionUser(null);
    ctx.activeWorkspaceId = null;
    ctx.activeView = "list";
    ctx.projectViews.resetViewSingletons();
    deps.scope.clearWorkspaceScopedData();
    ctx.projectViews.destroy();
    ctx.utilityHost.destroyAll();
    ctx.tabs.resetSession();
    ctx.workbenchHost.resetSession();
    deps.prefs.reset(options);
    ctx.render();
  }

  function buildAuthoritySnapshot(): AuthoritySnapshot | null {
    const profile = ctx.host.sessionProfile;
    if (ctx.host.authState !== "authenticated" || !profile) {
      return null;
    }
    const workspaceId = ctx.activeWorkspaceId ?? "";
    const workspaceRole =
      profile.memberships.find((m) => m.workspaceId === workspaceId)?.role ?? "";
    const projectId = ctx.activeProjectId ?? "";
    const projectRole =
      ctx.data.projects.find((p) => p.id === projectId)?.myRole ?? "";
    return {
      userId: profile.user.id,
      workspaceId,
      workspaceRole,
      projectId,
      projectRole,
    };
  }

  function syncAuthorityState(): boolean {
    if (!ctx.guard.syncAuthority(buildAuthoritySnapshot())) {
      return false;
    }
    ctx.statusEditor?.close();
    ctx.guard.bumpOp("projectData");
    ctx.tabs.clearPendingLayoutSaveState();
    ctx.projectViews.resetViewSingletons();
    ctx.projectHeader.reset();
    ctx.lifecycle.clearDraftsOnAuthorityChange();
    ctx.templates.clearDraftsOnAuthorityChange();
    ctx.tabs.clearDraftsOnAuthorityChange();
    ctx.lifecycle.clearFeedback();
    ctx.liveNotice = "";
    ctx.utilityHost.resetDialogs();
    ctx.chrome.closeShortcutsDialog();
    ctx.paneHost.dispose();
    return true;
  }

  return { applySession, resetSession, syncAuthorityState };
}
