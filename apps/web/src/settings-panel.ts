import type {
  CloneProjectResponse,
  ProjectDevSettingsResponse,
  ProjectDto,
  ProjectTemplateDto,
  TaskTemplateDto,
  WorkspaceAiPublicAvailabilityDto,
  WorkspaceSettingsDto,
} from "@prood/contracts";
import {
  MAX_PROJECT_DESCRIPTION_LENGTH,
  MAX_PROJECT_NAME_LENGTH,
  MAX_TEMPLATE_CHANGE_NOTE_LENGTH,
  MAX_TEMPLATE_NAME_LENGTH,
  PROJECT_HEALTH_STATUSES,
  type ProjectColor,
  type ProjectHealthStatus,
  type ProjectTemplateId,
  type ProjectTemplateVisibility,
  type ProjectVisibility,
  type StatusId,
  type TaskTemplateId,
  type UserId,
  type WorkspaceId,
  type WorkspaceRole,
} from "@prood/domain";
import { previewProjectTemplate } from "./api.js";
import { renderAdminSettingsSection } from "./admin-settings-section.js";
import { renderAiSettingsSection } from "./ai-settings-section.js";
import { renderApprovalDelegationsSection } from "./approval-delegations-section.js";
import {
  renderCustomFieldsSettingsSection,
  renderWorkspaceCustomFieldsSection,
} from "./custom-fields-settings-section.js";
import { alertBanner, el, fieldGroup } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";
import { createNavIcon, type NavIconName } from "./nav-icons.js";
import { projectColorPicker } from "./project-color-picker.js";
import { projectIconPicker } from "./project-icon-picker.js";
import {
  openCloneProjectDialog,
  openTemplateVersionsDialog,
  renderReusePreviewBox,
} from "./project-reuse-dialogs.js";
import { renderProfileOooSection } from "./profile-ooo-section.js";
import { canWriteProject } from "./project-permissions.js";

export interface SettingsPanelOptions {
  category?: string;
  onCategoryChange?: (category: string) => void;
  onDiscardProjectGeneral?: () => void;
  userId?: UserId;
  workspaceRole: WorkspaceRole | null;
  workspaceId?: WorkspaceId;
  isInstanceAdmin?: boolean;
  onRefreshSession?: () => void;
  onReloadWorkspace?: () => void;
  manageStatuses?: import("./status-editor.js").StatusManager;
  workspaceSettings: WorkspaceSettingsDto | null;
  project: ProjectDto | null;
  devSettings: ProjectDevSettingsResponse | null;
  i18n: I18nInstance;
  savingWorkspace: boolean;
  savingProject: boolean;
  workspaceNotice: string;
  workspaceError: string;
  projectNotice: string;
  projectError: string;
  prefixDraft: string;
  startStatusDraft: StatusId | "";
  workspaceDevDraft: boolean | null;
  onPrefixDraftChange: (prefix: string) => void;
  onStartStatusDraftChange: (statusId: StatusId | "") => void;
  onWorkspaceDevDraftChange: (enabled: boolean) => void;
  onSaveWorkspaceSettings: (devProjectsEnabled: boolean) => void;
  onEnableDevProject: (prefix: string, startStatusId: StatusId | null) => void;
  onUpdateDevProjectSettings: (
    prefix: string,
    startStatusId: StatusId | null,
  ) => void;
  projectGeneralDraft?: {
    name: string;
    description: string;
    color: ProjectColor | "";
    icon: string;
    visibility: ProjectVisibility;
    projectStatus: ProjectHealthStatus | "";
  };
  onProjectGeneralDraftChange?: (patch: {
    name?: string;
    description?: string;
    color?: ProjectColor | "";
    icon?: string;
    visibility?: ProjectVisibility;
    projectStatus?: ProjectHealthStatus | "";
  }) => void;
  onUpdateProjectGeneral?: () => void;
  cloneIncludeTasks?: boolean;
  onCloneIncludeTasksChange?: (includeTasks: boolean) => void;
  onCloneProject?: () => void;
  onProjectCloned?: (res: CloneProjectResponse) => void;
  onProjectTemplateUpdated?: () => void;
  projectTemplateVisibilityDraft?: ProjectTemplateVisibility;
  onProjectTemplateVisibilityDraftChange?: (v: ProjectTemplateVisibility) => void;
  projectTemplateChangeNoteDraft?: string;
  onProjectTemplateChangeNoteDraftChange?: (v: string) => void;
  onArchiveProject?: () => void;
  onRestoreProject?: () => void;
  deleteConfirmArmed?: boolean;
  onArmDeleteProject?: () => void;
  onConfirmDeleteProject?: () => void;
  onCancelDeleteProject?: () => void;
  taskTemplates?: TaskTemplateDto[];
  projectTemplates?: ProjectTemplateDto[];
  templateNotice?: string;
  templateError?: string;
  savingTemplate?: boolean;
  taskTemplateNameDraft?: string;
  taskTemplateTitleDraft?: string;
  projectTemplateNameDraft?: string;
  onTaskTemplateNameDraftChange?: (value: string) => void;
  onTaskTemplateTitleDraftChange?: (value: string) => void;
  onCreateTaskTemplate?: () => void;
  onDeleteTaskTemplate?: (id: TaskTemplateId, expectedVersion: number) => void;
  onProjectTemplateNameDraftChange?: (value: string) => void;
  onCreateProjectTemplateFromActive?: () => void;
  onDeleteProjectTemplate?: (id: ProjectTemplateId, expectedVersion: number) => void;
  onCustomFieldsChanged?: (clearedFilters?: boolean) => void;
  onSelectLocale?: (locale: "en" | "ja") => void;
  onAiAvailabilityChanged?: (availability: WorkspaceAiPublicAvailabilityDto) => void;
}

