import type { ProjectTemplateDto } from "@prood/contracts";
import {
  normalizeDevPrefix,
  type ProjectTemplateId,
  type ProjectVisibility,
} from "@prood/domain";
import { alertBanner, el, fieldGroup } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";
import { isImeComposing } from "./ime.js";

export interface NewProjectFormOptions {
  i18n: I18nInstance;
  name: string;
  visibility: ProjectVisibility;
  enableDev: boolean;
  prefix: string;
  creating: boolean;
  error: string;
  pendingDevRetry: boolean;
  showDevOptions: boolean;
  projectTemplates?: ProjectTemplateDto[];
  selectedTemplateId?: ProjectTemplateId | "";
  onTemplateChange?: (templateId: ProjectTemplateId | "") => void;
  baseDate?: string;
  onBaseDateChange?: (baseDate: string) => void;
  onNameChange: (name: string) => void;
  onVisibilityChange: (visibility: ProjectVisibility) => void;
  onDevToggle: (enabled: boolean) => void;
  onPrefixChange: (prefix: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

/** The shell shows the native dialog once its sidebar has been mounted. */
export function renderNewProjectDialog(
  opts: NewProjectFormOptions,
): HTMLDialogElement {
  const { t } = opts.i18n;
  const cancel = () => {
    if (!opts.creating) opts.onCancel();
  };
  return el(
    "dialog",
    {
      cls: "prood-project-dialog",
      attrs: {
        "data-new-project-dialog": true,
        "aria-labelledby": "prood-new-project-title",
        "aria-busy": String(opts.creating),
      },
      on: {
        cancel: (event) => {
          event.preventDefault();
          cancel();
        },
        // Workspace shortcuts must not fire while editing or tabbing.
        keydown: (event) => event.stopPropagation(),
      },
    },
    el(
      "div",
      { cls: "prood-dialog-head" },
      el("h2", { id: "prood-new-project-title", text: t("action.newProject") }),
      el("button", {
        cls: "prood-icon-btn",
        text: "×",
        disabled: opts.creating,
        attrs: {
          "data-new-project-close": true,
          "aria-label": t("action.close"),
          title: t("action.close"),
        },
        on: { click: cancel },
      }),
    ),
    renderNewProjectForm(opts),
  );
}

export function renderNewProjectForm(
  opts: NewProjectFormOptions,
): HTMLFormElement {
  const { t } = opts.i18n;
  const isPendingDevRetry = opts.pendingDevRetry;
  const editPrefix = isPendingDevRetry ||
    (opts.enableDev && !!opts.error && !!opts.name.trim() && !normalizeDevPrefix(opts.prefix));
  const nameInput = el("input", {
    id: "prood-new-project-name",
    type: "text",
    required: !isPendingDevRetry,
    disabled: isPendingDevRetry || opts.creating,
    cls: "prood-input",
    placeholder: t("project.namePlaceholder"),
    val: opts.name,
    attrs: { "data-new-project-name": true, autofocus: !editPrefix },
    on: {
      input: () => opts.onNameChange(nameInput.value),
    },
  });
  const visSelect = el(
    "select",
    {
      id: "prood-new-project-vis",
      cls: "prood-select",
      disabled: isPendingDevRetry || opts.creating,
      attrs: { "data-new-project-visibility": true },
    },
    ...(["workspace", "private"] as const).map((v) =>
      el("option", {
        val: v,
        text: t(`project.visibility.${v}`),
        selected: opts.visibility === v,
      }),
    ),
  );
  visSelect.addEventListener("change", () => {
    opts.onVisibilityChange(visSelect.value as ProjectVisibility);
  });

  let devToggleRow: HTMLElement | null = null;
  let prefixRow: HTMLElement | null = null;
  if (opts.showDevOptions) {
    const prefixInput = el("input", {
      id: "prood-new-project-prefix",
      type: "text",
      cls: "prood-input prood-mono",
      placeholder: t("settings.prefixPlaceholder"),
      val: opts.prefix,
      disabled: opts.creating || (!isPendingDevRetry && !opts.enableDev),
      required: isPendingDevRetry || opts.enableDev,
      attrs: {
        minlength: 2,
        maxlength: 10,
        "data-new-project-prefix": true,
        autofocus: editPrefix,
      },
      on: {
        input: () => opts.onPrefixChange(prefixInput.value),
      },
    });
    const devCheck = el("input", {
      type: "checkbox",
      checked: isPendingDevRetry || opts.enableDev,
      disabled: isPendingDevRetry || opts.creating,
      attrs: { "data-new-project-dev-toggle": true },
      on: {
        change: () => {
          opts.onDevToggle(devCheck.checked);
          prefixInput.disabled = opts.creating || !devCheck.checked;
          prefixInput.required = devCheck.checked;
        },
      },
    });
    devToggleRow = el(
      "label",
      { cls: "prood-checkbox-row" },
      devCheck,
      el("span", { text: t("project.enableDevCheckbox") }),
    );
    prefixRow = fieldGroup(
      "prood-new-project-prefix",
      t("settings.prefixLabel"),
      prefixInput,
    );
  }

  let templateRow: HTMLElement | null = null;
  let templatePreviewSlot: HTMLElement | null = null;
  const projectTemplates = opts.projectTemplates ?? [];
  if (!isPendingDevRetry && projectTemplates.length > 0 && opts.onTemplateChange) {
    const selectedTemplateId = opts.selectedTemplateId ?? "";
    const templateSelect = el(
      "select",
      {
        id: "prood-new-project-template",
        cls: "prood-select",
        disabled: opts.creating,
        attrs: { "data-new-project-template": true },
      },
      el("option", {
        val: "",
        text: t("newProject.templateNone"),
        selected: selectedTemplateId === "",
      }),
      ...projectTemplates.map((tpl) =>
        el("option", {
          val: tpl.id,
          text: tpl.name,
          selected: selectedTemplateId === tpl.id,
        }),
      ),
    );
    const previewSlot = el("div", {
      cls: "prood-reuse-template-preview",
      attrs: { "data-testid": "new-project-template-preview", hidden: true },
    });
    let currentBaseDate = opts.baseDate ?? "";
    const renderTemplatePreview = (tplId: ProjectTemplateId | "") => {
      const tpl = tplId ? projectTemplates.find((item) => item.id === tplId) : undefined;
      if (!tpl) {
        previewSlot.hidden = true;
        previewSlot.replaceChildren();
        return;
      }
      const p = tpl.payload;
      const subtaskCount = p.tasks.reduce((sum, task) => sum + task.subtasks.length, 0);
      const baseDateInput = el("input", {
        id: "prood-new-project-base-date",
        type: "date",
        cls: "prood-input",
        val: currentBaseDate,
        disabled: opts.creating,
        attrs: { "data-new-project-base-date": true },
        on: {
          change: () => {
            currentBaseDate = baseDateInput.value;
            opts.onBaseDateChange?.(currentBaseDate);
          },
          input: () => {
            currentBaseDate = baseDateInput.value;
            opts.onBaseDateChange?.(currentBaseDate);
          },
        },
      });
      const metrics: Array<[string, number]> = [
        [t("reuse.count.sections"), p.sections.length],
        [t("reuse.count.tasks"), p.tasks.length + subtaskCount],
        [t("reuse.count.dependencies"), p.dependencies?.length ?? 0],
        [t("reuse.count.customFields"), p.customFields?.length ?? 0],
        [t("reuse.count.viewTabs"), p.viewTabs?.length ?? 0],
        [t("reuse.count.automations"), p.automations?.length ?? 0],
      ];
      previewSlot.replaceChildren(
        ...[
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
          ),
          el(
            "dl",
            { cls: "prood-reuse-preview-grid" },
            ...metrics.map(([label, value]) =>
              el(
                "div",
                { cls: "prood-reuse-metric" },
                el("dt", { text: label }),
                el("dd", { text: String(value) }),
              ),
            ),
          ),
          (p.automations?.length ?? 0) > 0
            ? el("p", {
                cls: "prood-reuse-warning",
                attrs: { "data-testid": "new-project-paused-automation-notice" },
                text: t("reuse.pausedAutomationNotice"),
              })
            : null,
          fieldGroup(
            "prood-new-project-base-date",
            t("reuse.baseDateLabel"),
            baseDateInput,
            "prood-field",
            el("span", { cls: "prood-count", text: t("reuse.baseDateHint") }),
          ),
        ].filter((node): node is HTMLDivElement | HTMLDListElement | HTMLParagraphElement => node !== null),
      );
      previewSlot.hidden = false;
    };
    renderTemplatePreview(selectedTemplateId);
    templateSelect.addEventListener("change", () => {
      const nextId = (templateSelect.value as ProjectTemplateId | "") || "";
      renderTemplatePreview(nextId);
      opts.onTemplateChange?.(nextId);
    });
    templateRow = fieldGroup(
      "prood-new-project-template",
      t("newProject.templateLabel"),
      templateSelect,
    );
    templatePreviewSlot = previewSlot;
  }

  let composing = false;
  return el(
    "form",
    {
      cls: "prood-sidebar-form",
      attrs: { "data-new-project-form": true },
      on: {
        compositionstart: () => { composing = true; },
        compositionend: () => { composing = false; },
        keydown: (event) => {
          const key = event as KeyboardEvent;
          if (key.key === "Enter" && (composing || isImeComposing(key))) {
            key.preventDefault();
          }
        },
        submit: (event) => {
          event.preventDefault();
          if (!opts.creating && !composing) opts.onSubmit();
        },
      },
    },
    fieldGroup("prood-new-project-name", t("project.nameLabel"), nameInput),
    fieldGroup(
      "prood-new-project-vis",
      t("project.visibilityLabel"),
      visSelect,
    ),
    templateRow,
    templatePreviewSlot,
    devToggleRow
      ? el(
          "details",
          {
            attrs: {
              "data-new-project-advanced": true,
              open: opts.enableDev || isPendingDevRetry,
            },
          },
          el("summary", { text: t("newProject.advanced") }),
          devToggleRow,
          prefixRow,
        )
      : null,
    alertBanner(opts.error),
    el(
      "div",
      { cls: "prood-actions" },
      el("button", {
        cls: "prood-btn-secondary",
        text: t("action.cancel"),
        disabled: opts.creating,
        attrs: { "data-new-project-cancel": true },
        on: { click: opts.onCancel },
      }),
      el("button", {
        type: "submit",
        cls: "prood-btn-primary",
        disabled: opts.creating,
        attrs: { "data-new-project-submit": true },
        text: opts.creating
          ? t("workspace.creating")
          : t(isPendingDevRetry ? "newProject.retry" : "newProject.submit"),
      }),
    ),
  );
}
