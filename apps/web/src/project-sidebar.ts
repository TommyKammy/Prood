import type { ProjectDto } from "@prood/contracts";
import type { ProjectId, ProjectVisibility, WorkspaceRole } from "@prood/domain";
import { clampSidebarWidth } from "@prood/domain";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";
import {
  renderNewProjectForm,
  type NewProjectFormOptions,
} from "./project-form.js";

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
        onNameChange: opts.onNameChange,
        onVisibilityChange: opts.onVisibilityChange,
        onDevToggle: opts.onDevToggle,
        onPrefixChange: opts.onPrefixChange,
        onSubmit: opts.onNewProjectSubmit,
        onCancel: opts.onCancelNewProject,
      }),
    );
  }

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
          return el(
            "li",
            {},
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
              el("span", { cls: "prood-project-name", text: proj.name }),
              el("span", {
                cls: "prood-project-meta",
                text: proj.devSettings
                  ? proj.devSettings.prefix
                  : t(
                      proj.kind === "development"
                        ? "project.kind.development"
                        : "project.kind.general",
                    ),
              }),
            ),
          );
        }),
      ),
    );
  }

  const footer =
    opts.themeToggle || opts.localeToggle
      ? el(
          "div",
          {
            cls: "prood-sidebar-footer",
            attrs: { "data-sidebar-footer": true },
          },
          opts.themeToggle ?? null,
          opts.localeToggle ?? null,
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
    const removeMoveListener = () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("pointermove", onMove);
      }
    };
    const finish = () => {
      if (pointerId === null) return;
      pointerId = null;
      removeMoveListener();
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
        window.removeEventListener("pointermove", onMove);
        window.addEventListener("pointermove", onMove, { passive: false });
        window.addEventListener("pointerup", finish, { once: true });
        window.addEventListener("pointercancel", finish, { once: true });
      }
    });
    handle.addEventListener("lostpointercapture", finish);

    aside.appendChild(handle);
  }

  return aside;
}
