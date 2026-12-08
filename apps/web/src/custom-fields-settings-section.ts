import type { CustomFieldDefinitionDto, ProjectDto } from "@prood/contracts";
import {
  CUSTOM_FIELD_TYPES,
  type CustomFieldType,
  type UserId,
} from "@prood/domain";
import { alertBanner, el, fieldGroup } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";
import { captureFocusState, restoreFocusState } from "./realtime.js";
import {
  createCustomField,
  deleteCustomField,
  listCustomFields,
  reorderCustomFields,
  restoreCustomField,
} from "./task-api.js";

export interface CustomFieldsSettingsSectionOptions {
  project: ProjectDto;
  userId?: UserId;
  i18n: I18nInstance;
  canManage: boolean;
  onChanged?: () => void;
}

interface CustomFieldCreateDraft {
  name: string;
  type: CustomFieldType;
  options: string;
  required: boolean;
}

const createDraftByKey = new Map<string, CustomFieldCreateDraft>();

/**
 * Renders project custom-field management (list, create, reorder, soft-delete, restore).
 * Only imported by the lazy Settings panel so the eager shell stays under budget.
 */
export function renderCustomFieldsSettingsSection(
  opts: CustomFieldsSettingsSectionOptions,
): HTMLElement {
  const { project, i18n, canManage, onChanged } = opts;
  const { t } = i18n;
  const container = el("section", {
    cls: "prood-card prood-stack",
    attrs: { "data-settings-custom-fields": project.id },
  });

  let fields: CustomFieldDefinitionDto[] = [];
  let loaded = false;
  let busy = false;
  let loadSeq = 0;
  let isComposing = false;
  let pendingRenderAfterCompose = false;
  let errorText = "";
  let noticeText = "";
  const draftKey = `${project.workspaceId}:${project.id}:${opts.userId ?? ""}`;
  if (!canManage) {
    createDraftByKey.delete(draftKey);
  }
  const initialDraft = canManage ? createDraftByKey.get(draftKey) : undefined;
  let nameDraft = initialDraft?.name ?? "";
  let typeDraft: CustomFieldType = initialDraft?.type ?? "text";
  let optionsDraft = initialDraft?.options ?? "";
  let requiredDraft = initialDraft?.required ?? false;

  container.addEventListener("compositionstart", () => {
    isComposing = true;
  });
  container.addEventListener("compositionend", () => {
    isComposing = false;
    if (pendingRenderAfterCompose) {
      pendingRenderAfterCompose = false;
      paint();
    }
  });

  const syncDraft = () => {
    if (!canManage) return;
    if (
      !nameDraft &&
      typeDraft === "text" &&
      !optionsDraft &&
      !requiredDraft
    ) {
      createDraftByKey.delete(draftKey);
    } else {
      createDraftByKey.set(draftKey, {
        name: nameDraft,
        type: typeDraft,
        options: optionsDraft,
        required: requiredDraft,
      });
    }
  };

  const paint = () => {
    if (typeof document === "undefined") {
      return;
    }
    if (isComposing) {
      pendingRenderAfterCompose = true;
      return;
    }
    pendingRenderAfterCompose = false;
    const savedFocus = captureFocusState(container);
    const active = fields
      .filter((f) => f.deletedAt === null)
      .sort((a, b) => a.position - b.position);
    const deleted = fields.filter((f) => f.deletedAt !== null);

    const nodes: Array<Node | null> = [
      el("h2", {
        cls: "prood-section-title",
        text: t("settings.customFieldsTitle"),
      }),
      el("p", {
        cls: "prood-muted",
        text: t("settings.customFieldsDesc"),
      }),
      alertBanner(errorText, noticeText),
    ];

    if (!loaded) {
      nodes.push(el("p", { cls: "prood-muted", text: t("auth.loading") }));
    } else if (active.length === 0) {
      nodes.push(
        el("p", {
          cls: "prood-muted",
          attrs: { "data-cf-empty": true },
          text: t("settings.customFieldsEmpty"),
        }),
      );
    } else {
      const list = el("div", {
        cls: "prood-stack prood-stack-xs",
        attrs: { "data-cf-list": true },
      });
      active.forEach((field, idx) => {
        const optionSummary =
          field.options.length > 0
            ? ` (${field.options.map((o) => o.label).join(", ")})`
            : "";
        const rowActions = canManage
          ? el(
              "div",
              { cls: "prood-row prood-row-gap-xs" },
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                disabled: busy || idx === 0,
                attrs: { "data-cf-up": field.id },
                text: t("settings.customFieldsMoveUp"),
                on: {
                  click: async () => {
                    if (busy || idx === 0) return;
                    const reordered = active.map((f) => f.id);
                    const prev = reordered[idx - 1]!;
                    reordered[idx - 1] = field.id;
                    reordered[idx] = prev;
                    busy = true;
                    errorText = "";
                    noticeText = "";
                    paint();
                    const res = await reorderCustomFields(project.id, {
                      fieldIds: reordered,
                    });
                    busy = false;
                    if (!res.ok) {
                      errorText = t(res.messageKey as never);
                    } else {
                      await reload();
                      onChanged?.();
                      return;
                    }
                    paint();
                  },
                },
              }),
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                disabled: busy || idx === active.length - 1,
                attrs: { "data-cf-down": field.id },
                text: t("settings.customFieldsMoveDown"),
                on: {
                  click: async () => {
                    if (busy || idx >= active.length - 1) return;
                    const reordered = active.map((f) => f.id);
                    const next = reordered[idx + 1]!;
                    reordered[idx + 1] = field.id;
                    reordered[idx] = next;
                    busy = true;
                    errorText = "";
                    noticeText = "";
                    paint();
                    const res = await reorderCustomFields(project.id, {
                      fieldIds: reordered,
                    });
                    busy = false;
                    if (!res.ok) {
                      errorText = t(res.messageKey as never);
                    } else {
                      await reload();
                      onChanged?.();
                      return;
                    }
                    paint();
                  },
                },
              }),
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact prood-btn-danger",
                disabled: busy,
                attrs: { "data-cf-delete": field.id },
                text: t("settings.customFieldsDelete"),
                on: {
                  click: async () => {
                    if (busy) return;
                    busy = true;
                    errorText = "";
                    noticeText = "";
                    paint();
                    const res = await deleteCustomField(
                      project.id,
                      field.id,
                      field.version,
                    );
                    busy = false;
                    if (!res.ok) {
                      errorText = t(res.messageKey as never);
                    } else {
                      await reload();
                      onChanged?.();
                      return;
                    }
                    paint();
                  },
                },
              }),
            )
          : null;

        list.appendChild(
          el(
            "div",
            {
              cls: "prood-row prood-row-between prood-row-wrap",
              attrs: { "data-cf-def-row": field.id },
            },
            el(
              "span",
              {},
              el("strong", { text: field.name }),
              el("span", {
                cls: "prood-badge prood-badge-muted prood-ml-xs",
                text: t(`settings.customFieldsType.${field.fieldType}` as never),
              }),
              field.required
                ? el("span", {
                    cls: "prood-badge prood-ml-xs",
                    text: "*",
                  })
                : null,
              optionSummary
                ? el("span", { cls: "prood-muted prood-ml-xs", text: optionSummary })
                : null,
            ),
            rowActions,
          ),
        );
      });
      nodes.push(list);
    }

    if (canManage) {
      const nameInput = el("input", {
        id: "prood-cf-name",
        type: "text",
        cls: "prood-input",
        val: nameDraft,
        disabled: busy,
        attrs: { "data-cf-name": true },
        on: {
          input: () => {
            nameDraft = nameInput.value;
            syncDraft();
          },
        },
      });
      const typeSelect = el(
        "select",
        {
          id: "prood-cf-type",
          cls: "prood-input",
          disabled: busy,
          attrs: { "data-cf-type": true },
          on: {
            change: () => {
              typeDraft = typeSelect.value as CustomFieldType;
              syncDraft();
              paint();
            },
          },
        },
        ...CUSTOM_FIELD_TYPES.map((ft) =>
          el("option", {
            val: ft,
            text: t(`settings.customFieldsType.${ft}` as never),
            selected: ft === typeDraft,
          }),
        ),
      );
      const needsOptions =
        typeDraft === "single_select" || typeDraft === "multi_select";
      const optionsInput = el("input", {
        id: "prood-cf-options",
        type: "text",
        cls: "prood-input",
        val: optionsDraft,
        disabled: busy,
        attrs: { "data-cf-options": true, placeholder: "High, Medium, Low" },
        on: {
          input: () => {
            optionsDraft = optionsInput.value;
            syncDraft();
          },
        },
      });
      const requiredCheckbox = el("input", {
        type: "checkbox",
        disabled: busy,
        attrs: { "data-cf-required": true },
        on: {
          change: () => {
            requiredDraft = requiredCheckbox.checked;
            syncDraft();
          },
        },
      });
      requiredCheckbox.checked = requiredDraft;

      const form = el(
        "form",
        {
          cls: "prood-settings-form",
          attrs: { "data-cf-create-form": true },
          on: {
            submit: async (event) => {
              event.preventDefault();
              if (busy) return;
              const trimmedName = nameDraft.trim();
              if (!trimmedName) return;
              const parsedOptions = needsOptions
                ? optionsDraft
                    .split(",")
                    .map((s) => s.trim())
                    .filter(Boolean)
                    .map((label) => ({ label }))
                : undefined;
              busy = true;
              errorText = "";
              noticeText = "";
              paint();
              const res = await createCustomField(project.id, {
                name: trimmedName,
                fieldType: typeDraft,
                required: requiredDraft,
                ...(parsedOptions ? { options: parsedOptions } : {}),
              });
              busy = false;
              if (!res.ok) {
                errorText = t(res.messageKey as never);
                paint();
                return;
              }
              nameDraft = "";
              typeDraft = "text";
              optionsDraft = "";
              requiredDraft = false;
              createDraftByKey.delete(draftKey);
              await reload();
              onChanged?.();
            },
          },
        },
        fieldGroup("prood-cf-name", t("settings.customFieldsName"), nameInput),
        fieldGroup("prood-cf-type", t("settings.customFieldsType"), typeSelect),
        needsOptions
          ? fieldGroup(
              "prood-cf-options",
              t("settings.customFieldsOptions"),
              optionsInput,
            )
          : null,
        el(
          "label",
          { cls: "prood-checkbox-row" },
          requiredCheckbox,
          el("span", { text: t("settings.customFieldsRequired") }),
        ),
        el("button", {
          type: "submit",
          cls: "prood-btn-primary",
          disabled: busy,
          attrs: { "data-cf-create-btn": true },
          text: busy
            ? t("settings.customFieldsCreating")
            : t("settings.customFieldsCreate"),
        }),
      );
      nodes.push(form);
    }

    if (deleted.length > 0 && canManage) {
      const delSection = el(
        "div",
        {
          cls: "prood-stack prood-stack-xs",
          attrs: { "data-cf-deleted-list": true },
        },
        el("h3", {
          cls: "prood-view-subtitle",
          text: t("settings.customFieldsDeletedSection"),
        }),
        ...deleted.map((field) =>
          el(
            "div",
            {
              cls: "prood-row prood-row-between",
              attrs: { "data-cf-deleted-row": field.id },
            },
            el("span", { cls: "prood-muted", text: field.name }),
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              disabled: busy,
              attrs: { "data-cf-restore": field.id },
              text: t("settings.customFieldsRestore"),
              on: {
                click: async () => {
                  if (busy) return;
                  busy = true;
                  errorText = "";
                  noticeText = "";
                  paint();
                  const res = await restoreCustomField(
                    project.id,
                    field.id,
                    field.version,
                  );
                  busy = false;
                  if (!res.ok) {
                    errorText = t(res.messageKey as never);
                    paint();
                    return;
                  }
                  await reload();
                  onChanged?.();
                },
              },
            }),
          ),
        ),
      );
      nodes.push(delSection);
    }

    container.replaceChildren(
      ...nodes.filter((n): n is Node => n !== null && n !== undefined),
    );
    restoreFocusState(container, savedFocus);
  };

  async function reload(): Promise<void> {
    const seq = ++loadSeq;
    const res = await listCustomFields(project.id, true);
    if (typeof document === "undefined" || seq !== loadSeq) {
      return;
    }
    loaded = true;
    if (res.ok && Array.isArray(res.data?.fields)) {
      fields = res.data.fields;
      errorText = "";
    } else if (!res.ok) {
      errorText = t(res.messageKey as never);
    }
    paint();
  }

  paint();
  void reload();
  return container;
}
