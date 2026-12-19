import type {
  CloneProjectResponse,
  ProjectDto,
  ProjectReuseCountsDto,
  ProjectReusePreviewResponse,
  ProjectTemplateDto,
  ProjectTemplateVersionDiffDto,
} from "@prood/contracts";
import {
  MAX_PROJECT_NAME_LENGTH,
  MAX_TEMPLATE_CHANGE_NOTE_LENGTH,
  type ProjectTemplateVisibility,
  type ProjectVisibility,
} from "@prood/domain";
import {
  cloneProject,
  listProjectTemplateVersions,
  previewCloneProject,
  updateProjectTemplate,
} from "./api.js";
import { alertBanner, el, fieldGroup } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";
import { isImeComposing } from "./ime.js";

function renderCountsGrid(
  t: I18nInstance["t"],
  counts: ProjectReuseCountsDto,
): HTMLElement {
  const items: Array<[string, number]> = [
    [t("reuse.count.statuses"), counts.statusesCount],
    [t("reuse.count.sections"), counts.sectionsCount],
    [t("reuse.count.tasks"), counts.tasksCount],
    [t("reuse.count.subtasks"), counts.subtasksCount],
    [t("reuse.count.dependencies"), counts.dependenciesCount],
    [t("reuse.count.customFields"), counts.customFieldsCount],
    [t("reuse.count.libraryFields"), counts.libraryLinkedFieldsCount],
    [t("reuse.count.viewTabs"), counts.viewTabsCount],
    [t("reuse.count.automations"), counts.automationRulesCount],
  ];
  return el(
    "dl",
    { cls: "prood-reuse-preview-grid" },
    ...items.map(([label, value]) =>
      el(
        "div",
        { cls: "prood-reuse-metric" },
        el("dt", { text: label }),
        el("dd", { text: String(value) }),
      ),
    ),
  );
}

export function renderReusePreviewBox(
  i18n: I18nInstance,
  preview: ProjectReusePreviewResponse,
  testId?: string,
): HTMLElement {
  const { t } = i18n;
  const excludedLabels: Record<string, string> = {
    personalLayouts: t("reuse.excluded.personalLayouts"),
    assignees: t("reuse.excluded.assignees"),
    comments: t("reuse.excluded.comments"),
    approvals: t("reuse.excluded.approvals"),
    workLogs: t("reuse.excluded.workLogs"),
    notesAndAttachments: t("reuse.excluded.notesAndAttachments"),
    httpCredentialsAndDelegations: t("reuse.excluded.httpCredentialsAndDelegations"),
  };
  return el(
    "div",
    {
      cls: "prood-reuse-preview-box",
      attrs: testId ? { "data-testid": testId } : {},
    },
    el("strong", { text: t("reuse.previewTitle") }),
    renderCountsGrid(t, preview.counts),
    preview.counts.automationRulesCount > 0
      ? el("p", {
          cls: "prood-reuse-warning",
          attrs: { "data-testid": "reuse-paused-automation-notice" },
          text: t("reuse.pausedAutomationNotice"),
        })
      : null,
    ...preview.warnings
      .filter((w) => w.code !== "automations_require_reapproval")
      .map((w) =>
        el("p", { cls: "prood-reuse-warning", text: w.message ?? w.code }),
      ),
    el("strong", { text: t("reuse.excludedTitle") }),
    el(
      "ul",
      {
        cls: "prood-reuse-excluded",
        attrs: { "data-testid": "reuse-excluded-list" },
      },
      ...preview.excludedItems.map((key) =>
        el("li", { text: excludedLabels[key] ?? key }),
      ),
    ),
  );
}

