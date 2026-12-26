import { alertBanner, el } from "../dom.js";
import type { SettingsPanelOptions } from "./options.js";

type Options = Pick<SettingsPanelOptions,
  | "i18n"
  | "onSaveWorkspaceSettings"
  | "onWorkspaceDevDraftChange"
  | "savingWorkspace"
  | "workspaceDevDraft"
  | "workspaceNotice"
  | "workspaceRole"
  | "workspaceSettings"
>;

export function renderWorkspaceSettings(opts: Options) {
  const { t } = opts.i18n;
  const isWsAdmin = opts.workspaceRole === "admin";
  const canEditWs =
    isWsAdmin && opts.workspaceSettings !== null && !opts.savingWorkspace;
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
  return wsSection;
}
