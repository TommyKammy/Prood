import type {
  ProjectDto,
  ProjectTemplateDto,
  UserFavoriteItemDto,
  WorkspaceSettingsDto,
} from "@prood/contracts";
import type {
  ProjectId,
  ProjectTemplateId,
  ProjectVisibility,
  TaskPublicId,
  UserFavoriteTargetType,
  WorkspaceId,
  WorkspaceRole,
} from "@prood/domain";
import { el } from "../dom.js";
import type { I18nInstance, MessageKey } from "../i18n/messages.js";
import { createNavIcon } from "../nav-icons.js";
import type { QuickKind } from "../quick-create.js";
import type { ShellView } from "../shell-views.js";
import type { ProodShellElement } from "../shell.js";
import type { MoveSidebarProjectRequest } from "@prood/contracts";
import {
  SIDEBAR_UTILITY_VIEWS,
  SIDEBAR_WORKBENCH_VIEWS,
  isProjectView,
} from "./routing.js";
import { loadingEl } from "./runtime-context.js";

export interface SidebarRenderInput {
  wsRole: WorkspaceRole | null;
  wsSelect: HTMLElement | null;
  sidebarMod: typeof import("../project-sidebar.js") | null;
  ensureSidebar: () => Promise<void>;
  activeWorkspaceId: WorkspaceId | null;
  activeProjectId: ProjectId | null;
  activeView: ShellView;
  projects: readonly ProjectDto[];
  sidebarProjects: ProjectDto[];
  favorites: UserFavoriteItemDto[];
  orderError: boolean;
  pendingDevRetry: boolean;
  newProjectOpen: boolean;
  newProjectName: string;
  newProjectVisibility: ProjectVisibility;
  newProjectEnableDev: boolean;
  newProjectPrefix: string;
  creatingProject: boolean;
  newProjectError: string;
  workspaceSettings: WorkspaceSettingsDto | null;
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  mobile: boolean | undefined;
  unreadInboxCount: number | null;
  archivedProjects: ProjectDto[];
  showArchivedProjects: boolean;
  restoringProject: boolean;
  restoreProjectError: string;
  projectTemplates: ProjectTemplateDto[];
  newProjectTemplateId: ProjectTemplateId | "";
  newProjectBaseDate: string;
  createThemeToggle: (variant: "text" | "icon") => HTMLButtonElement;
  onMoveProject: (move: MoveSidebarProjectRequest) => void;
  onQuickCreate: (kind: QuickKind) => void;
  onSelectView: (view: ShellView) => void;
  onOpenSearch: () => void;
  onOpenInvite: () => void;
  onSignOut: () => void;
  onToggleNewProject: (fromMenu?: boolean) => void;
  onSelectProject: (projectId: ProjectId) => void;
  onNewProjectSubmit: () => void;
  onCancelNewProject: () => void;
  onNameChange: (name: string) => void;
  onVisibilityChange: (visibility: ProjectVisibility) => void;
  onDevToggle: (enabled: boolean) => void;
  onPrefixChange: (prefix: string) => void;
  onToggleSidebar: () => void;
  onSidebarWidthChange: (width: number) => void;
  onSidebarWidthCommit: (width: number) => void;
  onToggleFavorite: (
    targetType: UserFavoriteTargetType,
    targetId: ProjectId | TaskPublicId,
    currentlyFavorited: boolean,
  ) => void;
  onOpenFavorite: (item: UserFavoriteItemDto) => void;
  onToggleArchivedProjects: () => void;
  onRestoreArchivedProject: (projectId: ProjectId) => void;
  onProjectTemplateChange: (tplId: ProjectTemplateId | "") => void;
  onNewProjectBaseDateChange: (baseDate: string) => void;
}

export interface ShortcutsDialogDeps {
  host: ProodShellElement;
  isSpecialRoute: () => boolean;
  getActiveWorkspaceId: () => WorkspaceId | null;
}

/**
 * Renders shared workspace shell chrome: workspace selector, non-workspace header,
 * sidebar (loading stub + full sidebar), and keyboard shortcuts dialog.
 */
export class ShellChromeRenderer {
  private shortcutsDialogEl: HTMLDialogElement | null = null;
  private shortcutsBackdropPointerDown = false;

