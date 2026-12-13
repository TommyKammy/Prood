import type { ProjectMemberDto } from "@prood/contracts";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";

export function appendInlineAssigneeSelectOptions(
  select: HTMLSelectElement,
  members: readonly ProjectMemberDto[],
  selectedUserId: string,
  t: I18nInstance["t"],
): void {
  const options: HTMLOptionElement[] = [
    el("option", {
      val: "",
      text: t("taskPane.unassigned"),
      selected: selectedUserId === "",
    }),
    ...members.map((m) =>
      el("option", {
        val: m.userId,
        text: m.displayName,
        selected: selectedUserId === m.userId,
      }),
    ),
  ];
  if (
    selectedUserId !== "" &&
    !members.some((m) => m.userId === selectedUserId)
  ) {
    options.push(
      el("option", {
        val: selectedUserId,
        text: selectedUserId,
        selected: true,
      }),
    );
  }
  select.replaceChildren(...options);
  select.value = selectedUserId;
}
