import type { CustomFieldDefinitionDto, ProjectDto, UpdateCustomFieldOptionInput } from "@prood/contracts";
import {
  CUSTOM_FIELD_TYPES, CUSTOM_FIELD_OPTION_COLORS, MAX_CUSTOM_FIELD_OPTIONS,
  type CustomFieldType, type CustomFieldOptionColor,
} from "@prood/domain";
import { el } from "./dom.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import { isImeComposing } from "./ime.js";
import { createCustomField, updateCustomField, deleteCustomField, previewFieldDeletion } from "./task-api.js";

type Field = CustomFieldDefinitionDto;
type T = I18nInstance["t"];

export function fieldDraft(field?: Field) {
  return {
    name: field?.name ?? "", description: field?.description ?? "",
    type: field?.fieldType ?? "text" as CustomFieldType, required: !!field?.required,
    options: (field?.options ?? []).map(({ id, label, color, archived }) =>
      ({ id, label, color, archived })) as UpdateCustomFieldOptionInput[],
  };
}

export function fieldDialog(title: string, onClose?: () => void) {
  const dialog = el("dialog", { cls: "prood-cf-dialog", attrs: { "aria-label": title } });
  const body = el("div", { cls: "prood-cf-body" });
  const heading = el("h2", { text: title, cls: "prood-section-title" });
  const close = el("button", { cls: "prood-icon-btn", text: "×", attrs: { "aria-label": title } });
  close.onclick = () => dialog.close();
  dialog.append(el("div", { cls: "prood-cf-heading" }, heading, close), body);
  dialog.oncancel = e => { if (close.disabled) e.preventDefault(); };
  dialog.onclose = () => { dialog.remove(); onClose?.(); };
  dialog.addEventListener("keydown", e => {
    e.stopPropagation();
    if (e.key === "Escape" && isImeComposing(e)) e.preventDefault();
  });
  document.body.append(dialog);
  dialog.showModal();
  return { dialog, body, heading, close, busy: (value: boolean) => { close.disabled = value; } };
}

export function fieldForm(args: {
  project: ProjectDto; t: T; field?: Field; draft?: ReturnType<typeof fieldDraft>;
  onInput?: () => void; saved: (field: Field) => void;
  busy?: (saving: boolean) => void; disabled?: boolean; cancel?: () => void;
}) {
  const { project, t, field } = args;
  const draft = args.draft ?? fieldDraft(field);
  const form = el("form", { cls: "prood-cf-form",
    attrs: field ? { "data-cf-edit-form": field.id } : { "data-cf-create-form": true } });
  const name = el("input", { cls: "prood-input", val: draft.name, required: true,
    attrs: { "data-cf-name": true, maxlength: 80 } });
  const type = el("select", { cls: "prood-select", disabled: !!field, attrs: { "data-cf-type": true } },
    ...CUSTOM_FIELD_TYPES.map(v => el("option", { val: v, text: t(`settings.customFieldsType.${v}`), selected: v === draft.type })));
  const description = el("textarea", { cls: "prood-input", val: draft.description,
    attrs: { "data-cf-description": true, rows: 2, maxlength: 400 } });
  const required = el("input", { type: "checkbox", checked: draft.required, attrs: { "data-cf-required": true } });
  const options = el("div", { cls: "prood-cf-options" });
  const error = el("div", { cls: "prood-auth-feedback", attrs: { role: "alert" } });
  const submit = el("button", { type: "submit", cls: "prood-btn-primary",
    attrs: { [field ? "data-cf-update-btn" : "data-cf-create-btn"]: true },
    text: field ? t("action.save") : t("cf.add") });
  const controls = el("fieldset", { disabled: args.disabled });
  const label = (title: string, control: HTMLElement) => el("label", { cls: "prood-cf-label" }, title, control);
  controls.append(el("div", { cls: "prood-cf-pair" },
    label(t("settings.customFieldsName"), name), label(t("settings.customFieldsType"), type)),
    label(t("cf.description"), description), options,
    el("label", { cls: "prood-checkbox-row" }, required, t("settings.customFieldsRequired")),
    error, el("div", { cls: "prood-cf-actions" }, args.cancel && el("button", {
      cls: "prood-btn-secondary", text: t("action.cancel"), on: { click: args.cancel },
    }), submit));
  form.append(controls);
  const needsOptions = () => draft.type === "single_select" || draft.type === "multi_select";
  function sync() {
    draft.name = name.value;
    draft.description = description.value;
    draft.required = required.checked;
    draft.type = type.value as CustomFieldType;
    args.onInput?.();
  }
  form.oninput = sync;
  type.onchange = () => { sync(); paintOptions(); };
  required.onchange = sync;
  function paintOptions() {
    options.replaceChildren();
    options.hidden = !needsOptions();
    if (options.hidden) return;
    const list = draft.options;
    if (!list.length) list.push({ label: "", color: "blue" });
    options.append(el("strong", { text: t("cf.options") }));
    list.forEach((item, index) => {
      const text = el("input", { val: item.label, cls: "prood-input", placeholder: t("cf.option"),
        attrs: { maxlength: 60, "data-cf-option": index, "aria-label": t("cf.option") + " " + (index + 1),
          ...(!index && !field ? { "data-cf-options": true } : {}) } });
      text.oninput = () => { item.label = text.value; };
      const color = el("select", { cls: "prood-select", attrs: { "aria-label": t("cf.color"),
        "data-cf-color": item.color ?? "slate" } },
        ...CUSTOM_FIELD_OPTION_COLORS.map(c => el("option", {
          val: c, text: t(`cf.${c}`), selected: c === (item.color ?? "slate"),
        })));
      color.onchange = () => {
        item.color = color.value as CustomFieldOptionColor;
        color.dataset.cfColor = color.value;
        sync();
      };
      function move(delta: number) {
        list.splice(index, 1);
        list.splice(index + delta, 0, item);
        sync(); paintOptions();
        options.querySelector<HTMLInputElement>(`[data-cf-option="${index + delta}"]`)?.focus();
      }
      options.append(el("div", { cls: "prood-cf-option", attrs: { "data-retired": String(!!item.archived) } },
        text, color,
        el("button", { cls: "prood-icon-btn", text: "↑", disabled: index === 0,
          attrs: { "aria-label": t("settings.customFieldsMoveUp") }, on: { click: () => move(-1) } }),
        el("button", { cls: "prood-icon-btn", text: "↓", disabled: index === list.length - 1,
          attrs: { "aria-label": t("settings.customFieldsMoveDown") }, on: { click: () => move(1) } }),
        el("button", { cls: "prood-btn-secondary prood-btn-compact",
          text: item.id ? t(item.archived ? "cf.restore" : "cf.archive") : t("cf.remove"),
          disabled: !item.id && list.length === 1,
          on: { click: () => {
            // Persisted options are retired, never dropped from the update payload.
            if (item.id) item.archived = !item.archived;
            else list.splice(index, 1);
            sync(); paintOptions();
          } },
        })));
    });
    const add = el("button", { cls: "prood-btn-secondary prood-btn-compact",
      text: "+ " + t("cf.addOption"), attrs: { "data-cf-add-option": true },
      disabled: list.length >= MAX_CUSTOM_FIELD_OPTIONS, on: { click: () => {
        list.push({ label: "", color: CUSTOM_FIELD_OPTION_COLORS[(list.length + 3) % CUSTOM_FIELD_OPTION_COLORS.length] });
        sync(); paintOptions();
        options.querySelector<HTMLInputElement>(`[data-cf-option="${list.length - 1}"]`)?.focus();
      } } });
    options.append(add);
    if (field) options.append(el("small", { text: t("cf.archiveHelp") }));
  }
  paintOptions();
  form.onkeydown = e => { if (e.key === "Enter" && isImeComposing(e)) e.preventDefault(); };
  form.onsubmit = async e => {
    e.preventDefault();
    if (controls.disabled) return;
    sync();
    const values = { name: draft.name.trim(), description: draft.description.trim(), required: draft.required };
    if (!values.name) { name.focus(); return; }
    let choices = draft.options.map(item => ({ ...item, label: item.label.trim() }));
    // Preserve the existing comma-separated shortcut for new fields.
    if (!field && choices.length === 1) {
      choices = choices[0]!.label.split(/[,、]/).map(label => ({ ...choices[0], label: label.trim() }));
    }
    if (needsOptions() && (!choices.some(o => !o.archived) || choices.some(o => !o.label) ||
        choices.length > MAX_CUSTOM_FIELD_OPTIONS ||
        new Set(choices.map(o => o.label.toLowerCase())).size !== choices.length)) {
      error.textContent = t("cf.optionError");
      return;
    }
    const data = { ...values, ...(needsOptions() ? { options: choices } : {}) };
    controls.disabled = true;
    args.busy?.(true);
    const res = field ? await updateCustomField(project.id, field.id, { ...data, expectedVersion: field.version })
      : await createCustomField(project.id, { ...data, fieldType: draft.type });
    args.busy?.(false);
    controls.disabled = false;
    if (!res.ok) {
      error.textContent = t(res.status === 409 && res.currentVersion ? "cf.changed" : res.messageKey as MessageKey);
      return;
    }
    args.saved(res.data.field);
  };
  return form;
}