  buildWorkspaceSelect(
    host: ProodShellElement,
    activeWorkspaceId: WorkspaceId | null,
    onSelectWorkspace: (workspaceId: WorkspaceId) => void,
  ): HTMLSelectElement {
    const t = host.i18n.t;
    const memberships = host.sessionProfile?.memberships ?? [];
    const activeMembership =
      memberships.find((m) => m.workspaceId === activeWorkspaceId) ?? null;
    const isMultiWorkspace = memberships.length > 1;
    const workspaceNameCounts = new Map<string, number>();
    for (const membership of memberships) {
      workspaceNameCounts.set(
        membership.workspaceName,
        (workspaceNameCounts.get(membership.workspaceName) ?? 0) + 1,
      );
    }
    return el(
      "select",
      {
        cls: "prood-ws-heading-select",
        attrs: {
          "aria-label": t("aria.workspaceSelect"),
          "data-workspace-select": true,
          "data-ws-multi": String(isMultiWorkspace),
          title: isMultiWorkspace
            ? t("aria.workspaceSelect")
            : (activeMembership?.workspaceName ?? t("app.name")),
        },
        on: {
          change: (event) =>
            onSelectWorkspace(
              (event.target as HTMLSelectElement).value as WorkspaceId,
            ),
        },
      },
      ...memberships.map((membership) => {
        const hasDuplicateName =
          (workspaceNameCounts.get(membership.workspaceName) ?? 0) > 1;
        return el("option", {
          val: membership.workspaceId,
          selected: membership.workspaceId === activeWorkspaceId,
          text: hasDuplicateName
            ? `${membership.workspaceName} (${membership.workspaceSlug})`
            : membership.workspaceName,
        });
      }),
    );
  }

  buildNonWorkspaceHeader(options: {
    host: ProodShellElement;
    hasSession: boolean;
    onSignOut: () => void;
    createThemeToggle: (variant: "text" | "icon") => HTMLButtonElement;
    createLocaleToggle: () => HTMLButtonElement;
    onResetChrome: () => void;
  }): HTMLElement {
    const { host, hasSession } = options;
    const t = host.i18n.t;
    options.onResetChrome();
    const nav = el("nav", {
      cls: "prood-nav",
      attrs: { "aria-label": t("aria.mainNavigation") },
    });
    const actions = el(
      "div",
      { cls: "prood-actions" },
      hasSession
        ? el("button", {
            cls: "prood-btn-secondary",
            disabled: host.signingOut,
            text: host.signingOut
              ? t("auth.signingOut")
              : t("auth.signOutButton"),
            on: { click: options.onSignOut },
          })
        : null,
      options.createThemeToggle("text"),
      options.createLocaleToggle(),
    );
    return el(
      "header",
      { cls: "prood-header" },
      el(
        "div",
        { cls: "prood-brand-group" },
        el("div", { cls: "prood-brand", text: t("app.name") }),
      ),
      nav,
      actions,
    );
  }