function settingsRow(title: string, description: string, ...fields: HTMLElement[]) {
  return el(
    "section",
    { cls: "prood-settings-row" },
    el(
      "div",
      {},
      el("h2", { cls: "prood-view-subtitle", text: title }),
      el("p", { cls: "prood-count", text: description }),
    ),
    el("div", { cls: "prood-settings-fields" }, ...fields),
  );
}

export function renderSettingsPanel(opts: SettingsPanelOptions): HTMLElement {
  const { t } = opts.i18n;
  const isWsAdmin = opts.workspaceRole === "admin";
  const canEditWs =
    isWsAdmin && opts.workspaceSettings !== null && !opts.savingWorkspace;
  const adminSection = opts.workspaceId
    ? renderAdminSettingsSection({
        userId: opts.userId,
        workspaceId: opts.workspaceId,
        workspaceRole: opts.workspaceRole,
        project: opts.project,
        isInstanceAdmin: opts.isInstanceAdmin === true,
        i18n: opts.i18n,
        onRefreshSession: opts.onRefreshSession,
        onReloadWorkspace: opts.onReloadWorkspace,
        manageStatuses: opts.manageStatuses,
      })
    : null;
  const createAiSection = opts.workspaceId
    ? () =>
        renderAiSettingsSection({
          ...(opts.userId ? { userId: opts.userId } : {}),
          workspaceId: opts.workspaceId!,
          workspaceRole: opts.workspaceRole,
          i18n: opts.i18n,
          onAvailabilityChanged: opts.onAiAvailabilityChanged,
        })
    : null;
  const delegationsSection = opts.workspaceId
    ? renderApprovalDelegationsSection({
        userId: opts.userId,
        workspaceId: opts.workspaceId,
        i18n: opts.i18n,
      })
    : null;
  const profileOooSection = renderProfileOooSection({
    userId: opts.userId,
    workspaceId: opts.workspaceId,
    i18n: opts.i18n,
    onRefreshSession: opts.onRefreshSession,
  });

  const currentLocale = opts.i18n.getLocale();
  const isJa = currentLocale.toLowerCase().startsWith("ja");
  const languageSection = opts.onSelectLocale
    ? settingsRow(
        t("settings.languageTitle"),
        t("settings.languageHelp"),
        el(
          "div",
          {
            cls: "prood-settings-locale-group",
            attrs: {
              role: "group",
              "aria-label": t("settings.languageTitle"),
            },
          },
          ...([
            ["en", t("settings.languageEn")],
            ["ja", t("settings.languageJa")],
          ] as const).map(([code, label]) => {
            const isActive = code === "ja" ? isJa : !isJa;
            return el("button", {
              type: "button",
              cls: isActive
                ? "prood-settings-locale-btn is-active"
                : "prood-settings-locale-btn",
              attrs: {
                "data-locale-option": code,
                "aria-pressed": String(isActive),
                ...(!isActive
                  ? {
                      "data-locale-toggle": true,
                      "data-locale-state": currentLocale,
                      "aria-label": t(
                        code === "ja"
                          ? "locale.switchToJapanese"
                          : "locale.switchToEnglish",
                      ),
                    }
                  : {}),
              },
              text: label,
              on: { click: () => opts.onSelectLocale?.(code) },
            });
          }),
        ),
      )
    : null;

  const wsToggle = el("input", {
    type: "checkbox",
    checked:
      opts.workspaceDevDraft ??
      opts.workspaceSettings?.devProjectsEnabled ??
      false,
    disabled: !canEditWs,
    attrs: { "data-ws-dev-toggle": true },
    on: {
      change: () => opts.onWorkspaceDevDraftChange(wsToggle.checked),
    },
  });

  const wsSection = el(
    "section",
    { cls: "prood-panel" },
    el("h2", { cls: "prood-view-subtitle", text: t("settings.workspaceTitle") }),
    el(
      "form",
      {
        cls: "prood-settings-form",
        attrs: { "data-workspace-settings-form": true },
        on: {
          submit: (e) => {
            e.preventDefault();
            if (canEditWs) opts.onSaveWorkspaceSettings(wsToggle.checked);
          },
        },
      },
      el(
        "label",
        { cls: "prood-checkbox-row" },
        wsToggle,
        el("span", { text: t("settings.devFeatureLabel") }),
      ),
      el("p", { cls: "prood-count", text: t("settings.devFeatureHelp") }),
      el("button", {
        type: "submit",
        cls: "prood-btn-primary",
        disabled: !canEditWs,
        attrs: { "data-ws-dev-save": true },
        text: opts.savingWorkspace ? t("settings.saving") : t("action.save"),
      }),
    ),
    !isWsAdmin
      ? el("p", {
          cls: "prood-notice",
          attrs: { "data-ws-admin-notice": true },
          text: t("settings.adminOnlyNotice"),
        })
      : null,
    alertBanner("", opts.workspaceNotice),
  );

  const canWriteWsTemplates =
    opts.workspaceRole !== null && opts.workspaceRole !== "viewer";
  const canCreateTaskTemplate = opts.project
    ? canWriteProject(opts.project)
    : canWriteWsTemplates;
  const taskTemplates = opts.taskTemplates ?? [];
  const projectTemplates = opts.projectTemplates ?? [];
  const canDeleteWsTemplate = (createdByUserId: UserId | null): boolean =>
    opts.workspaceRole === "admin" ||
    (canWriteWsTemplates &&
      opts.userId !== undefined &&
      createdByUserId === opts.userId);
  const canDeleteTaskTemplate = (tpl: TaskTemplateDto): boolean => {
    if (tpl.projectId !== null) {
      return (
        opts.project?.id === tpl.projectId &&
        (opts.project.myRole === "admin" ||
          (opts.project.myRole === "member" &&
            opts.userId !== undefined &&
            tpl.createdByUserId === opts.userId))
      );
    }
    return canDeleteWsTemplate(tpl.createdByUserId);
  };

  const templatesSection = el(
    "section",
    {
      cls: "prood-panel",
      attrs: { "data-settings-templates": true },
    },
    el("h2", { cls: "prood-section-title", text: t("settings.templatesTitle") }),
    el("h3", {
      cls: "prood-subheading",
      text: t("settings.taskTemplatesSubtitle"),
    }),
    taskTemplates.length > 0
      ? el(
          "ul",
          {
            cls: "prood-template-list",
            attrs: { "data-task-template-list": true },
          },
          ...taskTemplates.map((tpl) =>
            el(
              "li",
              {
                cls: "prood-template-row",
                attrs: { "data-task-template-item": tpl.id },
              },
              el(
                "div",
                { cls: "prood-template-row-meta" },
                el("span", { cls: "prood-template-row-title", text: tpl.name }),
                el("span", {
                  cls: "prood-template-row-desc",
                  text: tpl.payload.title,
                }),
              ),
              canDeleteTaskTemplate(tpl) &&
                opts.onDeleteTaskTemplate
                ? el("button", {
                    type: "button",
                    cls: "prood-btn-secondary",
                    disabled: Boolean(opts.savingTemplate),
                    attrs: { "data-delete-task-template": tpl.id },
                    text: t("settings.deleteTemplateButton"),
                    on: {
                      click: () =>
                        opts.onDeleteTaskTemplate?.(tpl.id, tpl.version),
                    },
                  })
                : null,
            ),
          ),
        )
      : el("p", { cls: "prood-muted", text: t("settings.noTemplatesYet") }),
  );

  if (canCreateTaskTemplate && opts.onCreateTaskTemplate) {
    const tplNameInput = el("input", {
      id: "prood-task-tpl-name",
      type: "text",
      cls: "prood-input",
      val: opts.taskTemplateNameDraft ?? "",
      required: true,
      disabled: Boolean(opts.savingTemplate),
      attrs: {
        maxlength: MAX_TEMPLATE_NAME_LENGTH,
        "data-task-template-name-input": true,
      },
      on: {
        input: () => opts.onTaskTemplateNameDraftChange?.(tplNameInput.value),
      },
    });
    const tplTitleInput = el("input", {
      id: "prood-task-tpl-title",
      type: "text",
      cls: "prood-input",
      val: opts.taskTemplateTitleDraft ?? "",
      required: true,
      disabled: Boolean(opts.savingTemplate),
      attrs: { "data-task-template-title-input": true },
      on: {
        input: () => opts.onTaskTemplateTitleDraftChange?.(tplTitleInput.value),
      },
    });
    templatesSection.appendChild(
      el(
        "form",
        {
          cls: "prood-template-form-grid",
          attrs: { "data-task-template-form": true },
          on: {
            submit: (event) => {
              event.preventDefault();
              opts.onCreateTaskTemplate?.();
            },
          },
        },
        fieldGroup(
          "prood-task-tpl-name",
          t("settings.taskTemplateName"),
          tplNameInput,
        ),
        fieldGroup(
          "prood-task-tpl-title",
          t("settings.taskTemplateTitle"),
          tplTitleInput,
        ),
        el("button", {
          type: "submit",
          cls: "prood-btn-primary",
          disabled: Boolean(opts.savingTemplate),
          attrs: { "data-task-template-submit": true },
          text: t("settings.taskTemplateSave"),
        }),
      ),
    );
  }

  templatesSection.appendChild(
    el("h3", {
      cls: "prood-subheading",
      text: t("settings.projectTemplatesSubtitle"),
    }),
  );
  templatesSection.appendChild(
    projectTemplates.length > 0
      ? el(
          "ul",
          {
            cls: "prood-template-list",
            attrs: { "data-project-template-list": true },
          },
          ...projectTemplates.map((tpl) =>
            el(
              "li",
              {
                cls: "prood-template-row",
                attrs: { "data-project-template-item": tpl.id },
              },
              el(
                "div",
                { cls: "prood-template-row-meta" },
                el("span", { cls: "prood-template-row-title", text: tpl.name }),
                el(
                  "div",
                  { cls: "prood-reuse-meta-row" },
                  el("span", {
                    cls: "prood-reuse-badge is-accent",
                    text: `v${tpl.latestVersion ?? tpl.version}`,
                  }),
                  el("span", {
                    cls: "prood-reuse-badge",
                    text: t(`reuse.templateVisibility.${tpl.visibility ?? "workspace"}`),
                  }),
                  el("span", {
                    cls: "prood-reuse-badge",
                    text: t("reuse.templateDerivedCount", {
                      count: tpl.derivedProjectCount ?? 0,
                    }),
                  }),
                ),
                tpl.description
                  ? el("span", {
                      cls: "prood-template-row-desc",
                      text: tpl.description,
                    })
                  : null,
              ),
              el(
                "div",
                { cls: "prood-reuse-inline-row" },
                el("button", {
                  type: "button",
                  cls: "prood-btn-secondary",
                  disabled: Boolean(opts.savingTemplate),
                  attrs: { "data-template-versions-btn": tpl.id },
                  text: t("reuse.templateVersionsBtn"),
                  on: {
                    click: () =>
                      openTemplateVersionsDialog({
                        template: tpl,
                        activeProject: opts.project,
                        canEdit: canDeleteWsTemplate(tpl.createdByUserId),
                        i18n: opts.i18n,
                        onUpdated: () => opts.onProjectTemplateUpdated?.(),
                      }),
                  },
                }),
                canDeleteWsTemplate(tpl.createdByUserId) &&
                  opts.onDeleteProjectTemplate
                  ? el("button", {
                      type: "button",
                      cls: "prood-btn-secondary",
                      disabled: Boolean(opts.savingTemplate),
                      attrs: { "data-delete-project-template": tpl.id },
                      text: t("settings.deleteTemplateButton"),
                      on: {
                        click: () =>
                          opts.onDeleteProjectTemplate?.(tpl.id, tpl.version),
                      },
                    })
                  : null,
              ),
            ),
          ),
        )
      : el("p", { cls: "prood-muted", text: t("settings.noTemplatesYet") }),
  );

  if (
    canWriteWsTemplates &&
    opts.project &&
    opts.onCreateProjectTemplateFromActive
  ) {
    const ptNameInput = el("input", {
      id: "prood-project-tpl-name",
      type: "text",
      cls: "prood-input",
      val: opts.projectTemplateNameDraft ?? "",
      required: true,
      disabled: Boolean(opts.savingTemplate),
      attrs: {
        maxlength: MAX_TEMPLATE_NAME_LENGTH,
        "data-project-template-name-input": true,
      },
      on: {
        input: () => opts.onProjectTemplateNameDraftChange?.(ptNameInput.value),
      },
    });
    const activeVis = opts.projectTemplateVisibilityDraft ?? "workspace";
    const ptVisSelect = el(
      "select",
      {
        id: "prood-project-tpl-visibility",
        cls: "prood-select",
        disabled: Boolean(opts.savingTemplate),
        attrs: { "data-testid": "project-template-visibility" },
      },
      el("option", {
        val: "workspace",
        text: t("reuse.templateVisibility.workspace"),
        selected: activeVis === "workspace",
      }),
      el("option", {
        val: "private",
        text: t("reuse.templateVisibility.private"),
        selected: activeVis === "private",
      }),
    );
    ptVisSelect.value = activeVis;
    ptVisSelect.addEventListener("change", () =>
      opts.onProjectTemplateVisibilityDraftChange?.(
        ptVisSelect.value as ProjectTemplateVisibility,
      ),
    );
    const ptChangeNoteInput = el("input", {
      id: "prood-project-tpl-note",
      type: "text",
      cls: "prood-input",
      val: opts.projectTemplateChangeNoteDraft ?? "",
      placeholder: t("reuse.templateChangeNotePlaceholder"),
      disabled: Boolean(opts.savingTemplate),
      attrs: {
        maxlength: MAX_TEMPLATE_CHANGE_NOTE_LENGTH,
        "data-testid": "project-template-change-note",
      },
      on: {
        input: () =>
          opts.onProjectTemplateChangeNoteDraftChange?.(ptChangeNoteInput.value),
      },
    });
    const previewSlot = el("div", {
      attrs: { "data-testid": "template-save-preview-slot" },
    });
    const activePrj = opts.project;
    const previewBtn = el("button", {
      type: "button",
      cls: "prood-btn-secondary",
      disabled: Boolean(opts.savingTemplate),
      attrs: { "data-testid": "template-preview-btn" },
      text: t("reuse.previewBtn"),
      on: {
        click: () => {
          previewBtn.disabled = true;
          previewSlot.textContent = t("reuse.previewLoading");
          void previewProjectTemplate(activePrj.id).then((res) => {
            previewBtn.disabled = Boolean(opts.savingTemplate);
            if (!previewSlot.isConnected) return;
            if (!res.ok) {
              const banner = alertBanner(
                t(res.messageKey as Parameters<typeof t>[0]),
              );
              previewSlot.replaceChildren(...(banner ? [banner] : []));
              return;
            }
            previewSlot.replaceChildren(
              renderReusePreviewBox(opts.i18n, res.data, "template-save-preview"),
            );
          });
        },
      },
    });
    templatesSection.appendChild(
      el(
        "form",
        {
          cls: "prood-template-form-grid",
          attrs: { "data-project-template-form": true },
          on: {
            submit: (event) => {
              event.preventDefault();
              opts.onCreateProjectTemplateFromActive?.();
            },
          },
        },
        fieldGroup(
          "prood-project-tpl-name",
          t("settings.projectTemplateName"),
          ptNameInput,
        ),
        fieldGroup(
          "prood-project-tpl-visibility",
          t("reuse.templateVisibilityLabel"),
          ptVisSelect,
        ),
        fieldGroup(
          "prood-project-tpl-note",
          t("reuse.templateChangeNoteLabel"),
          ptChangeNoteInput,
        ),
        el(
          "div",
          { cls: "prood-reuse-inline-row" },
          previewBtn,
          el("button", {
            type: "submit",
            cls: "prood-btn-primary",
            disabled: Boolean(opts.savingTemplate),
            attrs: { "data-project-template-submit": true },
            text: t("settings.projectTemplateSaveCurrent"),
          }),
        ),
      ),
    );
    templatesSection.appendChild(previewSlot);
  }

  const tplBanner = alertBanner(
    opts.templateError ?? "",
    opts.templateNotice ?? "",
  );
  if (tplBanner) templatesSection.appendChild(tplBanner);

  const projSection = el(
    "section",
    { cls: "prood-panel" },
    el("h2", { cls: "prood-view-subtitle", text: t("settings.projectTitle") }),
  );

  const general = el("div", { cls: "prood-settings-general" });
  const actions = el("div", { cls: "prood-settings-actions" });
  let lifecycle: HTMLElement | null = null;

  function layout(createCustomFields?: () => HTMLElement) {
    const nav = el("nav", {
      cls: "prood-settings-nav",
      attrs: { "aria-label": t("nav.settings") },
    });
    const picker = el("select", {
      cls: "prood-select prood-settings-picker",
      attrs: { "aria-label": t("settings.category") },
      on: { change: () => navigate(picker.value) },
    });
    const body = el("div", { cls: "prood-settings-body" });
    const pages = new Map<string, { button: HTMLButtonElement; panel: HTMLElement }>();
    let currentNavContainer: HTMLElement = nav;
    let currentPickerContainer: HTMLElement = picker;

    // Keep forms mounted across category changes so switching never submits or drops a draft.
    function select(id: string) {
      // Loading the hidden fields page can race with archiving or deleting this project.
      const panel = pages.get(id)?.panel;
      if (id === "fields" && panel && !panel.hasChildNodes() && createCustomFields) {
        panel.appendChild(createCustomFields());
      }
      if (id === "ai" && panel && !panel.hasChildNodes() && createAiSection) {
        panel.appendChild(createAiSection());
      }
      for (const [key, { button, panel }] of pages) {
        panel.hidden = key !== id;
        if (key === id) button.setAttribute("aria-current", "page");
        else button.removeAttribute("aria-current");
      }
      actions.hidden = id !== "general";
      picker.value = id;
    }

    function navigate(id: string) {
      // A long admin page may have scrolled the next category's heading out of view.
      const root = body.closest(".prood-settings-stack");
      if (root && root.getBoundingClientRect().top < 0) root.scrollIntoView();
      select(id);
      opts.onCategoryChange?.(id);
    }

    function page(id: string, title: string, icon: NavIconName, ...sections: HTMLElement[]) {
      const panel = el(
        "section",
        { id: "settings-" + id, cls: "prood-settings-page", attrs: { "aria-label": title } },
        ...sections,
      );
      const button = el(
        "button",
        {
          attrs: { "data-settings-category": id, "aria-controls": panel.id },
          on: {
            click: () => {
              if (button.hasAttribute("aria-current")) return;
              navigate(id);
            },
          },
        },
        createNavIcon(icon),
        el("span", { text: title }),
      );
      pages.set(id, { button, panel });
      currentNavContainer.appendChild(button);
      currentPickerContainer.appendChild(el("option", { val: id, text: title }));
      body.appendChild(panel);
    }

    function scope(
      scopeId: "project" | "personal" | "workspace",
      label: string,
      addPages: () => void,
    ) {
      const headingId = `prood-settings-scope-${scopeId}`;
      const group = el(
        "div",
        {
          cls: "prood-settings-nav-group",
          attrs: {
            role: "group",
            "aria-labelledby": headingId,
            "data-settings-scope": scopeId,
          },
        },
        el("p", { id: headingId, cls: "prood-settings-scope-label", text: label }),
      );
      const optgroup = el("optgroup", { attrs: { label } });
      const prevNav = currentNavContainer;
      const prevPicker = currentPickerContainer;
      currentNavContainer = group;
      currentPickerContainer = optgroup;
      addPages();
      currentNavContainer = prevNav;
      currentPickerContainer = prevPicker;
      if (group.querySelector("button")) {
        nav.appendChild(group);
        picker.appendChild(optgroup);
      }
    }

    scope("project", t("settings.scope.project"), () => {
      page("general", t("settings.general"), "settings", general);
      if (createCustomFields) page("fields", t("settings.customFieldsTitle"), "list");
      page("templates", t("settings.templatesTitle"), "notes", templatesSection);
      page("development", t("settings.development"), "dev-flow", wsSection, projSection);
      if (lifecycle) page("actions", t("settings.actions"), "portfolios", lifecycle);
    });
    scope("personal", t("settings.scope.personal"), () => {
      page(
        "profile",
        t("settings.profileNav"),
        "calendar",
        profileOooSection,
        ...(languageSection ? [languageSection] : []),
      );
      if (delegationsSection) page("approvals", t("settings.approvalsNav"), "audit", delegationsSection);
    });
    scope("workspace", t("settings.scope.workspace"), () => {
      if (createAiSection) page("ai", t("settings.aiNav"), "automation");
      if (adminSection) page("admin", t("settings.management"), "invite", adminSection);
    });
    select(opts.category && pages.has(opts.category) ? opts.category : "general");

    return el(
      "section",
      { cls: "prood-settings-stack", attrs: { "aria-label": t("nav.settings") } },
      el(
        "header",
        { cls: "prood-settings-header" },
        el(
          "div",
          {},
          el("h1", { cls: "prood-view-title", text: t("nav.settings") }),
          el("p", { cls: "prood-count", text: t("settings.subtitle") }),
        ),
        actions,
      ),
      alertBanner(opts.workspaceError),
      alertBanner(opts.projectError, opts.projectNotice),
      el("div", { cls: "prood-settings-layout" }, nav, picker, body),
    );
  }

  if (!opts.project || !opts.devSettings) {
    if (!opts.project || !opts.projectError) {
      const message = opts.project ? t("auth.loading") : t("project.selectPrompt");
      general.appendChild(el("p", { cls: "prood-count", text: message }));
      projSection.appendChild(el("p", {
        cls: "prood-count",
        text: opts.project ? message : t("settings.projectSelectPrompt"),
      }));
    }
    return layout(
      opts.workspaceId
        ? () =>
            renderWorkspaceCustomFieldsSection({
              workspaceId: opts.workspaceId!,
              workspaceRole: opts.workspaceRole,
              i18n: opts.i18n,
              onChanged: () => opts.onCustomFieldsChanged?.(),
            })
        : undefined,
    );
  }

  const devInfo = opts.devSettings;
  const canManage =
    devInfo.canManage ??
    (opts.workspaceRole === "admin" || opts.project.myRole === "admin");
  const canOfferClone =
    opts.workspaceRole !== null &&
    opts.workspaceRole !== "viewer" &&
    opts.project.archivedAt == null &&
    opts.project.deletedAt == null;
  const canClone = canOfferClone && !opts.savingProject;
  const editable = devInfo.allowed && canManage && !opts.savingProject;
  const generalEditable =
    canManage &&
    !opts.savingProject &&
    opts.project.archivedAt == null &&
    opts.project.deletedAt == null;

  if (opts.onUpdateProjectGeneral) {
    const draft = opts.projectGeneralDraft ?? {
      name: opts.project.name,
      description: opts.project.description,
      color: opts.project.color ?? "",
      icon: opts.project.icon ?? "",
      visibility: opts.project.visibility,
      projectStatus: opts.project.projectStatus ?? "",
    };
    const nameInput = el("input", {
      id: "prood-proj-edit-name",
      type: "text",
      cls: "prood-input",
      required: true,
      disabled: !generalEditable,
      val: draft.name,
      attrs: {
        maxlength: MAX_PROJECT_NAME_LENGTH,
        "data-proj-edit-name": true,
      },
      on: {
        input: () =>
          opts.onProjectGeneralDraftChange?.({ name: nameInput.value }),
      },
    });
    const descInput = el("textarea", {
      id: "prood-proj-edit-description",
      cls: "prood-input",
      disabled: !generalEditable,
      attrs: {
        rows: 2,
        maxlength: MAX_PROJECT_DESCRIPTION_LENGTH,
        "data-proj-edit-description": true,
      },
      val: draft.description,
      on: {
        input: () =>
          opts.onProjectGeneralDraftChange?.({
            description: descInput.value,
          }),
      },
    });
    const palette = projectColorPicker(
      t, draft.color, !generalEditable,
      color => opts.onProjectGeneralDraftChange?.({ color }),
    );

    const iconPicker = projectIconPicker(
      t,
      draft.icon,
      !generalEditable,
      (icon) => opts.onProjectGeneralDraftChange?.({ icon }),
    );

    const visibilitySelect = el(
      "select",
      {
        id: "prood-proj-edit-visibility",
        cls: "prood-select",
        disabled: !generalEditable,
        attrs: { "data-proj-edit-visibility": true },
      },
      el("option", {
        val: "workspace",
        text: t("project.visibility.workspace"),
        selected: draft.visibility === "workspace",
      }),
      el("option", {
        val: "private",
        text: t("project.visibility.private"),
        selected: draft.visibility === "private",
      }),
    );
    visibilitySelect.value = draft.visibility;
    visibilitySelect.addEventListener("change", () =>
      opts.onProjectGeneralDraftChange?.({
        visibility: visibilitySelect.value as ProjectVisibility,
      }),
    );

    const statusSelect = el(
      "select",
      {
        id: "prood-proj-edit-status",
        cls: "prood-select",
        disabled: !generalEditable,
        attrs: { "data-proj-edit-status": true },
      },
      el("option", {
        val: "",
        text: t("project.status.none"),
        selected: draft.projectStatus === "",
      }),
      ...PROJECT_HEALTH_STATUSES.map((st) =>
        el("option", {
          val: st,
          text: t(`project.status.${st}`),
          selected: draft.projectStatus === st,
        }),
      ),
    );
    statusSelect.value = draft.projectStatus;
    statusSelect.addEventListener("change", () =>
      opts.onProjectGeneralDraftChange?.({
        projectStatus: statusSelect.value as ProjectHealthStatus | "",
      }),
    );

    const includeTasksBox = el("input", {
      type: "checkbox",
      checked: opts.cloneIncludeTasks === true,
      disabled: !canClone,
      attrs: { "data-proj-clone-include-tasks": true },
      on: {
        change: () =>
          opts.onCloneIncludeTasksChange?.(includeTasksBox.checked),
      },
    });

    const lifecycleBar = el(
      "div",
      {
        cls: "prood-project-lifecycle-bar",
        attrs: { "data-project-lifecycle-actions": true },
      },
      opts.onCloneProject
        ? el(
            "label",
            { cls: "prood-checkbox-row" },
            includeTasksBox,
            el("span", { text: t("settings.projectCloneIncludeTasks") }),
          )
        : null,
      opts.onCloneProject
        ? el("button", {
            type: "button",
            cls: "prood-btn-secondary",
            disabled: !canClone,
            attrs: { "data-proj-clone-btn": true },
            text: t("settings.projectCloneButton"),
            on: { click: () => opts.onCloneProject?.() },
          })
        : null,
      opts.onProjectCloned && opts.project
        ? el("button", {
            type: "button",
            cls: "prood-btn-secondary",
            disabled: !canClone,
            attrs: { "data-testid": "open-clone-dialog-btn" },
            text: t("reuse.openCloneDialog"),
            on: {
              click: () =>
                openCloneProjectDialog({
                  project: opts.project!,
                  i18n: opts.i18n,
                  onCloned: (res) => opts.onProjectCloned?.(res),
                }),
            },
          })
        : null,
      canManage &&
        opts.project.archivedAt == null &&
        opts.project.deletedAt == null &&
        opts.onArchiveProject
        ? el("button", {
            type: "button",
            cls: "prood-btn-secondary",
            disabled: opts.savingProject,
            attrs: { "data-proj-archive-btn": true },
            text: t("settings.projectArchiveButton"),
            on: { click: () => opts.onArchiveProject?.() },
          })
        : null,
      canManage &&
        (opts.project.archivedAt != null || opts.project.deletedAt != null) &&
        opts.onRestoreProject
        ? el("button", {
            type: "button",
            cls: "prood-btn-secondary",
            disabled: opts.savingProject,
            attrs: { "data-proj-restore-btn": true },
            text: t("settings.projectRestoreButton"),
            on: { click: () => opts.onRestoreProject?.() },
          })
        : null,
      canManage && opts.project.deletedAt == null && opts.onConfirmDeleteProject
        ? opts.deleteConfirmArmed
          ? el(
              "span",
              { cls: "prood-project-lifecycle-bar" },
              el("small", { text:t("wf.deleteImpact") }),
              el("button", {
                type: "button",
                cls: "prood-btn-danger",
                disabled: opts.savingProject,
                attrs: { "data-proj-delete-confirm": true },
                text: t("settings.projectDeleteConfirm"),
                on: { click: () => opts.onConfirmDeleteProject?.() },
              }),
              el("button", {
                type: "button",
                cls: "prood-btn-secondary",
                disabled: opts.savingProject,
                attrs: { "data-proj-delete-cancel": true },
                text: t("settings.projectDeleteCancel"),
                on: { click: () => opts.onCancelDeleteProject?.() },
              }),
            )
          : el("button", {
              type: "button",
              cls: "prood-btn-danger",
              disabled: opts.savingProject,
              attrs: { "data-proj-delete-btn": true },
              text: t("settings.projectDeleteButton"),
              on: { click: () => opts.onArmDeleteProject?.() },
            })
        : null,
    );

    general.appendChild(
      el(
        "form",
        {
          id: "prood-project-general",
          attrs: { "data-project-general-form": true },
          on: {
            submit: (e) => {
              e.preventDefault();
              if (generalEditable) opts.onUpdateProjectGeneral?.();
            },
          },
        },
        settingsRow(
          t("settings.projectGeneralTitle"),
          t("settings.detailsHelp"),
          fieldGroup("prood-proj-edit-name", t("settings.projectNameLabel"), nameInput),
          fieldGroup("prood-proj-edit-description", t("settings.projectDescriptionLabel"), descInput),
        ),
        settingsRow(
          t("settings.access"),
          t("settings.accessHelp"),
          el(
            "div",
            { cls: "prood-profile-grid" },
            fieldGroup("prood-proj-edit-visibility", t("settings.projectVisibilityLabel"), visibilitySelect),
            fieldGroup("prood-proj-edit-status", t("settings.projectHealthStatusLabel"), statusSelect),
          ),
        ),
        settingsRow(
          t("settings.appearance"),
          t("settings.appearanceHelp"),
          palette,
          iconPicker,
        ),
      ),
    );
    if (opts.onDiscardProjectGeneral && canManage) {
      actions.appendChild(el("button", {
        cls: "prood-btn-secondary",
        disabled: !generalEditable,
        attrs: { "data-proj-edit-discard": true },
        text: t("settings.discard"),
        on: { click: opts.onDiscardProjectGeneral },
      }));
    }
    actions.appendChild(el("button", {
      type: "submit",
      cls: "prood-btn-primary",
      disabled: !generalEditable,
      attrs: { form: "prood-project-general", "data-proj-edit-save": true },
      text: opts.savingProject ? t("settings.saving") : t("settings.projectGeneralSave"),
    }));
    if (canManage || (opts.onCloneProject && canOfferClone)) {
      lifecycle = settingsRow(
        t("settings.actions"),
        t("settings.actionHelp"),
        el("strong", { text: opts.project.name }),
        lifecycleBar,
      );
    }
  }

  if (!devInfo.allowed) {
    projSection.appendChild(
      el("p", {
        cls: "prood-notice",
        attrs: { "data-proj-dev-disabled-notice": true },
        text: t("settings.disabledByWorkspace"),
      }),
    );
  } else if (!canManage) {
    projSection.appendChild(
      el("p", {
        cls: "prood-notice",
        attrs: { "data-proj-manage-notice": true },
        text: t("settings.manageOnlyNotice"),
      }),
    );
  }

  if (devInfo.dev) {
    projSection.appendChild(
      el(
        "dl",
        { cls: "prood-meta-list" },
        el("dt", { text: t("settings.branchPrefixLabel") }),
        el(
          "dd",
          {},
          el("code", {
            cls: "prood-mono",
            attrs: { "data-branch-prefix": devInfo.dev.branchPrefix },
            text: devInfo.dev.branchPrefix,
          }),
        ),
        el("dt", { text: t("settings.oldPrefixesLabel") }),
        el("dd", {
          attrs: { "data-old-prefixes": true },
          text:
            devInfo.dev.oldPrefixes.length > 0
              ? devInfo.dev.oldPrefixes.join(", ")
              : t("settings.oldPrefixesNone"),
        }),
      ),
    );
  }

  const prefixInput = el("input", {
    id: "prood-dev-prefix-input",
    type: "text",
    required: true,
    cls: "prood-input prood-mono",
    placeholder: t("settings.prefixPlaceholder"),
    disabled: !editable,
    val: opts.prefixDraft,
    attrs: { minlength: 2, maxlength: 10, "data-proj-prefix-input": true },
    on: {
      input: () => opts.onPrefixDraftChange(prefixInput.value),
    },
  });

  const startSelect = el(
    "select",
    {
      id: "prood-dev-start-status",
      cls: "prood-select",
      disabled: !editable,
      attrs: { "data-proj-start-status-select": true },
    },
    el("option", {
      val: "",
      text: t("settings.startStatusNone"),
      selected: !opts.startStatusDraft,
    }),
    ...devInfo.statuses.map((st) =>
      el("option", {
        val: st.id,
        text: st.name,
        selected: opts.startStatusDraft === st.id,
      }),
    ),
  );
  startSelect.value = opts.startStatusDraft || "";
  startSelect.addEventListener("change", () =>
    opts.onStartStatusDraftChange((startSelect.value as StatusId | "") || ""),
  );

  const submitText = devInfo.dev
    ? opts.savingProject
      ? t("settings.saving")
      : t("action.save")
    : opts.savingProject
      ? t("settings.enabling")
      : t("settings.enableDevButton");

  projSection.append(
    el(
      "form",
      {
        cls: "prood-settings-form",
        attrs: { "data-project-dev-settings-form": true },
        on: {
          submit: (e) => {
            e.preventDefault();
            if (!editable) return;
            const statusId = (startSelect.value || null) as StatusId | null;
            if (devInfo.dev) {
              opts.onUpdateDevProjectSettings(prefixInput.value, statusId);
            } else {
              opts.onEnableDevProject(prefixInput.value, statusId);
            }
          },
        },
      },
      fieldGroup(
        "prood-dev-prefix-input",
        t("settings.prefixLabel"),
        prefixInput,
        "prood-field",
        el("span", { cls: "prood-count", text: t("settings.prefixHelp") }),
      ),
      fieldGroup(
        "prood-dev-start-status",
        t("settings.startStatusLabel"),
        startSelect,
      ),
      el("button", {
        type: "submit",
        cls: "prood-btn-primary",
        disabled: !editable,
        attrs: {
          [devInfo.dev ? "data-proj-dev-save" : "data-proj-dev-enable"]: true,
        },
        text: submitText,
      }),
    ),
  );


  const project = opts.project;
  return layout(() => {
    const wrap = el("div", { cls: "prood-stack" });
    wrap.append(
      renderCustomFieldsSettingsSection({
        project,
        ...(opts.userId ? { userId: opts.userId } : {}),
        i18n: opts.i18n,
        canManage:
          canManage &&
          project.archivedAt == null &&
          project.deletedAt == null,
        onChanged: opts.onCustomFieldsChanged,
      }),
    );
    if (opts.workspaceId) {
      wrap.append(
        renderWorkspaceCustomFieldsSection({
          workspaceId: opts.workspaceId,
          workspaceRole: opts.workspaceRole,
          i18n: opts.i18n,
          onChanged: () => opts.onCustomFieldsChanged?.(),
        }),
      );
    }
    return wrap;
  });
}