function renderDiffBadges(
  t: I18nInstance["t"],
  diff: ProjectTemplateVersionDiffDto,
): HTMLElement {
  const badges: HTMLElement[] = [];
  const pushCount = (labelKey: string, added: number, removed: number) => {
    const label = t(labelKey as Parameters<typeof t>[0]);
    if (added > 0) {
      badges.push(
        el("span", {
          cls: "prood-reuse-badge is-added",
          text: `${label} ${t("reuse.diff.added", { count: added })}`,
        }),
      );
    }
    if (removed > 0) {
      badges.push(
        el("span", {
          cls: "prood-reuse-badge is-removed",
          text: `${label} ${t("reuse.diff.removed", { count: removed })}`,
        }),
      );
    }
  };
  pushCount("reuse.diff.sections", diff.sectionsAdded, diff.sectionsRemoved);
  pushCount("reuse.diff.tasks", diff.tasksAdded, diff.tasksRemoved);
  pushCount("reuse.diff.customFields", diff.customFieldsAdded, diff.customFieldsRemoved);
  if (diff.customFieldsChanged > 0) {
    badges.push(
      el("span", {
        cls: "prood-reuse-badge is-accent",
        text: `${t("reuse.diff.customFields")} (${diff.customFieldsChanged})`,
      }),
    );
  }
  if (diff.viewTabsChanged) {
    badges.push(
      el("span", {
        cls: "prood-reuse-badge is-accent",
        text: t("reuse.diff.viewTabs"),
      }),
    );
  }
  pushCount("reuse.diff.dependencies", diff.dependenciesAdded, diff.dependenciesRemoved);
  pushCount("reuse.diff.automations", diff.automationsAdded, diff.automationsRemoved);
  if (diff.visibilityChanged) {
    badges.push(
      el("span", {
        cls: "prood-reuse-badge is-accent",
        text: t("reuse.diff.visibilityChanged"),
      }),
    );
  }
  if (badges.length === 0) {
    badges.push(
      el("span", { cls: "prood-reuse-badge", text: t("reuse.diff.noChanges") }),
    );
  }
  return el("div", { cls: "prood-reuse-meta-row" }, ...badges);
}

function attachModalCloseReset(dialog: HTMLDialogElement) {
  dialog.addEventListener("close", () => {
    dialog.returnValue = "";
    dialog.remove();
  });
}

function makeCheckboxRow(
  label: string,
  checked: boolean,
  testId: string,
  onChange?: (val: boolean) => void,
): { row: HTMLLabelElement; input: HTMLInputElement } {
  const input = el("input", {
    type: "checkbox",
    checked,
    attrs: { "data-testid": testId },
    on: {
      change: () => onChange?.(input.checked),
    },
  });
  const row = el("label", { cls: "prood-checkbox-row" }, input, el("span", { text: label }));
  return { row, input };
}

export interface OpenCloneProjectDialogOptions {
  project: ProjectDto;
  i18n: I18nInstance;
  onCloned: (result: CloneProjectResponse) => void;
}

