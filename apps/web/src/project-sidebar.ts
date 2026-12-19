import type {
  ProjectDto,
  UserFavoriteItemDto,
  MoveSidebarProjectRequest,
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
  renderNewProjectDialog,
  type NewProjectFormOptions,
} from "./project-form.js";
import type { ShellView } from "./shell-views.js";
import { createNavIcon, type NavIconName } from "./nav-icons.js";
import { projectMark } from "./project-mark.js";
import { bindSidebarPopover, renderSidebarFooter } from "./sidebar-footer.js";
import { isSidebarSectionClosed, setSidebarSectionClosed } from "./preferences-api.js";
import { bindProjectOrder } from "./sidebar-order.js";
import { renderCreateMenu, type QuickKind } from "./quick-create.js";
import { SIDEBAR_WORKBENCH_VIEWS } from "./workspace/routing.js";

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
  mobile?: boolean;
  workspaceSelect?: HTMLElement | null;
  workspaceName?: string;
  hasMultipleWorkspaces?: boolean;
  activeProjectListNav?: boolean;
  themeToggle?: HTMLElement | null;
  localeToggle?: HTMLElement | null;
  unreadInboxCount?: number | null;
  activeView?: ShellView;
  userDisplayName?: string;
  userEmail?: string;
  signingOut?: boolean;
  onSelectView?: (view: ShellView) => void;
  onOpenSearch?: () => void;
  onOpenInvite?: () => void;
  onSignOut?: () => void;
  onToggleNewProject: (fromMenu?: boolean) => void;
  onQuickCreate?: (kind: QuickKind) => void;
  onMoveProject?: (request: MoveSidebarProjectRequest) => void;
  orderError?: string;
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
  sectionScope?: string;
  archivedProjects?: ProjectDto[];
  showArchivedProjects?: boolean;
  onToggleFavorite?: (
    targetType: UserFavoriteTargetType,
    targetId: ProjectId | TaskPublicId,
    currentlyFavorited: boolean,
  ) => void;
  onOpenFavorite?: (item: UserFavoriteItemDto) => void;
  onToggleArchivedProjects?: () => void;
  onRestoreArchivedProject?: (projectId: ProjectId) => void;
  restoringProject?: boolean;
  restoreProjectError?: string;
  projectTemplates?: import("@prood/contracts").ProjectTemplateDto[];
  selectedProjectTemplateId?: import("@prood/domain").ProjectTemplateId | "";
  onProjectTemplateChange?: NewProjectFormOptions["onTemplateChange"];
  newProjectBaseDate?: string;
  onNewProjectBaseDateChange?: NewProjectFormOptions["onBaseDateChange"];
}

type Section = "projects" | "favorites" | "tasks";

function sidebarSection(
  opts: ProjectSidebarOptions,
  section: Section,
  title: string,
  content: HTMLElement,
  action?: HTMLElement | null,
): HTMLElement {
  const key = opts.sectionScope && `${opts.sectionScope}:${section}`;
  content.id = `prood-sidebar-${section}`;
  const heading = el("h2", { cls: "prood-section-heading" });
  if (section !== "tasks" && opts.onMoveProject) {
    bindProjectOrder(content, section, opts.i18n.t("sidebar.orderHint"), opts.onMoveProject);
  }
  if (opts.sidebarCollapsed) {
    heading.textContent = title;
  } else {
    content.hidden = !!key && isSidebarSectionClosed(key);
    const button = el(
      "button",
      {
        cls: "prood-sidebar-disclosure",
        attrs: {
          "data-sidebar-section-toggle": section,
          "aria-expanded": String(!content.hidden),
          "aria-controls": content.id,
        },
        on: {
          click: () => {
            content.hidden = !content.hidden;
            button.setAttribute("aria-expanded", String(!content.hidden));
            if (key) setSidebarSectionClosed(key, content.hidden);
          },
        },
      },
      createNavIcon("chevron-down", 13),
      title,
    );
    heading.append(button);
  }
  return el(
    "section",
    {
      cls: "prood-sidebar-subsection",
      attrs: {
        "data-sidebar-favorites": section === "favorites",
        "data-sidebar-task-favorites": section === "tasks",
      },
    },
    el("div", { cls: "prood-sidebar-section-head" }, heading, action),
    content,
  );
}

function privateMark(label: string) {
  return el("span", {
    attrs: { role: "img", "aria-label": label, title: label },
  }, createNavIcon("lock", 13));
}

