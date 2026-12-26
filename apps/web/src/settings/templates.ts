import type { TaskTemplateDto } from "@prood/contracts";
import {
  MAX_TEMPLATE_CHANGE_NOTE_LENGTH,
  MAX_TEMPLATE_NAME_LENGTH,
  type ProjectTemplateVisibility,
  type UserId,
} from "@prood/domain";
import { previewProjectTemplate } from "../api.js";
import { alertBanner, el, fieldGroup } from "../dom.js";
import { openTemplateVersionsDialog, renderReusePreviewBox } from "../project-reuse-dialogs.js";
import { canWriteProject } from "../project-permissions.js";
import type { SettingsPanelOptions } from "./options.js";

type Options = Pick<SettingsPanelOptions,
  | "i18n"
  | "onCreateProjectTemplateFromActive"
  | "onCreateTaskTemplate"
  | "onDeleteProjectTemplate"
  | "onDeleteTaskTemplate"
  | "onProjectTemplateChangeNoteDraftChange"
  | "onProjectTemplateNameDraftChange"
  | "onProjectTemplateUpdated"
  | "onProjectTemplateVisibilityDraftChange"
  | "onTaskTemplateNameDraftChange"
  | "onTaskTemplateTitleDraftChange"
  | "project"
  | "projectTemplateChangeNoteDraft"
  | "projectTemplateNameDraft"
  | "projectTemplateVisibilityDraft"
  | "projectTemplates"
  | "savingTemplate"
  | "taskTemplateNameDraft"
  | "taskTemplateTitleDraft"
  | "taskTemplates"
  | "templateError"
  | "templateNotice"
  | "userId"
  | "workspaceRole"
>;

export function renderTemplateSettings(opts: Options) {
  const { t } = opts.i18n;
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
  return templatesSection;
}