export function openCloneProjectDialog(opts: OpenCloneProjectDialogOptions): void {
  const { t } = opts.i18n;
  const titleId = "prood-clone-dialog-title";
  const previewContainer = el("div", {
    text: t("reuse.previewLoading"),
    attrs: { "data-testid": "clone-preview-container" },
  });
  const errorBox = el("div");

  let submitting = false;
  let composing = false;

  const nameInput = el("input", {
    id: "prood-clone-name",
    type: "text",
    cls: "prood-input",
    required: true,
    val: `${opts.project.name} (Copy)`,
    attrs: {
      maxlength: MAX_PROJECT_NAME_LENGTH,
      autofocus: true,
      "data-testid": "clone-name-input",
    },
  });

  const visSelect = el(
    "select",
    {
      id: "prood-clone-visibility",
      cls: "prood-select",
      attrs: { "data-testid": "clone-visibility-select" },
    },
    el("option", {
      val: "workspace",
      text: t("project.visibility.workspace"),
      selected: opts.project.visibility === "workspace",
    }),
    el("option", {
      val: "private",
      text: t("project.visibility.private"),
      selected: opts.project.visibility === "private",
    }),
  );
  visSelect.value = opts.project.visibility;

  const baseDateInput = el("input", {
    id: "prood-clone-base-date",
    type: "date",
    cls: "prood-input",
    attrs: { "data-testid": "clone-base-date-input" },
  });

  const depsToggle = makeCheckboxRow(
    t("reuse.includeDependencies"),
    true,
    "clone-include-dependencies",
  );
  const tasksToggle = makeCheckboxRow(
    t("reuse.includeTasks"),
    true,
    "clone-include-tasks",
    (checked) => {
      depsToggle.input.disabled = !checked;
      if (!checked) depsToggle.input.checked = false;
    },
  );
  const fieldsToggle = makeCheckboxRow(
    t("reuse.includeCustomFields"),
    true,
    "clone-include-custom-fields",
  );
  const tabsToggle = makeCheckboxRow(
    t("reuse.includeViewTabs"),
    true,
    "clone-include-view-tabs",
  );
  const autoToggle = makeCheckboxRow(
    t("reuse.includeAutomations"),
    true,
    "clone-include-automations",
  );

  const submitBtn = el("button", {
    type: "submit",
    cls: "prood-btn-primary",
    text: t("reuse.cloneSubmit"),
    attrs: { "data-testid": "clone-dialog-submit" },
  });
  const cancelBtn = el("button", {
    type: "button",
    cls: "prood-btn-secondary",
    text: t("action.cancel"),
    on: {
      click: () => {
        if (!submitting) dialog.close("cancel");
      },
    },
  });

  const form = el(
    "form",
    {
      cls: "prood-reuse-form",
      on: {
        compositionstart: () => {
          composing = true;
        },
        compositionend: () => {
          composing = false;
        },
        keydown: (ev) => {
          const kev = ev as KeyboardEvent;
          if (kev.key === "Enter" && (composing || isImeComposing(kev))) {
            kev.preventDefault();
          }
        },
        submit: (ev) => {
          ev.preventDefault();
          if (submitting || composing) return;
          const trimmedName = nameInput.value.trim();
          if (!trimmedName) return;
          submitting = true;
          submitBtn.disabled = true;
          submitBtn.textContent = t("reuse.cloning");
          cancelBtn.disabled = true;
          errorBox.replaceChildren();
          void cloneProject(opts.project.id, {
            name: trimmedName,
            visibility: visSelect.value as ProjectVisibility,
            includeSections: true,
            includeTasks: tasksToggle.input.checked,
            includeDependencies: tasksToggle.input.checked && depsToggle.input.checked,
            includeCustomFields: fieldsToggle.input.checked,
            includeViewTabs: tabsToggle.input.checked,
            includeAutomations: autoToggle.input.checked,
            ...(baseDateInput.value ? { baseDate: baseDateInput.value } : {}),
          }).then((res) => {
            submitting = false;
            submitBtn.disabled = false;
            submitBtn.textContent = t("reuse.cloneSubmit");
            cancelBtn.disabled = false;
            if (!res.ok) {
              const banner = alertBanner(t(res.messageKey as Parameters<typeof t>[0]));
              if (banner) errorBox.replaceChildren(banner);
              return;
            }
            dialog.close("cloned");
            opts.onCloned(res.data);
          });
        },
      },
    },
    previewContainer,
    fieldGroup("prood-clone-name", t("reuse.nameLabel"), nameInput),
    fieldGroup("prood-clone-visibility", t("reuse.visibilityLabel"), visSelect),
    fieldGroup(
      "prood-clone-base-date",
      t("reuse.baseDateLabel"),
      baseDateInput,
      "prood-field",
      el("span", { cls: "prood-count", text: t("reuse.baseDateHint") }),
    ),
    el(
      "fieldset",
      { cls: "prood-reuse-fieldset" },
      el("legend", { text: t("reuse.includeLegend") }),
      tasksToggle.row,
      depsToggle.row,
      fieldsToggle.row,
      tabsToggle.row,
      autoToggle.row,
    ),
    errorBox,
    el("div", { cls: "prood-reuse-form-actions" }, cancelBtn, submitBtn),
  );

  const dialog = el(
    "dialog",
    {
      cls: "prood-reuse-dialog",
      attrs: {
        "data-testid": "clone-project-dialog",
        "aria-labelledby": titleId,
      },
      on: {
        keydown: (ev) => ev.stopPropagation(),
        cancel: (ev) => {
          if (submitting) ev.preventDefault();
        },
      },
    },
    el(
      "div",
      { cls: "prood-dialog-head" },
      el("h2", { id: titleId, text: t("reuse.cloneDialogTitle") }),
      el("button", {
        type: "button",
        cls: "prood-icon-btn",
        text: "×",
        attrs: { "aria-label": t("action.close"), title: t("action.close") },
        on: {
          click: () => {
            if (!submitting) dialog.close("cancel");
          },
        },
      }),
    ),
    form,
  );
  attachModalCloseReset(dialog);
  document.body.appendChild(dialog);
  dialog.showModal();

  void previewCloneProject(opts.project.id).then((res) => {
    if (!dialog.isConnected) return;
    if (!res.ok) {
      const banner = alertBanner(t(res.messageKey as Parameters<typeof t>[0]));
      previewContainer.replaceChildren(...(banner ? [banner] : []));
      return;
    }
    previewContainer.replaceChildren(
      renderReusePreviewBox(opts.i18n, res.data, "clone-preview-summary"),
    );
  });
}

export interface OpenTemplateVersionsDialogOptions {
  template: ProjectTemplateDto;
  activeProject: ProjectDto | null;
  canEdit: boolean;
  i18n: I18nInstance;
  onUpdated: (tpl: ProjectTemplateDto) => void;
}

