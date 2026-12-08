import type {
  ProjectDto,
  UserFavoriteItemDto,
  UserRecentItemDto,
} from "@prood/contracts";
import type {
  ProjectId,
  ProjectVisibility,
  TaskPublicId,
  UserFavoriteTargetType,
  WorkspaceRole,
} from "@prood/domain";
import { clampSidebarWidth } from "@prood/domain";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";
import {
  renderNewProjectForm,
  type NewProjectFormOptions,
} from "./project-form.js";
import type { ShellView } from "./shell-views.js";

export const SIDEBAR_WORKBENCH_VIEWS: readonly ShellView[] = [
  "home",
  "my-tasks",
  "inbox",
  "trash",
  "portfolios",
];

export const SIDEBAR_UTILITY_VIEWS: readonly ShellView[] = [
  "audit",
  "settings",
];

export interface ProjectSidebarOptions {
  i18n: I18nInstance;
  role: WorkspaceRole | null;
  projects: ProjectDto[];
  activeProjectId: ProjectId | null;
  pendingDevRetry: boolean;
  newProjectOpen: boolean;
  newProjectName: string;
  newProjectVisibility: ProjectVisibility;
  newProjectEnableDev: boolean;
  newProjectPrefix: string;
  creatingProject: boolean;
  newProjectError: string;
  workspaceDevEnabled: boolean;
  sidebarWidth?: number;
  sidebarCollapsed?: boolean;
  themeToggle?: HTMLElement | null;
  localeToggle?: HTMLElement | null;
  activeView?: ShellView;
  userDisplayName?: string;
  userEmail?: string;
  signingOut?: boolean;
  onSelectView?: (view: ShellView) => void;
  onOpenInvite?: () => void;
  onSignOut?: () => void;
  onToggleNewProject: () => void;
  onSelectProject: (projectId: ProjectId) => void;
  onNewProjectSubmit: () => void;
  onCancelNewProject: () => void;
  onNameChange: NewProjectFormOptions["onNameChange"];
  onVisibilityChange: NewProjectFormOptions["onVisibilityChange"];
  onDevToggle: NewProjectFormOptions["onDevToggle"];
  onPrefixChange: NewProjectFormOptions["onPrefixChange"];
  onToggleSidebar?: () => void;
  onSidebarWidthChange?: (width: number) => void;
  onSidebarWidthCommit?: (width: number) => void;
  favorites?: UserFavoriteItemDto[];
  recents?: UserRecentItemDto[];
  archivedProjects?: ProjectDto[];
  showArchivedProjects?: boolean;
  onToggleFavorite?: (
    targetType: UserFavoriteTargetType,
    targetId: ProjectId | TaskPublicId,
    currentlyFavorited: boolean,
  ) => void;
  onOpenFavorite?: (item: UserFavoriteItemDto) => void;
  onOpenRecent?: (item: UserRecentItemDto) => void;
  onToggleArchivedProjects?: () => void;
  onRestoreArchivedProject?: (projectId: ProjectId) => void;
  restoringProject?: boolean;
  restoreProjectError?: string;
  projectTemplates?: import("@prood/contracts").ProjectTemplateDto[];
  selectedProjectTemplateId?: import("@prood/domain").ProjectTemplateId | "";
  onProjectTemplateChange?: NewProjectFormOptions["onTemplateChange"];
}

/**
 * Project list + resize/collapse controls + display toggles. Loaded as part of
 * the lazy view chunk so none of its markup enters the eager shell bundle.
 */
