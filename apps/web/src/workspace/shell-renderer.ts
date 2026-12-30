import type { WorkspaceId } from "@prood/domain";
import type { TaskFilterState } from "../api.js";
import type { CompletionFeedback } from "../completion-feedback.js";
import { el } from "../dom.js";
import { canWriteProject } from "../project-permissions.js";
import { deferRender } from "../render-session.js";
import type { PreferencesController } from "./preferences-controller.js";
import type { WorkspaceRenderState } from "./render-state.js";
import { ensureViewsStylesheet, loadingEl } from "./runtime-context.js";
import { appendWorkspaceLayout } from "./workspace-layout.js";
import type { ScopeContext } from "./workspace-scope.js";
import type { WorkspaceSidebar } from "./workspace-sidebar.js";

interface RenderContext extends Pick<ScopeContext,
  "host" | "tabs" | "data" | "paneHost" | "utilityHost" | "chrome" | "lifecycle" |
  "projectHeader" | "projectViews" | "workbenchHost" | "activeWorkspaceId" | "activeProjectId" |
  "activeView" | "taskFilters" | "liveNotice" | "render"> {
  renderState: WorkspaceRenderState;
  sidebar: WorkspaceSidebar;
  completionFeedback: CompletionFeedback;
  prefs: PreferencesController;
  emptyViewMod: typeof import("../empty-workspace-view.js") | null;
  routeKind(): "consent" | "invite" | "";
  selectWorkspace(id: WorkspaceId): void;
  requestSignOut(): void;
  ensureLoginForm(): void;
  ensureEmptyWorkspaceView(): void;
  signedOAuthQuery(): string | undefined;
  setTaskFilters(filters: TaskFilterState): void;
  switchView(view: "settings"): void;
  loadWorkspaceData(id: WorkspaceId, silent: boolean): void;
}

function shouldDeferRender(
  ctx: RenderContext, root: HTMLElement, listViewport: HTMLElement | null, viewKey: string,
): boolean {
  if (ctx.host.authState === "authenticated" && !ctx.data.workspaceLoadError) {
    const resume = () => {
      if (ctx.host.isConnected) ctx.render();
    };
    if (ctx.sidebar.deferNavigationRender(resume)) return true;
    // A background settings refresh must not detach the pressed category before click.
    if (ctx.activeView === "settings") {
      const nav = root.querySelector<HTMLElement>("[data-settings-workspace]");
      if (
        nav &&
        nav.dataset.settingsUser === ctx.host.sessionProfile?.user.id &&
        nav.dataset.settingsWorkspace === ctx.activeWorkspaceId &&
        nav.dataset.settingsProject === (ctx.activeProjectId ?? "") &&
        (!ctx.activeProjectId || ctx.data.projects.some((p) => p.id === ctx.activeProjectId)) &&
        deferRender(nav, "shell", resume)
      ) return true;
    }
    const tabs = root.querySelector<HTMLElement>("[data-project-view-tabs]");
    if (
      tabs &&
      tabs.dataset.tabProject === ctx.activeProjectId &&
      tabs.dataset.tabView === viewKey &&
      ctx.data.projects.some((p) => p.id === ctx.activeProjectId) &&
      deferRender(tabs, "shell", resume)
    ) {
      return true;
    }
    const header = root.querySelector<HTMLElement>("[data-project-header]");
    if (
      header &&
      header.dataset.projectHeader === ctx.activeProjectId &&
      header.dataset.headerView === viewKey &&
      deferRender(header, "shell", resume)
    ) {
      return true;
    }
    if (
      listViewport &&
      ctx.activeView === "list" &&
      ctx.activeProjectId === listViewport.dataset.listScroll &&
      ctx.data.projects.some(
        (p) => p.id === ctx.activeProjectId && canWriteProject(p),
      ) &&
      deferRender(listViewport, "shell", resume)
    ) {
      return true;
    }
    const boardEl = root.querySelector<HTMLElement>("[data-board-project]");
    if (
      boardEl &&
      ctx.activeView === "board" &&
      boardEl.dataset.boardProject === ctx.activeProjectId &&
      ctx.data.projects.some((p) => p.id === ctx.activeProjectId) &&
      (!tabs || tabs.dataset.tabView === viewKey) &&
      deferRender(boardEl, "shell", resume)
    ) {
      return true;
    }
  }
  return false;
}

