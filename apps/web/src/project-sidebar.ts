import type { ProjectDto } from "@prood/contracts";
import type { ProjectId, ProjectVisibility, WorkspaceRole } from "@prood/domain";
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
  onToggleNewProject: () => void;
  onSelectProject: (projectId: ProjectId) => void;
  onNewProjectSubmit: () => void;
  onCancelNewProject: () => void;
  onNameChange: NewProjectFormOptions["onNameChange"];
  onVisibilityChange: NewProjectFormOptions["onVisibilityChange"];
  onDevToggle: NewProjectFormOptions["onDevToggle"];
  onPrefixChange: NewProjectFormOptions["onPrefixChange"];
}

/**
 * Project list + new-project form. Loaded as part of the lazy view chunk so its
 * markup and form copy never enter the eager shell bundle.
 */
export function renderProjectSidebar(
  opts: ProjectSidebarOptions,
): HTMLElement {
  const { t } = opts.i18n;
  const sidebar = el(
    "aside",
    { cls: "prood-sidebar", attrs: { "aria-label": t("aria.projectList") } },
    el(
      "div",
      { cls: "prood-sidebar-head" },
      el("h2", { cls: "prood-section-heading", text: t("nav.projects") }),
      opts.role && opts.role !== "viewer"
        ? el("button", {
            cls: "prood-btn-secondary prood-btn-compact",
            attrs: { "data-toggle-new-project": true },
            text: t("action.newProject"),
            on: { click: opts.onToggleNewProject },
          })
        : null,
    ),
  );

  if (opts.newProjectOpen && opts.role && opts.role !== "viewer") {
    sidebar.appendChild(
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
    sidebar.appendChild(
      el("p", { cls: "prood-count", text: t("project.empty") }),
    );
    return sidebar;
  }

  sidebar.appendChild(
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
              cls: isSelected ? "prood-project-btn is-active" : "prood-project-btn",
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
  return sidebar;
}
