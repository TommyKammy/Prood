import type { CustomFieldDefinitionDto, ProjectDto } from "@prood/contracts";
import type { UserId } from "@prood/domain";
import { alertBanner, el } from "./dom.js";
import { fieldUndoToast, removeProjectField } from "./custom-field-removal.js";
import { fieldDialog, fieldDraft, fieldForm } from "./custom-field-editor.js";
import type { I18nInstance } from "./i18n/messages.js";
import { captureFocusState, restoreFocusState } from "./realtime.js";
import {
  listCustomFields,
  reorderCustomFields,
  restoreCustomField,
} from "./task-api.js";

export interface CustomFieldsSettingsSectionOptions {
  project: ProjectDto;
  userId?: UserId;
  i18n: I18nInstance;
  canManage: boolean;
  onChanged?: (clearedFilters?: boolean) => void;
}

let pendingUndo: { key: string; toast: HTMLElement } | undefined;
const createDraftByKey = new Map<string, ReturnType<typeof fieldDraft>>();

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
  let draft = createDraftByKey.get(draftKey) ?? fieldDraft();
  const changed = (clearedFilters = false) => {
    void reload();
    onChanged?.(clearedFilters);
  };

  function offerUndo(field: CustomFieldDefinitionDto, clearedFilters = false) {
    pendingUndo?.toast.remove();
    const toast = fieldUndoToast(field, t, {
      clearedFilters, remove: added => remove(added, true), restored: () => changed(),
      dismiss: current => { if (pendingUndo?.toast === current) pendingUndo = undefined; },
    });
    pendingUndo = { key: draftKey, toast };
    container.append(toast);
    changed(clearedFilters);
  }
  function remove(field: CustomFieldDefinitionDto, undoCreation = false) {
    removeProjectField(project, field, t, offerUndo, { undoCreation });
  }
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
                cls: "prood-btn-secondary prood-btn-compact", disabled: busy,
                attrs: { "data-cf-edit": field.id }, text: t("cf.edit"),
                on: { click: () => {
                  const box = fieldDialog(t("cf.edit"));
                  box.close.setAttribute("aria-label", t("action.cancel"));
                  box.body.append(fieldForm({
                    project, t, field, busy: box.busy, cancel: () => box.dialog.close(),
                    saved: () => { box.dialog.close(); changed(); },
                  }));
                  box.body.querySelector<HTMLInputElement>("[data-cf-name]")?.focus();
                } },
              }),
              el("button", {
                cls: "prood-btn-secondary prood-btn-compact", disabled: busy,
                attrs: { "data-cf-delete": field.id }, text: t("settings.customFieldsDelete"),
                on: { click: () => remove(field) },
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
      nodes.push(fieldForm({
        project, t, draft, disabled: busy || !loaded,
        onInput: () => createDraftByKey.set(draftKey, draft),
        saved: field => {
          draft = fieldDraft();
          createDraftByKey.delete(draftKey);
          paint();
          offerUndo(field);
        },
      }));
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
                  if (pendingUndo?.key === draftKey && pendingUndo.toast.dataset.cfFieldToast === field.id) {
                    pendingUndo.toast.remove();
                    pendingUndo = undefined;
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

    if (canManage && pendingUndo?.key === draftKey) nodes.push(pendingUndo.toast);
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
