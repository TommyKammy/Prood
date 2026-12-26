import {
  MAX_PROJECT_DESCRIPTION_LENGTH,
  MAX_PROJECT_NAME_LENGTH,
  PROJECT_HEALTH_STATUSES,
  type ProjectHealthStatus,
  type ProjectVisibility,
  type WorkspaceId,
} from "@prood/domain";
import { renderCustomFieldsSettingsSection, renderWorkspaceCustomFieldsSection } from "../custom-fields-settings-section.js";
import { el, fieldGroup } from "../dom.js";
import { projectColorPicker } from "../project-color-picker.js";
import { projectIconPicker } from "../project-icon-picker.js";
import { openCloneProjectDialog } from "../project-reuse-dialogs.js";
import type { SettingsPanelOptions } from "./options.js";
import { settingsRow } from "./row.js";
import { appendDevelopmentSettings } from "./development.js";

function workspaceFields(opts: SettingsPanelOptions, workspaceId: WorkspaceId) {
  return renderWorkspaceCustomFieldsSection({
    workspaceId,
    workspaceRole: opts.workspaceRole,
    i18n: opts.i18n,
    onChanged: () => opts.onCustomFieldsChanged?.(),
  });
}

export function renderProjectSettings(opts: SettingsPanelOptions) {
  const { t } = opts.i18n;
  const projSection = el(
    "section",
    { cls: "prood-panel" },
    el("h2", { cls: "prood-view-subtitle", text: t("settings.projectTitle") }),
  );

  const general = el("div", { cls: "prood-settings-general" });
  const actions = el("div", { cls: "prood-settings-actions" });
  let lifecycle: HTMLElement | null = null;

  if (!opts.project || !opts.devSettings) {
    if (!opts.project || !opts.projectError) {
      const message = opts.project ? t("auth.loading") : t("project.selectPrompt");
      general.appendChild(el("p", { cls: "prood-count", text: message }));
      projSection.appendChild(el("p", {
        cls: "prood-count",
        text: opts.project ? message : t("settings.projectSelectPrompt"),
      }));
    }
    const workspaceId = opts.workspaceId;
    const createCustomFields = workspaceId ? () => workspaceFields(opts, workspaceId) : undefined;
    return { general, actions, lifecycle, projSection, createCustomFields };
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

  appendDevelopmentSettings(projSection, opts, devInfo, canManage);

  const project = opts.project;
  const createCustomFields = () => {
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
    if (opts.workspaceId) wrap.append(workspaceFields(opts, opts.workspaceId));
    return wrap;
  };
  return { general, actions, lifecycle, projSection, createCustomFields };
}
