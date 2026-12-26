import { el } from "../dom.js";
import type { SettingsPanelOptions } from "./options.js";
import { settingsRow } from "./row.js";

type Options = Pick<SettingsPanelOptions,
  | "i18n"
  | "onSelectLocale"
>;

export function renderLanguageSettings(opts: Options) {
  const { t } = opts.i18n;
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
  return languageSection;
}
