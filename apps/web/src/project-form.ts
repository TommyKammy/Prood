import type { ProjectVisibility } from "@prood/domain";
import { alertBanner, el, fieldGroup } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";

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
  onNameChange: (name: string) => void;
  onVisibilityChange: (visibility: ProjectVisibility) => void;
  onDevToggle: (enabled: boolean) => void;
  onPrefixChange: (prefix: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}

/**
 * New-project creation form. Loaded on demand when the user opens the form so
 * its markup and copy stay out of the eager shell critical path.
 */
export function renderNewProjectForm(
  opts: NewProjectFormOptions,
): HTMLFormElement {
  const { t } = opts.i18n;
  const isPendingDevRetry = opts.pendingDevRetry;
  const nameInput = el("input", {
    id: "prood-new-project-name",
    type: "text",
    required: !isPendingDevRetry,
    disabled: isPendingDevRetry || opts.creating,
    cls: "prood-input",
    placeholder: t("project.namePlaceholder"),
    val: opts.name,
    attrs: { "data-new-project-name": true },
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
      attrs: { minlength: 2, maxlength: 10, "data-new-project-prefix": true },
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

  return el(
    "form",
    {
      cls: "prood-sidebar-form",
      attrs: { "data-new-project-form": true },
      on: {
        submit: (event) => {
          event.preventDefault();
          opts.onSubmit();
        },
      },
    },
    fieldGroup("prood-new-project-name", t("project.nameLabel"), nameInput),
    fieldGroup(
      "prood-new-project-vis",
      t("project.visibilityLabel"),
      visSelect,
    ),
    devToggleRow,
    prefixRow,
    alertBanner(opts.error),
    el(
      "div",
      { cls: "prood-actions" },
      el("button", {
        type: "submit",
        cls: "prood-btn-primary",
        disabled: opts.creating,
        attrs: { "data-new-project-submit": true },
        text: t("project.createTitle"),
      }),
      el("button", {
        cls: "prood-btn-secondary",
        text: t("action.cancel"),
        on: { click: opts.onCancel },
      }),
    ),
  );
}
