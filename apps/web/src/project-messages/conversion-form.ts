import type { ProjectMemberDto, ProjectSectionDto } from "@prood/contracts";
import type { ProjectMessageReplyId, SectionId, UserId } from "@prood/domain";
import { el } from "../dom.js";
import type { Translate } from "./context.js";

export interface ConversionTarget {
  expectedVersion: number;
  replyId?: ProjectMessageReplyId;
  title: string;
  sectionId: SectionId | "";
  assigneeId: UserId | "";
  dueOn: string;
}

export function populateAssigneeOptions(
  selectEl: HTMLSelectElement,
  selectedValue: UserId | "",
  members: ProjectMemberDto[],
  t: Translate,
) {
  selectEl.replaceChildren(
    el("option", { val: "", text: t("messages.convertAssigneeNone") }),
    ...members.map((m) => {
      const opt = el("option", {
        val: m.userId,
        text: m.displayName,
      }) as HTMLOptionElement;
      if (selectedValue === m.userId) opt.selected = true;
      return opt;
    }),
  );
}

export function renderConversionForm(options: {
  target: ConversionTarget;
  sections: readonly ProjectSectionDto[];
  members: ProjectMemberDto[];
  t: Translate;
  isBusy: () => boolean;
  onSubmit: () => void;
  onCancel: () => void;
}): HTMLElement {
  const { target, sections, t, isBusy } = options;
  const convertBusy = isBusy();
  const titleInput = el("input", {
    type: "text",
    cls: "prood-input",
    val: target.title,
    disabled: convertBusy,
    attrs: {
      "aria-label": t("messages.convertTitleLabel"),
      "data-message-convert-title": "true",
      maxlength: "200",
    },
  }) as HTMLInputElement;
  titleInput.addEventListener("input", () => {
    if (isBusy()) return;
    target.title = titleInput.value;
  });

  const sectionSelect = el("select", {
    cls: "prood-input",
    disabled: convertBusy,
    attrs: {
      "aria-label": t("messages.convertSectionLabel"),
      "data-message-convert-section": "true",
    },
  }) as HTMLSelectElement;
  sectionSelect.append(
    el("option", { val: "", text: t("messages.convertSectionNone") }),
  );
  for (const sec of sections) {
    const opt = el("option", {
      val: sec.id,
      text: sec.name,
    }) as HTMLOptionElement;
    if (target.sectionId === sec.id) opt.selected = true;
    sectionSelect.append(opt);
  }
  sectionSelect.addEventListener("change", () => {
    if (isBusy()) return;
    target.sectionId = sectionSelect.value as SectionId | "";
  });

  const assigneeSelect = el("select", {
    cls: "prood-input",
    disabled: convertBusy,
    attrs: {
      "aria-label": t("messages.convertAssigneeLabel"),
      "data-message-convert-assignee": "true",
    },
  }) as HTMLSelectElement;
  populateAssigneeOptions(assigneeSelect, target.assigneeId, options.members, t);
  assigneeSelect.addEventListener("change", () => {
    if (isBusy()) return;
    target.assigneeId = assigneeSelect.value as UserId | "";
  });

  const dueInput = el("input", {
    type: "date",
    cls: "prood-input",
    val: target.dueOn,
    disabled: convertBusy,
    attrs: {
      "aria-label": t("messages.convertDueLabel"),
      "data-message-convert-due": "true",
    },
  }) as HTMLInputElement;
  dueInput.addEventListener("input", () => {
    if (isBusy()) return;
    target.dueOn = dueInput.value;
  });

  return el(
    "form",
    {
      cls: "prood-messages-convert-form",
      attrs: { "data-message-convert-form": "true" },
      on: {
        submit: (ev: Event) => {
          ev.preventDefault();
          options.onSubmit();
        },
      },
    },
    el("div", { cls: "prood-messages-convert-heading", text: t("messages.convertHeading") }),
    titleInput,
    el(
      "div",
      { cls: "prood-messages-convert-grid" },
      el("label", { cls: "prood-messages-field" }, el("span", { text: t("messages.convertSectionLabel") }), sectionSelect),
      el("label", { cls: "prood-messages-field" }, el("span", { text: t("messages.convertAssigneeLabel") }), assigneeSelect),
      el("label", { cls: "prood-messages-field" }, el("span", { text: t("messages.convertDueLabel") }), dueInput),
    ),
    el(
      "div",
      { cls: "prood-messages-composer-actions" },
      el("button", {
        type: "submit",
        cls: "prood-btn-primary prood-btn-compact",
        disabled: convertBusy,
        text: t(convertBusy ? "messages.converting" : "messages.convertSubmit"),
        attrs: { "data-message-convert-submit": "true" },
      }),
      el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        disabled: convertBusy,
        text: t("messages.cancel"),
        on: {
          click: options.onCancel,
        },
      }),
    ),
  );
}
