import { PROJECT_COLORS, type ProjectColor } from "@prood/domain";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";

export function projectColorPicker(
  t: I18nInstance["t"],
  selected: ProjectColor | "",
  disabled: boolean,
  onChange: (color: ProjectColor | "") => void,
): HTMLFieldSetElement {
  return el(
    "fieldset",
    { cls: "prood-settings-palette" },
    el("legend", { cls: "prood-label", text: t("settings.projectColorLabel") }),
    el(
      "div",
      { cls: "prood-avatar-swatch-list" },
      ...(["", ...PROJECT_COLORS] as const).map((color) => {
        const label = t(color ? `project.color.${color}` : "project.color.none");
        return el("input", {
          type: "radio",
          cls: "prood-project-color-dot",
          val: color,
          checked: selected === color,
          disabled,
          attrs: {
            name: "project-color",
            "data-proj-edit-color": color,
            "data-project-color": color,
            "aria-label": label,
            title: label,
          },
          on: { change: () => onChange(color) },
        });
      }),
    ),
  );
}