  renderSidebar(host: ProodShellElement, input: SidebarRenderInput): HTMLElement {
    const i18n: I18nInstance = host.i18n;
    const t = i18n.t;
    const user = host.sessionProfile?.user;
    const memberships = host.sessionProfile?.memberships ?? [];
    const activeMembership =
      memberships.find((m) => m.workspaceId === input.activeWorkspaceId) ?? null;
    const workspaceName = activeMembership?.workspaceName ?? t("app.name");
    const hasMultipleWorkspaces = memberships.length > 1;
    const activeProjectListNav = Boolean(
      input.activeProjectId && !isProjectView(input.activeView),
    );
    if (!input.sidebarMod) {
      void input.ensureSidebar();
      return el(
        "aside",
        {
          cls: "prood-sidebar",
          attrs: {
            "aria-label": t("aria.projectList"),
            "data-sidebar-width": input.sidebarWidth,
            "data-sidebar-collapsed": String(input.sidebarCollapsed),
          },
        },
        el(
          "div",
          { cls: "prood-sidebar-head" },
          input.wsSelect
            ? el(
                "div",
                {
                  cls: hasMultipleWorkspaces
                    ? "prood-sidebar-ws-heading is-multi"
                    : "prood-sidebar-ws-heading",
                },
                el("span", {
                  cls: "prood-ws-monogram",
                  attrs: { "aria-hidden": "true" },
                  text: workspaceName.trim().slice(0, 1).toUpperCase(),
                }),
                el(
                  "div",
                  { cls: "prood-ws-select-wrap" },
                  input.wsSelect,
                  hasMultipleWorkspaces ? createNavIcon("chevron-down", 13) : null,
                ),
              )
            : el("span", { cls: "prood-brand prood-sidebar-brand", text: t("app.name") }),
        ),
        el(
          "div",
          { cls: "prood-sidebar-body" },
          el(
            "nav",
            { cls: "prood-sidebar-nav" },
            ...SIDEBAR_WORKBENCH_VIEWS.map((view) =>
              el("button", {
                type: "button",
                cls:
                  input.activeView === view
                    ? "prood-sidebar-nav-btn is-active"
                    : "prood-sidebar-nav-btn",
                attrs: {
                  "data-nav-view": view,
                  ...(input.activeView === view ? { "aria-current": "page" } : {}),
                },
                text: t(`nav.${view}`),
                on: { click: () => input.onSelectView(view) },
              }),
            ),
          ),
          activeProjectListNav && input.activeProjectId
            ? el("button", {
                type: "button",
                cls: "prood-project-btn is-active",
                attrs: {
                  "data-project-id": input.activeProjectId,
                  "data-nav-view": "list",
                },
                text:
                  input.projects.find((p) => p.id === input.activeProjectId)?.name ??
                  t("nav.list"),
                on: {
                  click: () => {
                    if (input.activeProjectId) {
                      input.onSelectProject(input.activeProjectId);
                    }
                  },
                },
              })
            : null,
          loadingEl(t),
        ),
        el(
          "div",
          { cls: "prood-sidebar-footer", attrs: { "data-sidebar-footer": true } },
          el(
            "div",
            { cls: "prood-sidebar-utility-row" },
            ...SIDEBAR_UTILITY_VIEWS.map((view) =>
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                attrs: {
                  "data-nav-view": view,
                  ...(input.activeView === view ? { "aria-current": "page" } : {}),
                },
                text: t(`nav.${view}`),
                on: { click: () => input.onSelectView(view) },
              }),
            ),
            input.wsRole === "admin"
              ? el("button", {
                  type: "button",
                  cls: "prood-btn-secondary prood-btn-compact",
                  attrs: { "data-open-invite-modal": true },
                  text: t("sidebar.inviteMember"),
                  on: { click: () => input.onOpenInvite() },
                })
              : null,
            input.createThemeToggle("icon"),
          ),
        ),
      );
    }
    return input.sidebarMod.renderProjectSidebar({
      i18n,
      role: input.wsRole,
      projects: input.sidebarProjects,
      onMoveProject: input.onMoveProject,
      orderError: input.orderError ? t("sidebar.orderError") : "",
      onQuickCreate: input.onQuickCreate,
      activeProjectId: input.activeProjectId,
      activeProjectListNav,
      pendingDevRetry: input.pendingDevRetry,
      newProjectOpen: input.newProjectOpen,
      newProjectName: input.newProjectName,
      newProjectVisibility: input.newProjectVisibility,
      newProjectEnableDev: input.newProjectEnableDev,
      newProjectPrefix: input.newProjectPrefix,
      creatingProject: input.creatingProject,
      newProjectError: input.newProjectError,
      workspaceDevEnabled: Boolean(input.workspaceSettings?.devProjectsEnabled),
      sidebarWidth: input.sidebarWidth,
      sidebarCollapsed: input.sidebarCollapsed,
      mobile: input.mobile,
      workspaceSelect: input.wsSelect,
      workspaceName,
      hasMultipleWorkspaces,
      themeToggle: input.createThemeToggle("icon"),
      unreadInboxCount: input.unreadInboxCount,
      activeView: input.activeView,
      userDisplayName: user?.displayName,
      userEmail: user?.email,
      signingOut: host.signingOut,
      onSelectView: input.onSelectView,
      onOpenSearch: input.onOpenSearch,
      onOpenInvite: input.onOpenInvite,
      onSignOut: input.onSignOut,
      onToggleNewProject: input.onToggleNewProject,
      onSelectProject: input.onSelectProject,
      onNewProjectSubmit: input.onNewProjectSubmit,
      onCancelNewProject: input.onCancelNewProject,
      onNameChange: input.onNameChange,
      onVisibilityChange: input.onVisibilityChange,
      onDevToggle: input.onDevToggle,
      onPrefixChange: input.onPrefixChange,
      onToggleSidebar: input.onToggleSidebar,
      onSidebarWidthChange: input.onSidebarWidthChange,
      onSidebarWidthCommit: input.onSidebarWidthCommit,
      favorites: input.favorites,
      sectionScope:
        user && input.activeWorkspaceId
          ? `${user.id}:${input.activeWorkspaceId}`
          : undefined,
      archivedProjects: input.archivedProjects,
      showArchivedProjects: input.showArchivedProjects,
      onToggleFavorite: input.onToggleFavorite,
      onOpenFavorite: input.onOpenFavorite,
      onToggleArchivedProjects: input.onToggleArchivedProjects,
      onRestoreArchivedProject: input.onRestoreArchivedProject,
      restoringProject: input.restoringProject,
      restoreProjectError: input.restoreProjectError,
      projectTemplates: input.projectTemplates,
      selectedProjectTemplateId: input.newProjectTemplateId,
      onProjectTemplateChange: input.onProjectTemplateChange,
      newProjectBaseDate: input.newProjectBaseDate,
      onNewProjectBaseDateChange: input.onNewProjectBaseDateChange,
    });
  }

  closeShortcutsDialog(): void {
    if (this.shortcutsDialogEl?.open) {
      this.shortcutsDialogEl.close();
    }
  }

  removeShortcutsDialog(): void {
    this.closeShortcutsDialog();
    this.shortcutsDialogEl?.remove();
    this.shortcutsDialogEl = null;
  }

  openShortcutsDialog(deps: ShortcutsDialogDeps): void {
    const { host } = deps;
    if (
      typeof document === "undefined" ||
      host.authState !== "authenticated" ||
      deps.isSpecialRoute() ||
      !deps.getActiveWorkspaceId()
    ) {
      return;
    }
    const t = host.i18n.t;
    if (!this.shortcutsDialogEl) {
      const dialog = document.createElement("dialog");
      dialog.className = "prood-shortcuts-dialog";
      dialog.setAttribute("closedby", "any");
      dialog.setAttribute("data-shortcuts-dialog", "true");
      dialog.addEventListener("pointerdown", (event) => {
        this.shortcutsBackdropPointerDown = event.target === dialog;
      });
      dialog.addEventListener("click", (event) => {
        if (this.shortcutsBackdropPointerDown && event.target === dialog) {
          dialog.close();
        }
        this.shortcutsBackdropPointerDown = false;
      });
      this.shortcutsDialogEl = dialog;
      host.appendChild(dialog);
    }
    const dialog = this.shortcutsDialogEl;
    if (dialog.parentNode !== host) {
      host.appendChild(dialog);
    }
    dialog.setAttribute("aria-label", t("shortcuts.title"));
    const rows: Array<[string, MessageKey]> = [
      ["/ / ⌘K", "shortcuts.search"],
      ["L", "shortcuts.list"],
      ["B", "shortcuts.board"],
      ["D", "shortcuts.dashboard"],
      ["J / K", "shortcuts.moveSelection"],
      ["Space / Tab + Enter", "shortcuts.openTask"],
      ["Enter / Shift + Enter", "shortcuts.insertRow"],
      ["Tab + S", "taskPane.addSubtask"],
      ["Tab + N", "sections.add"],
      ["Shift + ↑ / ↓", "shortcuts.selectRows"],
      ["⌘ / Ctrl + Enter", "bulk.complete"],
      ["Esc", "shortcuts.closePane"],
      ["?", "shortcuts.help"],
    ];
    dialog.replaceChildren(
      el(
        "header",
        { cls: "prood-shortcuts-head" },
        el("h2", { cls: "prood-view-subtitle", text: t("shortcuts.title") }),
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          attrs: { "data-shortcuts-close": true },
          text: t("shortcuts.close"),
          on: { click: () => dialog.close() },
        }),
      ),
      el(
        "dl",
        { cls: "prood-shortcuts-list" },
        ...rows.flatMap(([kbd, labelKey]) => [
          el("dt", {}, el("kbd", { cls: "prood-kbd", text: kbd })),
          el("dd", { text: t(labelKey) }),
        ]),
      ),
    );
    dialog.returnValue = "";
    if (!dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    }
  }
}
