import type { ProjectDevSettingsResponse } from "@prood/contracts";
import { type StatusId } from "@prood/domain";
import { el, fieldGroup } from "../dom.js";
import type { SettingsPanelOptions } from "./options.js";

export function appendDevelopmentSettings(
  projSection: HTMLElement,
  opts: SettingsPanelOptions,
  devInfo: ProjectDevSettingsResponse,
  canManage: boolean,
): void {
  const { t } = opts.i18n;
  const editable = devInfo.allowed && canManage && !opts.savingProject;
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
}
