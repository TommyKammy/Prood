import type { ProjectStatusDto } from "@prood/contracts";
import { MAX_CUSTOM_FIELD_OPTIONS, type CustomFieldOptionColor, type StatusCategory } from "@prood/domain";
import { el, type ElOptions } from "./dom.js";

// Only the presentation is shared. Callers retain the original IDs, empty
// value conventions, version checks and mutation endpoints.
export interface SingleChoice {
  id: string;
  label: string;
  color: CustomFieldOptionColor;
  archived?: boolean;
}

export const statusColors: Record<StatusCategory, CustomFieldOptionColor> = {
  todo: "slate", in_progress: "indigo", done: "green",
};

export function statusChoices(statuses: readonly ProjectStatusDto[]) {
  return [...statuses].sort((a, b) => a.position - b.position).map(status => ({
    id: status.id, label: status.name, color: status.color ?? statusColors[status.category],
  }));
}

export function choiceTag(choice: SingleChoice | undefined, archivedLabel: string) {
  if (!choice) return el("span", { cls: "prood-cf-display is-empty", text: "—" });
  const label = choice.label + (choice.archived ? " · " + archivedLabel : "");
  return el("span", {
    cls: "prood-cf-tag", text: choice.label,
    attrs: { "data-cf-color": choice.color, title: label, "data-retired": choice.archived || undefined },
  });
}

export function syncChoiceColor(select: HTMLSelectElement) {
  const color = select.selectedOptions[0]?.dataset.choiceColor;
  if (color) select.dataset.choiceColor = color;
  else delete select.dataset.choiceColor;
}

export function singleSelect(
  choices: readonly SingleChoice[],
  value: string | null,
  options: ElOptions & {
    unset: string | null;
    emptyValue?: string;
    archivedLabel?: string;
    addStatus?: { label: string; open: () => void };
  },
): HTMLSelectElement {
  const { unset, emptyValue = "", archivedLabel, addStatus, ...props } = options;
  const select = el("select", {
    ...props, cls: (props.cls ?? "prood-select") + " prood-single-select",
  });
  if (unset !== null) select.append(el("option", { val: emptyValue, text: unset }));
  let selected: string | undefined;
  for (const choice of choices) {
    if (choice.archived && choice.id !== value) continue;
    if (choice.id === value) selected = choice.id;
    select.append(el("option", {
      val: choice.id, text: choice.label + (choice.archived && archivedLabel ? " · " + archivedLabel : ""),
      disabled: !!choice.archived, attrs: { "data-choice-color": choice.color },
    }));
  }
  // Optional fields fall back to Unset. The create form has no Unset
  // choice and keeps the native first-option default for a new task.
  if (selected !== undefined || unset !== null) select.value = selected ?? emptyValue;
  if (addStatus && choices.length && choices.length < MAX_CUSTOM_FIELD_OPTIONS) {
    // A command is never a status value. Restore the selection before task,
    // draft or bulk change handlers can observe the command.
    const command = "__add_status__";
    let prior = select.value;
    select.append(el("option", { val: command, text: "＋ " + addStatus.label }));
    select.addEventListener("focus", () => { if (select.value !== command) prior = select.value; });
    select.addEventListener("input", e => {
      if (select.value === command) e.stopImmediatePropagation();
    }, true);
    select.addEventListener("change", e => {
      if (select.value !== command) { prior = select.value; return; }
      e.stopImmediatePropagation();
      select.value = prior;
      addStatus.open();
    }, true);
  }
  syncChoiceColor(select);
  select.addEventListener("change", () => syncChoiceColor(select));
  return select;
}