function favoriteSection(opts: ProjectSidebarOptions, section: "favorites" | "tasks") {
  const tasks = section === "tasks";
  const items = opts.favorites?.filter(f => f.targetType === (tasks ? "task" : "project"));
  if (!items?.length || !opts.onOpenFavorite) return null;
  const list = el("ul", { cls: "prood-project-list" });
  const privateProjects = tasks ? null : new Set(
    opts.projects.filter(p => p.visibility === "private").map(p => p.id),
  );
  for (const item of items) {
    const label = item.issueKey ? `${item.issueKey} ${item.title}` : item.title;
    const active = !tasks && item.projectId === opts.activeProjectId && !opts.activeProjectListNav;
    list.append(el(
      "li",
      { cls: "prood-project-row" },
      el(
        "button",
        {
          cls: "prood-project-btn",
          attrs: {
            title: label,
            "data-favorite-item": item.targetId,
            "data-favorite-type": item.targetType,
            "aria-current": active ? "true" : null,
          },
          on: { click: () => opts.onOpenFavorite?.(item) },
        },
        tasks ? createNavIcon("my-tasks") : projectMark(item, item.projectId),
        el("span", { cls: "prood-project-name", text: label }),
        privateProjects?.has(item.projectId) && privateMark(opts.i18n.t("project.visibility.private")),
      ),
    ));
  }
  return sidebarSection(opts, section, opts.i18n.t(tasks ? "sidebar.favoriteTasks" : "sidebar.favorites"), list);
}

function railPicker(
  kind: "projects" | "favorites",
  title: string,
  ...sections: (HTMLElement | null)[]
) {
  const id = `prood-rail-${kind}`;
  const trigger = el(
    "button",
    {
      cls: "prood-sidebar-nav-btn",
      attrs: {
        "data-sidebar-rail-open": kind,
        "aria-controls": id,
        "aria-expanded": "false",
        "aria-label": title,
        title,
        popovertarget: id,
      },
    },
    createNavIcon(kind === "projects" ? "projects" : "star", 17),
  );
  const panel = el(
    "div",
    {
      id,
      cls: "prood-sidebar-picker",
      attrs: { popover: "auto", "aria-label": title, role: "group" },
    },
    ...sections,
  );
  bindSidebarPopover(trigger, panel);
  return [trigger, panel];
}

/**
 * Project list + resize/collapse controls + display toggles. Loaded as part of
 * the lazy view chunk so none of its markup enters the eager shell bundle.
 */
function mobileNavigation(opts: ProjectSidebarOptions) {
  const { t } = opts.i18n;
  const label = t("aria.mainNavigation");
  const drawer = el("dialog", {
    cls: "prood-mobile-drawer",
    id: "prood-mobile-drawer",
    attrs: { "data-mobile-drawer": true, "aria-label": label },
  });
  const trigger = el("button", {
    type: "button", cls: "prood-sidebar-nav-btn",
    attrs: {
      "data-mobile-menu": true, "aria-label": label, "aria-expanded": "false",
      "aria-haspopup": "dialog", "aria-controls": drawer.id,
    },
    on: { click: () => {
      drawer.showModal();
      trigger.setAttribute("aria-expanded", "true");
    } },
  }, createNavIcon("menu", 20));
  const close = el("button", {
    type: "button", cls: "prood-icon-btn", text: "×",
    attrs: { "data-mobile-close": true, autofocus: true, "aria-label": t("action.close") },
    on: { click: () => drawer.close() },
  });
  drawer.addEventListener("close", () => {
    trigger.setAttribute("aria-expanded", "false");
    if (trigger.isConnected) trigger.focus({ preventScroll: true });
  });
  drawer.addEventListener("change", event => {
    if (event.target === opts.workspaceSelect) drawer.close();
  }, true);
  drawer.addEventListener("click", event => {
    if (event.target !== drawer) return;
    const box = drawer.getBoundingClientRect();
    if (event.clientX < box.left || event.clientX > box.right) drawer.close();
  });

  const bar = el("nav", {
    cls: "prood-mobile-bar", attrs: { "aria-label": label, "data-mobile-bar": true },
  }, trigger);
  for (const view of ["home", "my-tasks", "inbox"] as const) {
    const active = opts.activeView === view;
    const count = view === "inbox" ? opts.unreadInboxCount ?? 0 : 0;
    const name = t(`nav.${view}`);
    bar.append(el("button", {
      type: "button", cls: active ? "prood-sidebar-nav-btn is-active" : "prood-sidebar-nav-btn",
      attrs: {
        "data-mobile-nav": view, title: name, "aria-current": active ? "page" : null,
        "aria-label": count ? `${name} (${count})` : name,
      },
      on: { click: () => opts.onSelectView?.(view) },
    }, createNavIcon(view, 19), count > 0 && el("span", {
      cls: "prood-sidebar-count-badge", text: count > 99 ? "99+" : String(count),
    })));
  }
  return { drawer, bar, close };
}

