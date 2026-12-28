import type {
  CustomFieldDefinitionDto,
  ProjectDto,
  UpdateCustomFieldOptionInput,
  WorkspaceCustomFieldDto,
  WorkspaceCustomFieldImpactResponse,
} from "@prood/contracts";
import {
  CUSTOM_FIELD_OPTION_COLORS,
  CUSTOM_FIELD_TYPES,
  MAX_CUSTOM_FIELD_OPTIONS,
  MAX_CUSTOM_FIELD_UNIT_LENGTH,
  type CustomFieldOptionColor,
  type CustomFieldType,
  type UserId,
  type WorkspaceCustomFieldId,
  type WorkspaceId,
  type WorkspaceRole,
} from "@prood/domain";
import { alertBanner, el } from "./dom.js";
import { fieldUndoToast, removeProjectField } from "./custom-field-removal.js";
import { fieldDialog, fieldDraft, fieldForm } from "./custom-field-editor.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import { captureFocusState, restoreFocusState } from "./realtime.js";
import {
  createCustomField,
  createWorkspaceCustomField,
  deleteWorkspaceCustomField,
  getWorkspaceCustomFieldImpact,
  listCustomFields,
  listWorkspaceCustomFields,
  reorderCustomFields,
  restoreCustomField,
  updateWorkspaceCustomField,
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
  let libraryFields: WorkspaceCustomFieldDto[] = [];
  let selectedAdoptId = "";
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
                      fieldIds: reordered, expectedOrder: active.map(f => f.id),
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
                      fieldIds: reordered, expectedOrder: active.map(f => f.id),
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
              field.unit
                ? el("span", {
                    cls: "prood-cf-unit-pill prood-ml-xs",
                    text: field.unit,
                  })
                : null,
              el("span", {
                cls: "prood-cf-scope-badge prood-ml-xs",
                attrs: {
                  "data-testid": "project-cf-scope-badge",
                  "data-scope": field.libraryFieldId ? "library" : "project",
                },
                text: field.libraryFieldId
                  ? t("cf.scope.library")
                  : t("cf.scope.project"),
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
      const linkedLibraryIds = new Set(
        active.map((f) => f.libraryFieldId).filter((id): id is WorkspaceCustomFieldId => Boolean(id)),
      );
      const adoptable = libraryFields.filter((lf) => !lf.deletedAt && !linkedLibraryIds.has(lf.id));
      const adoptBox = el("div", {
        cls: "prood-cf-adopt-box",
        attrs: { "data-testid": "project-cf-adopt-library" },
      });
      adoptBox.append(el("strong", { text: t("cf.library.adoptHeading") }));
      if (adoptable.length === 0) {
        adoptBox.append(el("p", { cls: "prood-muted", text: t("cf.library.adoptEmpty") }));
      } else {
        if (!adoptable.some((lf) => lf.id === selectedAdoptId)) {
          selectedAdoptId = adoptable[0]!.id;
        }
        const select = el(
          "select",
          {
            cls: "prood-select",
            attrs: { "aria-label": t("cf.library.adoptHeading"), "data-testid": "project-cf-adopt-select" },
            on: { change: () => { selectedAdoptId = select.value; } },
          },
          ...adoptable.map((lf) =>
            el("option", {
              val: lf.id,
              selected: lf.id === selectedAdoptId,
              text: `${lf.name} (${t(`settings.customFieldsType.${lf.fieldType}` as never)}${lf.unit ? `, ${lf.unit}` : ""})`,
            }),
          ),
        );
        const adoptBtn = el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          disabled: busy,
          attrs: { "data-testid": "project-cf-adopt-btn" },
          text: t("cf.library.adopt"),
          on: {
            click: async () => {
              if (busy || !selectedAdoptId) return;
              busy = true;
              errorText = "";
              noticeText = "";
              paint();
              const res = await createCustomField(project.id, {
                libraryFieldId: selectedAdoptId as WorkspaceCustomFieldId,
                required: false,
              });
              busy = false;
              if (!res.ok) {
                errorText = t(res.messageKey as MessageKey);
                paint();
                return;
              }
              await reload();
              onChanged?.();
            },
          },
        });
        adoptBox.append(el("div", { cls: "prood-row prood-row-gap-xs prood-row-wrap" }, select, adoptBtn));
      }
      nodes.push(adoptBox);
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
    const [res, libRes] = await Promise.all([
      listCustomFields(project.id, true),
      listWorkspaceCustomFields(project.workspaceId),
    ]);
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
    if (libRes.ok && Array.isArray(libRes.data?.fields)) {
      libraryFields = libRes.data.fields;
    }
    paint();
  }

  paint();
  void reload();
  return container;
}