export function renderProjectSidebar(
  opts: ProjectSidebarOptions,
): HTMLElement {
  const { t } = opts.i18n;
  const collapsed = opts.sidebarCollapsed === true;
  let width = clampSidebarWidth(opts.sidebarWidth ?? 240);

  const toggle = el("button", {
    type: "button",
    cls: "prood-btn-secondary prood-btn-compact prood-sidebar-toggle",
    attrs: {
      "data-sidebar-toggle": true,
      "aria-expanded": String(!collapsed),
      "aria-controls": "prood-sidebar-body",
      "aria-label": collapsed ? t("sidebar.expand") : t("sidebar.collapse"),
      title: collapsed ? t("sidebar.expand") : t("sidebar.collapse"),
    },
    text: collapsed ? "»" : "«",
    on: { click: () => opts.onToggleSidebar?.() },
  });

  const body = el("div", {
    id: "prood-sidebar-body",
    cls: "prood-sidebar-body",
  });

  if (opts.onSelectView) {
    body.appendChild(
      el(
        "nav",
        {
          cls: "prood-sidebar-nav",
          attrs: {
            "data-sidebar-workbench-nav": true,
            "aria-label": t("sidebar.workspaceNav"),
          },
        },
        el("span", {
          cls: "prood-sidebar-section-label",
          text: t("sidebar.workspaceNav"),
        }),
        ...SIDEBAR_WORKBENCH_VIEWS.map((view) => {
          const isActive = opts.activeView === view;
          return el("button", {
            type: "button",
            cls: isActive
              ? "prood-sidebar-nav-btn is-active"
              : "prood-sidebar-nav-btn",
            attrs: {
              "data-nav-view": view,
              ...(isActive ? { "aria-current": "page" } : {}),
            },
            text: t(`nav.${view}`),
            on: { click: () => opts.onSelectView?.(view) },
          });
        }),
      ),
    );
  }

  if (opts.newProjectOpen && opts.role && opts.role !== "viewer") {
    body.appendChild(
      renderNewProjectForm({
        i18n: opts.i18n,
        name: opts.newProjectName,
        visibility: opts.newProjectVisibility,
        enableDev: opts.newProjectEnableDev,
        prefix: opts.newProjectPrefix,
        creating: opts.creatingProject,
        error: opts.newProjectError,
        pendingDevRetry: opts.pendingDevRetry,
        showDevOptions: opts.workspaceDevEnabled || opts.pendingDevRetry,
        projectTemplates: opts.projectTemplates,
        selectedTemplateId: opts.selectedProjectTemplateId,
        onTemplateChange: opts.onProjectTemplateChange,
        onNameChange: opts.onNameChange,
        onVisibilityChange: opts.onVisibilityChange,
        onDevToggle: opts.onDevToggle,
        onPrefixChange: opts.onPrefixChange,
        onSubmit: opts.onNewProjectSubmit,
        onCancel: opts.onCancelNewProject,
      }),
    );
  }

  if (opts.favorites && opts.favorites.length > 0 && opts.onOpenFavorite) {
    body.appendChild(
      el(
        "div",
        {
          cls: "prood-sidebar-subsection",
          attrs: { "data-sidebar-favorites": true },
        },
        el("span", {
          cls: "prood-sidebar-section-label",
          text: t("sidebar.favorites"),
        }),
        el(
          "ul",
          { cls: "prood-project-list" },
          ...opts.favorites.map((fav) =>
            el(
              "li",
              { cls: "prood-project-row" },
              el(
                "button",
                {
                  type: "button",
                  cls: "prood-project-btn",
                  attrs: {
                    "data-favorite-item": fav.targetId,
                    "data-favorite-type": fav.targetType,
                  },
                  on: { click: () => opts.onOpenFavorite?.(fav) },
                },
                fav.color
                  ? el("span", {
                      cls: "prood-project-color-dot",
                      attrs: {
                        "data-project-color": fav.color,
                        "aria-hidden": "true",
                      },
                    })
                  : null,
                el("span", {
                  cls: "prood-project-name",
                  text: fav.issueKey
                    ? `${fav.issueKey} ${fav.title}`
                    : fav.title,
                }),
              ),
            ),
          ),
        ),
      ),
    );
  }

  if (opts.recents && opts.recents.length > 0 && opts.onOpenRecent) {
    body.appendChild(
      el(
        "div",
        {
          cls: "prood-sidebar-subsection",
          attrs: { "data-sidebar-recents": true },
        },
        el("span", {
          cls: "prood-sidebar-section-label",
          text: t("sidebar.recents"),
        }),
        el(
          "ul",
          { cls: "prood-project-list" },
          ...opts.recents.map((rec) =>
            el(
              "li",
              { cls: "prood-project-row" },
              el(
                "button",
                {
                  type: "button",
                  cls: "prood-project-btn",
                  attrs: {
                    "data-recent-item": rec.targetId,
                    "data-recent-type": rec.targetType,
                  },
                  on: { click: () => opts.onOpenRecent?.(rec) },
                },
                rec.color
                  ? el("span", {
                      cls: "prood-project-color-dot",
                      attrs: {
                        "data-project-color": rec.color,
                        "aria-hidden": "true",
                      },
                    })
                  : null,
                el("span", {
                  cls: "prood-project-name",
                  text: rec.issueKey
                    ? `${rec.issueKey} ${rec.title}`
                    : rec.title,
                }),
              ),
            ),
          ),
        ),
      ),
    );
  }

  const favoriteProjectIds = new Set(
    (opts.favorites ?? [])
      .filter((f) => f.targetType === "project")
      .map((f) => f.targetId),
  );

  if (opts.projects.length === 0) {
    body.appendChild(
      el("p", { cls: "prood-count", text: t("project.empty") }),
    );
  } else {
    body.appendChild(
      el(
        "ul",
        { cls: "prood-project-list" },
        ...opts.projects.map((proj) => {
          const isSelected = proj.id === opts.activeProjectId;
          const isFavorited = favoriteProjectIds.has(proj.id);
          return el(
            "li",
            { cls: "prood-project-row" },
            el(
              "button",
              {
                type: "button",
                cls: isSelected
                  ? "prood-project-btn is-active"
                  : "prood-project-btn",
                attrs: {
                  "data-project-id": proj.id,
                  ...(isSelected ? { "aria-current": "true" } : {}),
                },
                on: { click: () => opts.onSelectProject(proj.id) },
              },
              proj.color
                ? el("span", {
                    cls: "prood-project-color-dot",
                    attrs: {
                      "data-project-color": proj.color,
                      "aria-hidden": "true",
                    },
                  })
                : null,
              proj.icon
                ? el("span", {
                    cls: "prood-project-icon",
                    attrs: {
                      "aria-hidden": "true",
                      "data-project-icon": proj.id,
                    },
                    text: proj.icon,
                  })
                : null,
              el("span", { cls: "prood-project-name", text: proj.name }),
              el("span", {
                cls: "prood-project-meta",
                text: proj.devSettings
                  ? proj.devSettings.prefix
                  : proj.projectStatus
                    ? t(`project.status.${proj.projectStatus}`)
                    : t(
                        proj.kind === "development"
                          ? "project.kind.development"
                          : "project.kind.general",
                      ),
              }),
            ),
            opts.onToggleFavorite
              ? el("button", {
                  type: "button",
                  cls: isFavorited
                    ? "prood-icon-btn prood-favorite-btn is-favorited"
                    : "prood-icon-btn prood-favorite-btn",
                  attrs: {
                    "data-project-favorite-toggle": proj.id,
                    "aria-pressed": String(isFavorited),
                    "aria-label": t(
                      isFavorited
                        ? "sidebar.favoriteRemove"
                        : "sidebar.favoriteAdd",
                      { name: proj.name },
                    ),
                    title: t(
                      isFavorited
                        ? "sidebar.favoriteRemove"
                        : "sidebar.favoriteAdd",
                      { name: proj.name },
                    ),
                  },
                  text: isFavorited ? "★" : "☆",
                  on: {
                    click: (e) => {
                      e.stopPropagation();
                      opts.onToggleFavorite?.("project", proj.id, isFavorited);
                    },
                  },
                })
              : null,
          );
        }),
      ),
    );
  }

  if (opts.onToggleArchivedProjects) {
    const showArchived = opts.showArchivedProjects === true;
    const archivedList = opts.archivedProjects ?? [];
    body.appendChild(
      el(
        "div",
        { cls: "prood-sidebar-subsection" },
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          attrs: {
            "data-toggle-archived-projects": true,
            "aria-expanded": String(showArchived),
          },
          text: showArchived
            ? t("sidebar.hideArchived")
            : t("sidebar.archivedProjects"),
          on: { click: () => opts.onToggleArchivedProjects?.() },
        }),
        showArchived
          ? opts.restoreProjectError
            ? el("p", {
                cls: "prood-auth-feedback",
                attrs: {
                  role: "alert",
                  "data-restore-project-error": true,
                },
                text: opts.restoreProjectError,
              })
            : null
          : null,
        showArchived
          ? archivedList.length === 0
            ? el("p", { cls: "prood-count", text: t("project.empty") })
            : el(
                "ul",
                {
                  cls: "prood-project-list",
                  attrs: { "data-archived-project-list": true },
                },
                ...archivedList.map((proj) => {
                  const canRestore =
                    opts.role === "admin" || proj.myRole === "admin";
                  return el(
                    "li",
                    {
                      cls: "prood-project-row",
                      attrs: { "data-archived-project-id": proj.id },
                    },
                    el("span", { cls: "prood-project-name", text: proj.name }),
                    canRestore && opts.onRestoreArchivedProject
                      ? el("button", {
                          type: "button",
                          cls: "prood-btn-secondary prood-btn-compact",
                          disabled: opts.restoringProject === true,
                          attrs: { "data-restore-project": proj.id },
                          text: t("sidebar.restoreProject"),
                          on: {
                            click: () =>
                              opts.onRestoreArchivedProject?.(proj.id),
                          },
                        })
                      : null,
                  );
                }),
              )
          : null,
      ),
    );
  }

  const hasFooterControls = Boolean(
    opts.themeToggle ||
      opts.localeToggle ||
      opts.onSelectView ||
      (opts.role === "admin" && opts.onOpenInvite) ||
      opts.onSignOut ||
      opts.userDisplayName ||
      opts.userEmail,
  );
  const footer = hasFooterControls
    ? el(
        "div",
        {
          cls: "prood-sidebar-footer",
          attrs: { "data-sidebar-footer": true },
        },
        opts.onSelectView
          ? el(
              "div",
              {
                cls: "prood-sidebar-utility-row",
                attrs: { "aria-label": t("sidebar.utilities") },
              },
              ...SIDEBAR_UTILITY_VIEWS.map((view) => {
                const isActive = opts.activeView === view;
                return el("button", {
                  type: "button",
                  cls: isActive
                    ? "prood-btn-secondary prood-btn-compact is-active"
                    : "prood-btn-secondary prood-btn-compact",
                  attrs: {
                    "data-nav-view": view,
                    ...(isActive ? { "aria-current": "page" } : {}),
                  },
                  text: t(`nav.${view}`),
                  on: { click: () => opts.onSelectView?.(view) },
                });
              }),
              opts.role === "admin" && opts.onOpenInvite
                ? el("button", {
                    type: "button",
                    cls: "prood-btn-secondary prood-btn-compact",
                    attrs: { "data-open-invite-modal": true },
                    text: t("sidebar.inviteMember"),
                    on: { click: () => opts.onOpenInvite?.() },
                  })
                : null,
            )
          : null,
        opts.themeToggle || opts.localeToggle
          ? el(
              "div",
              { cls: "prood-sidebar-utility-row" },
              opts.themeToggle ?? null,
              opts.localeToggle ?? null,
            )
          : null,
        opts.userDisplayName || opts.userEmail || opts.onSignOut
          ? el(
              "div",
              { cls: "prood-sidebar-account" },
              opts.userDisplayName
                ? el("strong", { text: opts.userDisplayName })
                : null,
              opts.userEmail
                ? el("span", {
                    cls: "prood-sidebar-account-email",
                    text: opts.userEmail,
                  })
                : null,
              opts.onSignOut
                ? el("button", {
                    type: "button",
                    cls: "prood-btn-secondary prood-btn-compact prood-btn-full",
                    disabled: opts.signingOut,
                    attrs: { "data-sidebar-signout": true },
                    text: opts.signingOut
                      ? t("auth.signingOut")
                      : t("auth.signOutButton"),
                    on: { click: () => opts.onSignOut?.() },
                  })
                : null,
            )
          : null,
      )
    : null;

  const aside = el(
    "aside",
    {
      cls: collapsed ? "prood-sidebar is-collapsed" : "prood-sidebar",
      attrs: {
        "aria-label": t("aria.projectList"),
        "data-sidebar-width": width,
        "data-sidebar-collapsed": String(collapsed),
      },
    },
    el(
      "div",
      { cls: "prood-sidebar-head" },
      el("h2", { cls: "prood-section-heading", text: t("nav.projects") }),
      opts.role && opts.role !== "viewer" && !collapsed
        ? el("button", {
            cls: "prood-btn-secondary prood-btn-compact",
            attrs: { "data-toggle-new-project": true },
            text: t("action.newProject"),
            on: { click: opts.onToggleNewProject },
          })
        : null,
      toggle,
    ),
    body,
    footer,
  );

  if (!collapsed) {
    const handle = el("div", {
      cls: "prood-sidebar-resize-handle",
      attrs: {
        role: "separator",
        tabindex: "0",
        "aria-orientation": "vertical",
        "aria-valuemin": 180,
        "aria-valuemax": 420,
        "aria-valuenow": width,
        "aria-label": t("sidebar.resize"),
        title: t("sidebar.resizeHint"),
        "data-sidebar-resize-handle": true,
      },
    });

    const apply = (next: number): number => {
      width = clampSidebarWidth(next);
      aside.setAttribute("data-sidebar-width", String(width));
      handle.setAttribute("aria-valuenow", String(width));
      opts.onSidebarWidthChange?.(width);
      return width;
    };

    handle.addEventListener("keydown", (event) => {
      const keydown = event as KeyboardEvent;
      if (keydown.isComposing || keydown.keyCode === 229) return;
      let next: number | null = null;
      if (keydown.key === "ArrowLeft") next = width - 16;
      else if (keydown.key === "ArrowRight") next = width + 16;
      else if (keydown.key === "Home") next = 180;
      else if (keydown.key === "End") next = 420;
      else if (keydown.key === "Enter") next = 240;
      if (next === null) return;
      event.preventDefault();
      const applied = apply(next);
      opts.onSidebarWidthCommit?.(applied);
    });

    let dragStartX = 0;
    let dragStartWidth = width;
    let pointerId: number | null = null;
    const detachWindowListeners = () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", finish);
        window.removeEventListener("pointercancel", finish);
      }
    };
    const finish = () => {
      if (pointerId === null) return;
      pointerId = null;
      detachWindowListeners();
      opts.onSidebarWidthCommit?.(width);
    };
    const onMove = (event: Event) => {
      if (pointerId === null) return;
      const clientX = Number((event as PointerEvent).clientX ?? 0);
      event.preventDefault();
      apply(dragStartWidth + (clientX - dragStartX));
    };
    handle.addEventListener("pointerdown", (event) => {
      const pointer = event as PointerEvent;
      if (pointer.button !== undefined && pointer.button !== 0) return;
      pointerId = pointer.pointerId ?? 0;
      dragStartX = Number(pointer.clientX ?? 0);
      dragStartWidth = width;
      event.preventDefault();
      try {
        handle.setPointerCapture?.(pointer.pointerId);
      } catch {
        // Pointer capture is optional; window listeners still track the drag.
      }
      if (typeof window !== "undefined") {
        detachWindowListeners();
        window.addEventListener("pointermove", onMove, { passive: false });
        window.addEventListener("pointerup", finish);
        window.addEventListener("pointercancel", finish);
      }
    });
    handle.addEventListener("lostpointercapture", finish);

    aside.appendChild(handle);
  }

  return aside;
}