export function renderProjectSidebar(
  opts: ProjectSidebarOptions,
): HTMLElement {
  const { t } = opts.i18n;
  const mobile = opts.mobile ? mobileNavigation(opts) : null;
  if (mobile) {
    // Keep the expanded navigation inside the drawer regardless of the
    // desktop preference. Close before navigation can replace the shell.
    const original = opts;
    opts = {
      ...original, sidebarCollapsed: false,
      onSelectView: view => { mobile.drawer.close(); original.onSelectView?.(view); },
      onSelectProject: id => { mobile.drawer.close(); original.onSelectProject(id); },
      onOpenFavorite: item => { mobile.drawer.close(); original.onOpenFavorite?.(item); },
      onOpenInvite: () => { mobile.drawer.close(); original.onOpenInvite?.(); },
    };
  }
  const collapsed = opts.sidebarCollapsed === true;
  let width = clampSidebarWidth(opts.sidebarWidth ?? 240);

  const toggleIcon = createNavIcon(
    collapsed ? "panel-left-open" : "panel-left-close",
  );
  const toggle = el(
    "button",
    {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact prood-sidebar-toggle",
      attrs: {
        "data-sidebar-toggle": true,
        "aria-expanded": String(!collapsed),
        "aria-controls": "prood-sidebar-body",
        "aria-label": collapsed ? t("sidebar.expand") : t("sidebar.collapse"),
        title: collapsed ? t("sidebar.expand") : t("sidebar.collapse"),
      },
      on: { click: () => opts.onToggleSidebar?.() },
    },
    toggleIcon ?? (collapsed ? "»" : "«"),
  );

  const body = el("div", {
    id: "prood-sidebar-body",
    cls: collapsed ? "prood-sidebar-collapsed-rail" : "prood-sidebar-body",
  });

  const actionsHost = mobile?.bar ?? body;
  if (opts.onOpenSearch && (collapsed || mobile)) {
    actionsHost.append(el(
      "button",
      {
        cls: "prood-sidebar-nav-btn",
        attrs: {
          "data-open-search": true,
          "data-sidebar-search": true,
          "aria-label": t("nav.search"),
          title: `${t("nav.search")} (${t("nav.searchShortcut")})`,
        },
        on: { click: opts.onOpenSearch },
      },
      createNavIcon("search", mobile ? 19 : 17),
    ));
  } else if (opts.onOpenSearch) {
    body.appendChild(
      el(
        "button",
        {
          type: "button",
          cls: "prood-sidebar-search-btn",
          attrs: {
            "data-open-search": true,
            "data-sidebar-search": true,
            "aria-label": t("nav.search"),
          },
          on: { click: () => opts.onOpenSearch?.() },
        },
        el(
          "span",
          { cls: "prood-sidebar-search-left" },
          createNavIcon("search", 14),
          t("nav.search"),
        ),
        el("kbd", { cls: "prood-kbd", text: t("nav.searchShortcut") }),
      ),
    );
  }

  const create = renderCreateMenu(mobile ? { ...opts, sidebarCollapsed: true } : opts);
  if (create.length && !collapsed && !mobile) {
    const actions = el("div", { cls: "prood-sidebar-actions" }, body.firstElementChild, ...create);
    body.append(actions);
  } else {
    actionsHost.append(...create);
  }
  if (opts.orderError) {
    body.append(el("p", { cls: "prood-auth-feedback prood-order-error", attrs: { role: "alert" }, text: opts.orderError }));
  }

  if (opts.onSelectView) {
    const unreadCount =
      typeof opts.unreadInboxCount === "number" && opts.unreadInboxCount > 0
        ? opts.unreadInboxCount
        : null;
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
        ...SIDEBAR_WORKBENCH_VIEWS.map((view) => {
          const isActive = opts.activeView === view;
          return el(
            "button",
            {
              type: "button",
              cls: isActive
                ? "prood-sidebar-nav-btn is-active"
                : "prood-sidebar-nav-btn",
              attrs: {
                "data-nav-view": view,
                title: collapsed ? t(`nav.${view}`) : null,
                "aria-label": collapsed
                  ? t(`nav.${view}`) + (view === "inbox" && unreadCount ? ` (${unreadCount})` : "")
                  : null,
                ...(isActive ? { "aria-current": "page" } : {}),
              },
              on: { click: () => opts.onSelectView?.(view) },
            },
            createNavIcon(view as NavIconName, collapsed ? 17 : 15),
            !collapsed && el("span", { cls: "prood-sidebar-nav-label", text: t(`nav.${view}`) }),
            view === "inbox" && unreadCount !== null
              ? el("span", {
                  cls: "prood-sidebar-count-badge",
                  attrs: { "data-sidebar-inbox-count": unreadCount },
                  text: collapsed && unreadCount > 99 ? "99+" : String(unreadCount),
                })
              : null,
          );
        }),
      ),
    );
  }

  const favorites = favoriteSection(opts, "favorites");
  const tasks = favoriteSection(opts, "tasks");
  const addProject = opts.role && opts.role !== "viewer"
    ? el(
        "button",
        {
          cls: "prood-sidebar-add-btn",
          attrs: {
            "data-toggle-new-project": true,
            "aria-haspopup": "dialog",
            "aria-label": t("action.newProject"),
            title: t("action.newProject"),
          },
          on: { click: () => opts.onToggleNewProject() },
        },
        createNavIcon("plus", 16),
      )
    : null;
  const projects = el("div", {});
  const favoriteProjectIds = new Set(
    (opts.favorites ?? [])
      .filter((f) => f.targetType === "project")
      .map((f) => f.targetId),
  );

  if (opts.projects.length === 0) {
    projects.appendChild(
      el("p", { cls: "prood-count", text: t("project.empty") }),
    );
  } else {
    projects.appendChild(
      el(
        "ul",
        { cls: "prood-project-list" },
        ...opts.projects.map((proj) => {
          const isSelected = proj.id === opts.activeProjectId;
          const isCurrent = isSelected && !opts.activeProjectListNav;
          const isFavorited = favoriteProjectIds.has(proj.id);
          return el(
            "li",
            { cls: "prood-project-row" },
            el(
              "button",
              {
                type: "button",
                cls: isCurrent
                  ? "prood-project-btn is-active"
                  : "prood-project-btn",
                attrs: {
                  "data-project-id": proj.id,
                  ...(isSelected && opts.activeProjectListNav
                    ? { "data-nav-view": "list" }
                    : {}),
                  title: proj.name,
                  ...(isCurrent ? { "aria-current": "true" } : {}),
                },
                on: { click: () => opts.onSelectProject(proj.id) },
              },
              projectMark(proj, proj.id),
              el("span", { cls: "prood-project-name", text: proj.name }),
              proj.visibility === "private" && privateMark(t("project.visibility.private")),
              proj.devSettings
                ? el("span", { cls: "prood-project-meta", text: proj.devSettings.prefix })
                : null,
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

  const projectsSection = sidebarSection(opts, "projects", t("nav.projects"), projects, addProject);
  if (collapsed) {
    if (favorites || tasks) {
      body.append(...railPicker("favorites", t("sidebar.favorites"), favorites, tasks));
    }
    body.append(...railPicker("projects", t("nav.projects"), projectsSection));
  } else {
    if (favorites) body.append(favorites);
    body.append(projectsSection);
    if (tasks) body.append(tasks);
  }

  if (!collapsed && opts.onToggleArchivedProjects) {
    const showArchived = opts.showArchivedProjects === true;
    const archivedList = opts.archivedProjects ?? [];
    body.appendChild(
      el(
        "div",
        { cls: "prood-sidebar-subsection" },
        el("button", {
          type: "button",
          cls: "prood-sidebar-link-btn",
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

  const wsHeading = opts.workspaceSelect
    ? el(
        "div",
        {
          cls: opts.hasMultipleWorkspaces
            ? "prood-sidebar-ws-heading is-multi"
            : "prood-sidebar-ws-heading",
        },
        el("span", {
          cls: "prood-ws-monogram",
          attrs: { "aria-hidden": "true" },
          text: (opts.workspaceName || t("app.name"))
            .trim()
            .slice(0, 1)
            .toUpperCase(),
        }),
        el(
          "div",
          { cls: "prood-ws-select-wrap" },
          opts.workspaceSelect,
          opts.hasMultipleWorkspaces ? createNavIcon("chevron-down", 13) : null,
        ),
      )
    : el("span", { cls: "prood-brand prood-sidebar-brand", text: t("app.name") });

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
  );
  if (mobile) aside.append(mobile.bar, mobile.drawer);
  const panel = mobile?.drawer ?? aside;
  panel.append(
    el("div", { cls: "prood-sidebar-head" }, wsHeading, mobile?.close ?? toggle),
    body,
  );
  const footer = renderSidebarFooter(opts);
  if (footer) panel.append(footer);

  if (opts.newProjectOpen && opts.role && opts.role !== "viewer") {
    aside.appendChild(
      renderNewProjectDialog({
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
        baseDate: opts.newProjectBaseDate,
        onBaseDateChange: opts.onNewProjectBaseDateChange,
        onNameChange: opts.onNameChange,
        onVisibilityChange: opts.onVisibilityChange,
        onDevToggle: opts.onDevToggle,
        onPrefixChange: opts.onPrefixChange,
        onSubmit: opts.onNewProjectSubmit,
        onCancel: opts.onCancelNewProject,
      }),
    );
  }

  if (!collapsed && !mobile) {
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
