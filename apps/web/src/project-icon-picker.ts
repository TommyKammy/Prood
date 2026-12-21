import { el } from "./dom.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import { createNavIcon, type NavIconName } from "./nav-icons.js";

export const PROJECT_ICON_OPTIONS = [
  "",
  "rocket",
  "star",
  "folder",
  "list",
  "board",
  "timeline",
  "calendar",
  "dashboard",
  "notes",
  "automation",
  "dev-flow",
  "lock",
  "inbox",
  "home",
] as const;

export function projectIconPicker(
  t: I18nInstance["t"],
  selected: string,
  disabled: boolean,
  onChange: (icon: string) => void,
): HTMLFieldSetElement {
  const buttons: HTMLButtonElement[] = [];
  const optionSet = new Set<string>(PROJECT_ICON_OPTIONS);
  const legacyNote =
    selected && !optionSet.has(selected)
      ? el("p", {
          cls: "prood-count",
          attrs: { "data-proj-icon-legacy": selected },
          text: `${t("settings.projectIconLegacy")}: ${selected}`,
        })
      : null;

  for (const id of PROJECT_ICON_OPTIONS) {
    const isSelected = selected === id;
    const label = id
      ? t(`settings.projectIconOption.${id}` as MessageKey)
      : t("settings.projectIconNone");
    const iconName = (id === "folder" ? "portfolios" : id || "projects") as NavIconName;
    const button = el(
      "button",
      {
        type: "button",
        cls: isSelected ? "prood-icon-swatch is-active" : "prood-icon-swatch",
        disabled,
        attrs: {
          "data-proj-icon-option": id,
          "aria-pressed": String(isSelected),
          "aria-label": label,
          title: label,
        },
        on: {
          click: () => {
            if (disabled) return;
            for (const other of buttons) {
              const active = other === button;
              other.classList.toggle("is-active", active);
              other.setAttribute("aria-pressed", String(active));
            }
            if (legacyNote) legacyNote.hidden = true;
            onChange(id);
          },
        },
      },
      createNavIcon(iconName),
    );
    buttons.push(button);
  }

  return el(
    "fieldset",
    {
      cls: "prood-settings-icon-picker",
      attrs: { "data-proj-edit-icon": true },
    },
    el("legend", { cls: "prood-label", text: t("settings.projectIconLabel") }),
    el(
      "div",
      {
        cls: "prood-icon-swatch-list",
        attrs: { role: "group", "aria-label": t("settings.projectIconLabel") },
      },
      ...buttons,
    ),
    legacyNote,
  );
}