export interface WorkspaceCustomFieldsSectionOptions {
  workspaceId: WorkspaceId;
  workspaceRole: WorkspaceRole | null;
  i18n: I18nInstance;
  onChanged?: () => void;
}

/**
 * Renders the Workspace Custom Field Library management section (UX-188).
 * Kept inside this lazy-loaded settings module so the eager shell stays small.
 */
export function renderWorkspaceCustomFieldsSection(
  opts: WorkspaceCustomFieldsSectionOptions,
): HTMLElement {
  const { workspaceId, workspaceRole, i18n, onChanged } = opts;
  const { t } = i18n;
  const canManage = workspaceRole === "admin";
  const container = el("section", {
    cls: "prood-card prood-stack prood-workspace-cf-library",
    attrs: { "data-testid": "workspace-cf-library" },
  });

  let fields: WorkspaceCustomFieldDto[] = [];
  let loaded = false;
  let busy = false;
  let loadSeq = 0;
  let errorText = "";
  let noticeText = "";
  let impactById = new Map<WorkspaceCustomFieldId, WorkspaceCustomFieldImpactResponse>();
  let createName = "";
  let createType: CustomFieldType = "text";
  let createUnit = "";
  let createDesc = "";
  let createOptionsRaw = "";

  const paint = () => {
    if (typeof document === "undefined") return;
    const active = fields.filter((f) => !f.deletedAt);
    const nodes: Array<Node | null> = [
      el("h2", { cls: "prood-section-title", text: t("cf.library.heading") }),
      el("p", { cls: "prood-muted", text: t("cf.library.desc") }),
      alertBanner(errorText, noticeText),
    ];

    if (!loaded) {
      nodes.push(el("p", { cls: "prood-muted", text: t("auth.loading") }));
    } else if (active.length === 0) {
      nodes.push(el("p", { cls: "prood-muted", text: t("cf.library.empty") }));
    } else {
      const list = el("div", { cls: "prood-stack prood-stack-xs" });
      for (const field of active) {
        const optionSummary =
          field.options.length > 0
            ? ` (${field.options.filter((o) => !o.archived).map((o) => o.label).join(", ")})`
            : "";
        const impact = impactById.get(field.id);
        const actions = el(
          "div",
          { cls: "prood-row prood-row-gap-xs prood-row-wrap" },
          canManage
            ? el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                disabled: busy,
                attrs: { "data-testid": "workspace-cf-impact-btn", "data-wcf-impact": field.id },
                text: t("cf.library.impact"),
                on: {
                  click: async () => {
                    if (busy) return;
                    busy = true;
                    errorText = "";
                    paint();
                    const res = await getWorkspaceCustomFieldImpact(workspaceId, field.id);
                    busy = false;
                    if (!res.ok) {
                      errorText = t(res.messageKey as MessageKey);
                    } else {
                      impactById.set(field.id, res.data);
                    }
                    paint();
                  },
                },
              })
            : null,
          canManage
            ? el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                disabled: busy,
                attrs: { "data-wcf-edit": field.id },
                text: t("cf.edit"),
                on: {
                  click: () => {
                    const box = fieldDialog(`${t("cf.edit")}: ${field.name}`);
                    const editName = el("input", { cls: "prood-input", val: field.name, required: true, attrs: { maxlength: 80, "data-wcf-edit-name": true } });
                    const editDesc = el("textarea", { cls: "prood-input", val: field.description, attrs: { rows: 2, maxlength: 400 } });
                    const editUnit = el("input", { cls: "prood-input", val: field.unit ?? "", placeholder: t("cf.unit.placeholder"), attrs: { maxlength: MAX_CUSTOM_FIELD_UNIT_LENGTH } });
                    const editErr = el("div", { cls: "prood-auth-feedback", attrs: { role: "alert" } });
                    const editOpts: UpdateCustomFieldOptionInput[] = field.options.map((o) => ({
                      id: o.id, label: o.label, color: o.color, archived: o.archived,
                    }));
                    const optsBox = el("div", { cls: "prood-cf-options" });
                    const isSelect = field.fieldType === "single_select" || field.fieldType === "multi_select";
                    if (isSelect) {
                      for (const item of editOpts) {
                        const lbl = el("input", { cls: "prood-input", val: item.label, attrs: { maxlength: 60 } });
                        lbl.oninput = () => { item.label = lbl.value; };
                        const clr = el("select", { cls: "prood-select" },
                          ...CUSTOM_FIELD_OPTION_COLORS.map((c) => el("option", { val: c, text: t(`cf.${c}` as MessageKey), selected: c === (item.color ?? "slate") })),
                        );
                        clr.onchange = () => { item.color = clr.value as CustomFieldOptionColor; };
                        optsBox.append(el("div", { cls: "prood-cf-option" }, lbl, clr));
                      }
                    }
                    const form = el(
                      "form",
                      { cls: "prood-cf-form" },
                      el("label", { cls: "prood-cf-label" }, t("settings.customFieldsName"), editName),
                      field.fieldType === "number"
                        ? el("label", { cls: "prood-cf-label" }, t("cf.unit.label"), editUnit)
                        : null,
                      el("label", { cls: "prood-cf-label" }, t("cf.description"), editDesc),
                      isSelect ? optsBox : null,
                      editErr,
                      el("div", { cls: "prood-cf-actions" },
                        el("button", { type: "button", cls: "prood-btn-secondary", text: t("action.cancel"), on: { click: () => box.dialog.close() } }),
                        el("button", { type: "submit", cls: "prood-btn-primary", text: t("action.save"), attrs: { "data-wcf-save-btn": true } }),
                      ),
                    );
                    form.onsubmit = async (ev) => {
                      ev.preventDefault();
                      const res = await updateWorkspaceCustomField(workspaceId, field.id, {
                        expectedVersion: field.version,
                        name: editName.value.trim(),
                        description: editDesc.value.trim(),
                        ...(field.fieldType === "number" ? { unit: editUnit.value.trim() || null } : {}),
                        ...(isSelect ? { options: editOpts.map((o) => ({ ...o, label: o.label.trim() })) } : {}),
                      });
                      if (!res.ok) {
                        editErr.textContent = t(res.messageKey as MessageKey);
                        return;
                      }
                      box.dialog.close();
                      await reload();
                      onChanged?.();
                    };
                    box.body.append(form);
                  },
                },
              })
            : null,
          canManage
            ? el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                disabled: busy,
                attrs: { "data-testid": "workspace-cf-delete-btn", "data-wcf-delete": field.id },
                text: t("cf.library.unlinkDelete"),
                on: {
                  click: async () => {
                    if (busy) return;
                    busy = true;
                    errorText = "";
                    noticeText = "";
                    paint();
                    const res = await deleteWorkspaceCustomField(workspaceId, field.id, {
                      expectedVersion: field.version,
                      unlinkProjects: true,
                    });
                    busy = false;
                    if (!res.ok) {
                      errorText = t(res.messageKey as MessageKey);
                      paint();
                      return;
                    }
                    impactById.delete(field.id);
                    await reload();
                    onChanged?.();
                  },
                },
              })
            : null,
        );

        const row = el(
          "div",
          {
            cls: "prood-cf-library-row",
            attrs: { "data-wcf-row": field.id },
          },
          el(
            "div",
            { cls: "prood-row prood-row-between prood-row-wrap" },
            el(
              "span",
              {},
              el("strong", { text: field.name }),
              el("span", { cls: "prood-badge prood-badge-muted prood-ml-xs", text: t(`settings.customFieldsType.${field.fieldType}` as MessageKey) }),
              field.unit ? el("span", { cls: "prood-cf-unit-pill prood-ml-xs", text: field.unit }) : null,
              el("span", { cls: "prood-muted prood-ml-xs", text: t("cf.library.linkedCount", { count: field.linkedProjectCount }) }),
              optionSummary ? el("span", { cls: "prood-muted prood-ml-xs", text: optionSummary }) : null,
            ),
            actions,
          ),
          impact
            ? (() => {
                const hiddenCount = Math.max(
                  0,
                  impact.totalLinkedProjects - impact.linkedProjects.length,
                );
                return el(
                  "div",
                  {
                    cls: "prood-cf-library-impact",
                    attrs: { "data-testid": "workspace-cf-impact", "data-wcf-impact-panel": field.id },
                  },
                  el("p", {
                    text: t("cf.library.impactSummary", {
                      projects: impact.totalLinkedProjects,
                      values: impact.totalValueCount,
                      rules: impact.automationRuleCount,
                    }),
                  }),
                  hiddenCount > 0
                    ? el("p", { cls: "prood-muted", text: t("cf.library.hiddenProjects", { count: hiddenCount }) })
                    : null,
                  impact.linkedProjects.length > 0
                    ? el(
                        "ul",
                        { cls: "prood-cf-impact-list" },
                        ...impact.linkedProjects.map((lp) =>
                          el("li", { text: `${lp.projectName}: ${lp.valueCount}` }),
                        ),
                      )
                    : null,
                );
              })()
            : null,
        );
        list.append(row);
      }
      nodes.push(list);
    }

    if (canManage) {
      const nameInput = el("input", {
        cls: "prood-input",
        val: createName,
        required: true,
        attrs: { maxlength: 80, "data-testid": "workspace-cf-name-input" },
        on: { input: () => { createName = nameInput.value; } },
      });
      const typeSelect = el(
        "select",
        {
          cls: "prood-select",
          attrs: { "data-testid": "workspace-cf-type-select" },
          on: {
            change: () => {
              createType = typeSelect.value as CustomFieldType;
              unitLabel.hidden = createType !== "number";
              optLabel.hidden = createType !== "single_select" && createType !== "multi_select";
            },
          },
        },
        ...CUSTOM_FIELD_TYPES.map((ft) =>
          el("option", { val: ft, text: t(`settings.customFieldsType.${ft}` as MessageKey), selected: ft === createType }),
        ),
      );
      const unitInput = el("input", {
        cls: "prood-input",
        val: createUnit,
        placeholder: t("cf.unit.placeholder"),
        attrs: { maxlength: MAX_CUSTOM_FIELD_UNIT_LENGTH, "data-testid": "workspace-cf-unit-input" },
        on: { input: () => { createUnit = unitInput.value; } },
      });
      const unitLabel = el("label", { cls: "prood-cf-label" }, t("cf.unit.label"), unitInput);
      unitLabel.hidden = createType !== "number";
      const optInput = el("input", {
        cls: "prood-input",
        val: createOptionsRaw,
        placeholder: "High, Medium, Low",
        attrs: { "data-testid": "workspace-cf-options-input" },
        on: { input: () => { createOptionsRaw = optInput.value; } },
      });
      const optLabel = el("label", { cls: "prood-cf-label" }, t("cf.options"), optInput);
      optLabel.hidden = createType !== "single_select" && createType !== "multi_select";
      const descInput = el("input", {
        cls: "prood-input",
        val: createDesc,
        attrs: { maxlength: 400 },
        on: { input: () => { createDesc = descInput.value; } },
      });
      const form = el(
        "form",
        {
          cls: "prood-cf-form",
          attrs: { "data-testid": "workspace-cf-create-form" },
          on: {
            submit: async (ev) => {
              ev.preventDefault();
              if (busy) return;
              const trimmed = createName.trim();
              if (!trimmed) { nameInput.focus(); return; }
              const needsOpts = createType === "single_select" || createType === "multi_select";
              const parsedOpts = needsOpts
                ? createOptionsRaw
                    .split(/[,、]/)
                    .map((label, idx) => ({
                      label: label.trim(),
                      color: CUSTOM_FIELD_OPTION_COLORS[(idx + 2) % CUSTOM_FIELD_OPTION_COLORS.length]!,
                    }))
                    .filter((o) => o.label.length > 0)
                : [];
              if (needsOpts && parsedOpts.length === 0) {
                errorText = t("cf.optionError");
                paint();
                return;
              }
              busy = true;
              errorText = "";
              noticeText = "";
              paint();
              const res = await createWorkspaceCustomField(workspaceId, {
                name: trimmed,
                fieldType: createType,
                description: createDesc.trim(),
                ...(createType === "number" ? { unit: createUnit.trim() || null } : {}),
                ...(needsOpts ? { options: parsedOpts } : {}),
              });
              busy = false;
              if (!res.ok) {
                errorText = t(res.messageKey as MessageKey);
                paint();
                return;
              }
              createName = "";
              createUnit = "";
              createDesc = "";
              createOptionsRaw = "";
              await reload();
              onChanged?.();
            },
          },
        },
        el("div", { cls: "prood-cf-pair" },
          el("label", { cls: "prood-cf-label" }, t("settings.customFieldsName"), nameInput),
          el("label", { cls: "prood-cf-label" }, t("settings.customFieldsType"), typeSelect),
        ),
        unitLabel,
        optLabel,
        el("label", { cls: "prood-cf-label" }, t("cf.description"), descInput),
        el("div", { cls: "prood-cf-actions" },
          el("button", {
            type: "submit",
            cls: "prood-btn-primary",
            disabled: busy || !loaded,
            attrs: { "data-testid": "workspace-cf-create-btn" },
            text: t("cf.library.add"),
          }),
        ),
      );
      nodes.push(form);
    }

    container.replaceChildren(
      ...nodes.filter((n): n is Node => n !== null && n !== undefined),
    );
  };

  async function reload(): Promise<void> {
    const seq = ++loadSeq;
    const res = await listWorkspaceCustomFields(workspaceId);
    if (typeof document === "undefined" || seq !== loadSeq) return;
    loaded = true;
    if (res.ok && Array.isArray(res.data?.fields)) {
      fields = res.data.fields;
      errorText = "";
    } else if (!res.ok) {
      errorText = t(res.messageKey as MessageKey);
    }
    paint();
  }

  paint();
  void reload();
  return container;
}