export function renderWorkspaceShell(ctx: RenderContext): void {
  const root = ctx.host.ensureMountNodes();
  if (!root) return;

  if (ctx.host.authState !== "unauthenticated") {
    ctx.host.loginFormEl = null;
  }

  const viewKey = ctx.tabs.activeCustomViewTabId ?? ctx.activeView;
  const listViewport = root.querySelector<HTMLElement>("[data-list-scroll]");
  if (shouldDeferRender(ctx, root, listViewport, viewKey)) return;
  const restoreState = ctx.renderState.captureWorkspace(root, listViewport, ctx.activeView);
  const t = ctx.host.i18n.t;
  const route = ctx.routeKind();
  const isInvite = route === "invite";
  const isConsent = route === "consent";
  const memberships = ctx.host.sessionProfile?.memberships ?? [];
  const activeMembership =
    memberships.find((m) => m.workspaceId === ctx.activeWorkspaceId) ?? null;
  const hasSession =
    ctx.host.authState === "authenticated" &&
    ctx.host.sessionProfile !== null;
  const hasWorkspace =
    hasSession && !isConsent && !isInvite && memberships.length > 0;

  if (ctx.host.authState !== "loading") {
    ensureViewsStylesheet();
  }
  ctx.paneHost.syncVisibility(hasWorkspace);
  ctx.utilityHost.ensureInviteDialogMounted();
  root.replaceChildren();

  const wsSelect = hasWorkspace
    ? ctx.chrome.buildWorkspaceSelect(
        ctx.host,
        ctx.activeWorkspaceId,
        (workspaceId) => void ctx.selectWorkspace(workspaceId),
      )
    : null;
  const activeProject = hasWorkspace
    ? (ctx.data.projects.find((p) => p.id === ctx.activeProjectId) ?? null)
    : null;
  const buildNonWorkspaceHeader = (): HTMLElement =>
    ctx.chrome.buildNonWorkspaceHeader({
      host: ctx.host,
      hasSession,
      onSignOut: () => void ctx.requestSignOut(),
      createThemeToggle: (variant) => ctx.prefs.createThemeToggle(variant),
      createLocaleToggle: () => ctx.prefs.createLocaleToggle(),
      onResetChrome: () => {
        ctx.lifecycle.quickCreate.reset();
        ctx.projectHeader.reset();
      },
    });

  root.classList.toggle("prood-shell-root--workspace", hasWorkspace);
  const main = el("main", {
    cls: hasWorkspace ? "prood-main prood-main--workspace" : "prood-main",
  });

  if (ctx.host.authState === "loading") {
    main.appendChild(loadingEl(t));
    root.append(buildNonWorkspaceHeader(), main);
    return;
  }

  if (ctx.host.authState === "unauthenticated") {
    if (ctx.host.loginFormMod) {
      if (!ctx.host.loginFormEl) {
        ctx.host.loginFormEl =
          new ctx.host.loginFormMod.ProodLoginFormElement();
      }
      ctx.host.loginFormEl.setI18n(ctx.host.i18n);
      main.appendChild(ctx.host.loginFormEl);
    } else {
      main.appendChild(loadingEl(t));
      void ctx.ensureLoginForm();
    }
    root.append(buildNonWorkspaceHeader(), main);
    return;
  }

  if (ctx.host.sessionProfile) {
    const user = ctx.host.sessionProfile.user;
    if (ctx.host.signOutError) {
      main.appendChild(
        el("p", {
          cls: "prood-auth-feedback",
          attrs: { role: "alert", "data-signout-error": true },
          text: ctx.host.signOutError,
        }),
      );
    }
    if (isConsent) {
      if (!ctx.host.consentViewMod) {
        main.appendChild(loadingEl(t));
        void ctx.host.ensureConsentView().then(() => ctx.render());
      } else {
        const signedQuery =
          typeof window !== "undefined" ? ctx.signedOAuthQuery() : undefined;
        if (signedQuery) {
          const { clientId } =
            ctx.host.consentViewMod.parseConsentQuery(signedQuery);
          if (clientId && ctx.host.consentClientFetchedFor !== clientId) {
            ctx.host.consentClientFetchedFor = clientId;
            void ctx.host.consentViewMod
              .fetchConsentClientName(clientId)
              .then((name) => {
                if (name) {
                  ctx.host.consentClientName = name;
                  ctx.render();
                }
              });
          }
        }
        main.appendChild(
          ctx.host.consentViewMod.renderConsentView({
            i18n: ctx.host.i18n,
            signedQuery: signedQuery ?? "",
            clientName: ctx.host.consentClientName,
            error: ctx.host.consentError,
            submitting: ctx.host.consentSubmitting,
            onApprove: () => void ctx.host.submitConsent(true),
            onDeny: () => void ctx.host.submitConsent(false),
          }),
        );
      }
      root.append(buildNonWorkspaceHeader(), main);
      return;
    }

    main.appendChild(
      el("p", {
        cls: "prood-identity-bar",
        text: t("auth.signedInAs", {
          name: user.displayName,
          email: user.email,
        }),
      }),
    );

    if (memberships.length === 0 || isInvite) {
      main.setAttribute("aria-label", t("aria.taskList"));
      if (ctx.emptyViewMod) {
        if (isInvite) {
          main.appendChild(
            ctx.emptyViewMod.renderAuthenticatedInviteRoute({
              i18n: ctx.host.i18n,
              userEmail: user.email,
              onLeave: () => void ctx.host.refreshSession(),
            }),
          );
        } else {
          main.append(
            ...ctx.emptyViewMod.renderEmptyWorkspaceView(ctx.host.i18n, {
              canCreateWorkspace: Boolean(user.isInstanceAdmin),
              onWorkspaceCreated: () => void ctx.host.refreshSession(),
            }),
          );
        }
      } else {
        main.appendChild(loadingEl(t));
        void ctx.ensureEmptyWorkspaceView();
      }
      ctx.projectViews.disposeAutomation();
      root.append(buildNonWorkspaceHeader(), main);
      return;
    }

    appendWorkspaceLayout(main, {
      i18n: ctx.host.i18n,
      user,
      workspaceId: ctx.activeWorkspaceId,
      workspaceRole: activeMembership?.role ?? null,
      project: activeProject,
      view: ctx.activeView,
      viewKey,
      liveNotice: ctx.liveNotice,
      prefs: ctx.prefs,
      data: ctx.data,
      lifecycle: ctx.lifecycle,
      tabs: ctx.tabs,
      header: ctx.projectHeader,
      workbench: ctx.workbenchHost,
      utilities: ctx.utilityHost,
      views: ctx.projectViews,
      getTaskFilters: () => ctx.taskFilters,
      setTaskFilters: (filters) => ctx.setTaskFilters(filters),
      openSettings: () => ctx.switchView("settings"),
      refreshWorkspace: (workspaceId, projectId) => {
        if (ctx.activeWorkspaceId !== workspaceId) return;
        if (projectId !== undefined && ctx.activeProjectId !== projectId) return;
        void ctx.loadWorkspaceData(workspaceId, true);
      },
      renderSidebar: () => ctx.sidebar.render(wsSelect),
    });
  }

  root.append(main);
  ctx.completionFeedback.sync();
  restoreState(ctx.activeView, ctx.activeProjectId);
}
