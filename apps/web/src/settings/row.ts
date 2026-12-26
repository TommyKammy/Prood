import { el } from "../dom.js";

export function settingsRow(title: string, description: string, ...fields: HTMLElement[]) {
  return el(
    "section",
    { cls: "prood-settings-row" },
    el(
      "div",
      {},
      el("h2", { cls: "prood-view-subtitle", text: title }),
      el("p", { cls: "prood-count", text: description }),
    ),
    el("div", { cls: "prood-settings-fields" }, ...fields),
  );
}