export function confirmFieldDeletion(project: ProjectDto, field: Field, t: T, done: () => void, hide?: () => void) {
  const box = fieldDialog(t("cf.deletePrompt", { name: field.name }));
  box.close.setAttribute("aria-label", t("action.cancel"));
  const error = el("div", { attrs: { role: "alert" } });
  const cancel = el("button", { cls: "prood-btn-secondary", text: t("action.cancel"), on: { click: () => box.dialog.close() } });
  const impact = el("strong", { attrs: { "data-cf-impact": true, role: "status" }, text: t("auth.loading") });
  const hideButton = hide ? el("button", { cls: "prood-btn-secondary", text: t("cf.hide"),
    attrs: { "data-cf-hide-instead": true }, on: { click: () => { box.dialog.close(); hide(); } } }) : null;
  const remove = el("button", { disabled: true, cls: "prood-btn-primary prood-btn-danger", text: t("settings.customFieldsDelete"),
    attrs: { "data-cf-confirm-delete": field.id }, on: { click: async () => {
      box.busy(true); remove.disabled = cancel.disabled = true;
      if (hideButton) hideButton.disabled = true;
      const res = await deleteCustomField(project.id, field.id, field.version);
      if (res.ok) { box.dialog.close(); done(); return; }
      box.busy(false); remove.disabled = cancel.disabled = false;
      if (hideButton) hideButton.disabled = false;
      error.textContent = t(res.messageKey as MessageKey);
    } } });
  box.body.append(el("p", { text: t("cf.deleted") }), impact, error,
    el("div", { cls: "prood-cf-actions" }, cancel, hideButton, remove));
  void previewFieldDeletion(project.id, field.id).then(result => {
    if (!box.dialog.open) return;
    if (!result.ok || result.data.usage?.fieldId !== field.id ||
        !result.data.fields.some(f => f.id === field.id && f.version === field.version)) {
      impact.textContent = "";
      error.textContent = t(result.ok ? "cf.changed" : result.messageKey as MessageKey);
      return;
    }
    impact.textContent = t("cf.impact", { count: result.data.usage.visibleTasks });
    remove.disabled = false;
  });
  cancel.focus();
  return box.dialog;
}