export function openTemplateVersionsDialog(
  opts: OpenTemplateVersionsDialogOptions,
): void {
  const { t } = opts.i18n;
  const titleId = "prood-template-versions-title";
  const body = el("div", {
    cls: "prood-reuse-form",
    text: t("reuse.previewLoading"),
  });

  const dialog = el(
    "dialog",
    {
      cls: "prood-reuse-dialog",
      attrs: {
        "data-testid": "template-versions-dialog",
        "aria-labelledby": titleId,
      },
      on: {
        keydown: (ev) => ev.stopPropagation(),
      },
    },
    el(
      "div",
      { cls: "prood-dialog-head" },
      el("h2", { id: titleId, text: t("reuse.templateVersionsTitle") }),
      el("button", {
        type: "button",
        cls: "prood-icon-btn",
        text: "×",
        attrs: { "aria-label": t("action.close"), title: t("action.close") },
        on: { click: () => dialog.close("close") },
      }),
    ),
    body,
  );
  attachModalCloseReset(dialog);
  document.body.appendChild(dialog);
  dialog.showModal();

  let statusMessage = "";
  let errorMessage = "";

  const loadAndRender = () => {
    void listProjectTemplateVersions(opts.template.id).then((res) => {
      if (!dialog.isConnected) return;
      if (!res.ok) {
        const banner = alertBanner(t(res.messageKey as Parameters<typeof t>[0]));
        body.replaceChildren(...(banner ? [banner] : []));
        return;
      }
      const data = res.data;
      const tpl = data.template;
      const feedback = alertBanner(errorMessage, statusMessage);

      const headerRow = el(
        "div",
        { cls: "prood-reuse-inline-row" },
        el("strong", { text: tpl.name }),
        el("span", {
          cls: "prood-reuse-badge is-accent",
          text: `v${tpl.latestVersion}`,
        }),
        el("span", {
          cls: "prood-reuse-badge",
          attrs: { "data-testid": "template-versions-visibility-badge" },
          text: t(`reuse.templateVisibility.${tpl.visibility}`),
        }),
      );

      let visRow: HTMLElement | null = null;
      if (opts.canEdit) {
        const visSelect = el(
          "select",
          {
            id: "prood-tpl-ver-visibility",
            cls: "prood-select",
            attrs: { "data-testid": "template-versions-visibility-select" },
          },
          el("option", {
            val: "workspace",
            text: t("reuse.templateVisibility.workspace"),
            selected: tpl.visibility === "workspace",
          }),
          el("option", {
            val: "private",
            text: t("reuse.templateVisibility.private"),
            selected: tpl.visibility === "private",
          }),
        );
        visSelect.value = tpl.visibility;
        visSelect.addEventListener("change", () => {
          const nextVis = visSelect.value as ProjectTemplateVisibility;
          visSelect.disabled = true;
          void updateProjectTemplate(tpl.id, {
            visibility: nextVis,
            expectedVersion: tpl.version,
          }).then((updRes) => {
            visSelect.disabled = false;
            if (!updRes.ok) {
              errorMessage = t(updRes.messageKey as Parameters<typeof t>[0]);
              statusMessage = "";
              loadAndRender();
              return;
            }
            errorMessage = "";
            statusMessage = t("reuse.templateVisibilityUpdated");
            opts.onUpdated(updRes.data.template);
            loadAndRender();
          });
        });
        visRow = fieldGroup(
          "prood-tpl-ver-visibility",
          t("reuse.templateVisibilityLabel"),
          visSelect,
        );
      }

      const derivedNotice = el("p", {
        cls: "prood-reuse-warning",
        attrs: { "data-testid": "template-derived-notice" },
        text: t("reuse.templateDerivedNotice", {
          total: data.totalDerivedProjectCount,
        }),
      });

      let publishForm: HTMLElement | null = null;
      if (opts.canEdit && opts.activeProject) {
        const noteInput = el("input", {
          id: "prood-tpl-change-note",
          type: "text",
          cls: "prood-input",
          placeholder: t("reuse.templateChangeNotePlaceholder"),
          attrs: {
            maxlength: MAX_TEMPLATE_CHANGE_NOTE_LENGTH,
            "data-testid": "template-publish-change-note",
          },
        });
        const tasksBox = makeCheckboxRow(
          t("reuse.includeTasks"),
          true,
          "tpl-pub-include-tasks",
        );
        const depsBox = makeCheckboxRow(
          t("reuse.includeDependencies"),
          true,
          "tpl-pub-include-deps",
        );
        tasksBox.input.addEventListener("change", () => {
          depsBox.input.disabled = !tasksBox.input.checked;
          if (!tasksBox.input.checked) depsBox.input.checked = false;
        });
        const cfBox = makeCheckboxRow(
          t("reuse.includeCustomFields"),
          true,
          "tpl-pub-include-cf",
        );
        const tabsBox = makeCheckboxRow(
          t("reuse.includeViewTabs"),
          true,
          "tpl-pub-include-tabs",
        );
        const autoBox = makeCheckboxRow(
          t("reuse.includeAutomations"),
          true,
          "tpl-pub-include-auto",
        );
        const pubBtn = el("button", {
          type: "submit",
          cls: "prood-btn-primary",
          text: t("reuse.templatePublishSubmit"),
          attrs: { "data-testid": "template-publish-submit" },
        });
        let composing = false;
        publishForm = el(
          "form",
          {
            cls: "prood-reuse-preview-box",
            attrs: { "data-testid": "template-publish-version-form" },
            on: {
              compositionstart: () => {
                composing = true;
              },
              compositionend: () => {
                composing = false;
              },
              keydown: (ev) => {
                const kev = ev as KeyboardEvent;
                if (kev.key === "Enter" && (composing || isImeComposing(kev))) {
                  kev.preventDefault();
                }
              },
              submit: (ev) => {
                ev.preventDefault();
                if (composing || !opts.activeProject) return;
                pubBtn.disabled = true;
                pubBtn.textContent = t("reuse.templatePublishing");
                void updateProjectTemplate(tpl.id, {
                  sourceProjectId: opts.activeProject.id,
                  includeTasks: tasksBox.input.checked,
                  includeDependencies: tasksBox.input.checked && depsBox.input.checked,
                  includeCustomFields: cfBox.input.checked,
                  includeViewTabs: tabsBox.input.checked,
                  includeAutomations: autoBox.input.checked,
                  ...(noteInput.value.trim()
                    ? { changeNote: noteInput.value.trim() }
                    : {}),
                  expectedVersion: tpl.version,
                }).then((updRes) => {
                  pubBtn.disabled = false;
                  pubBtn.textContent = t("reuse.templatePublishSubmit");
                  if (!updRes.ok) {
                    errorMessage = t(updRes.messageKey as Parameters<typeof t>[0]);
                    statusMessage = "";
                    loadAndRender();
                    return;
                  }
                  errorMessage = "";
                  statusMessage = t("reuse.templateUpdated");
                  opts.onUpdated(updRes.data.template);
                  loadAndRender();
                });
              },
            },
          },
          el("strong", { text: t("reuse.templatePublishHeading") }),
          fieldGroup(
            "prood-tpl-change-note",
            t("reuse.templateChangeNoteLabel"),
            noteInput,
          ),
          el(
            "fieldset",
            { cls: "prood-reuse-fieldset" },
            el("legend", { text: t("reuse.includeLegend") }),
            tasksBox.row,
            depsBox.row,
            cfBox.row,
            tabsBox.row,
            autoBox.row,
          ),
          el("div", { cls: "prood-reuse-form-actions" }, pubBtn),
        );
      }

      const versionList = el(
        "ul",
        {
          cls: "prood-reuse-version-list",
          attrs: { "data-testid": "template-version-list" },
        },
        ...data.versions.map((ver) =>
          el(
            "li",
            {
              cls: "prood-reuse-version-item",
              attrs: { "data-template-version": String(ver.version) },
            },
            el(
              "div",
              { cls: "prood-reuse-version-head" },
              el("span", {
                cls: "prood-reuse-badge is-accent",
                text: `v${ver.version}`,
              }),
              el("span", {
                cls: "prood-count",
                text: new Date(ver.createdAt).toLocaleString(
                  opts.i18n.getLocale(),
                ),
              }),
            ),
            el("p", {
              cls: "prood-reuse-version-note",
              text: ver.changeNote || t("reuse.templateInitialVersion"),
            }),
            ver.diffFromPrevious ? renderDiffBadges(t, ver.diffFromPrevious) : null,
          ),
        ),
      );

      body.replaceChildren(
        ...[headerRow, feedback, visRow, derivedNotice, versionList, publishForm].filter(
          (n): n is HTMLElement => n !== null,
        ),
      );
    });
  };

  loadAndRender();
}
