import type { ProjectDto, ProjectStatusDto } from "@prood/contracts";
import {
  CUSTOM_FIELD_OPTION_COLORS, MAX_CUSTOM_FIELD_OPTIONS, MAX_CUSTOM_FIELD_OPTION_LABEL_LENGTH,
  type CustomFieldOptionColor, type StatusCategory, type StatusId,
} from "@prood/domain";
import { createProjectStatus, deleteProjectStatus, updateProjectStatus, type AdminApiResult } from "./admin-api.js";
import { getProjectDevSettings } from "./api.js";
import { fieldDialog } from "./custom-field-editor.js";
import { el } from "./dom.js";
import { translateApiError, type I18nInstance } from "./i18n/messages.js";
import { choiceTag, statusColors } from "./single-select.js";

export type StatusManager = (mode: "add" | "manage", name?: string) => void;
export type StatusManagerFor = (project: ProjectDto) => StatusManager | undefined;
type Snapshot = { statuses: ProjectStatusDto[]; deletedStatusId?: StatusId; fallbackStatusId?: StatusId | null };

export function openStatusEditor(project: ProjectDto, i18n: I18nInstance, mode: "add" | "manage",
  initial: string, onChange: (data: Snapshot, before: ProjectStatusDto[]) => ProjectStatusDto[] | undefined) {
  const { t } = i18n;
  let options = [...project.statuses].sort((a, b) => a.position - b.position);
  const box = fieldDialog(t("statusEditor.title"));
  const { dialog, body, heading } = box;
  dialog.dataset.statusEditor = project.id;
  box.close.setAttribute("aria-label", t("action.close"));
  const error = el("div", { attrs: { role: "alert" } });
  const scope = el("small", { text: project.name + " · " + t("statusEditor.scope") });
  function show(title: string, ...children: HTMLElement[]) {
    heading.textContent = title;
    dialog.setAttribute("aria-label", title);
    error.replaceChildren();
    body.replaceChildren(scope, ...children, error);
    dialog.scrollTop = 0;
  }

  async function save(request: () => Promise<AdminApiResult<Snapshot>>, focus?: string, close = false) {
    if (body.inert) return;
    box.busy(true);
    body.inert = true;
    error.replaceChildren();
    const result = await request();
    box.busy(false);
    body.inert = false;
    if (!dialog.open) return;
    if (!result.ok) {
      if (result.code === "VERSION_CONFLICT" || result.status === 404) {
        const retry = el("button", { cls: "prood-btn-secondary", text: t("statusEditor.reload"),
          on: { click: () => void save(() => getProjectDevSettings(project.id)) } });
        error.append(t("statusEditor.conflict"), " ", retry);
        retry.focus();
      } else {
        error.textContent = translateApiError(i18n, result.messageKey);
        error.scrollIntoView({ block: "nearest" });
      }
      return;
    }
    const latest = onChange(result.data, options);
    if (!latest || close) {
      dialog.close();
      return;
    }
    options = latest;
    list(focus);
  }

  function list(focus?: string) {
    const rows = el("div", { cls: "prood-status-options" });
    let target: HTMLElement | undefined;
    for (const [i, status] of options.entries()) {
      const { id, name, category, fieldVersion } = status;
      const move = (offset: number) => {
        const label = t(offset < 0 ? "settings.customFieldsMoveUp" : "settings.customFieldsMoveDown");
        const index = i + offset;
        const button = el("button", { cls: "prood-icon-btn", text: offset < 0 ? "↑" : "↓",
          disabled: index < 0 || index >= options.length,
          attrs: { title: label, "aria-label": label + " · " + name, "data-status-move": offset },
          on: { click: () => void save(() => updateProjectStatus(project.id, id,
            { moveToIndex: index, expectedFieldId: status.fieldId, expectedFieldVersion: fieldVersion }), id + offset) } });
        if (focus === id + offset && !button.disabled) target = button;
        return button;
      };
      const edit = el("button", { cls: "prood-status-option", attrs: {
        "aria-label": t("statusEditor.edit") + " · " + name, "data-status-edit": id },
        on: { click: () => form(status) } },
        choiceTag({ id, label: name, color: status.color ?? statusColors[category] }, ""),
        el("small", { text: t(`category.${category}`) }));
      if (focus?.startsWith(id)) target = edit;
      rows.append(el("div", { cls: "prood-status-row" }, edit, move(-1), move(1),
        el("button", { cls: "prood-btn-secondary prood-btn-compact", text: t("statusEditor.edit"),
          on: { click: () => form(status) } }),
        el("button", { cls: "prood-btn-secondary prood-btn-compact", text: t("statusEditor.remove"),
          attrs: { "data-status-delete": id, "aria-label": t("statusEditor.delete") + " · " + name },
          on: { click: () => remove(status) } })));
    }
    const add = el("button", { cls: "prood-btn-secondary", text: "＋ " + t("cf.addOption"),
      attrs: { "data-status-add": true }, on: { click: () => form() } });
    const full = options.length >= MAX_CUSTOM_FIELD_OPTIONS;
    show(t("statusEditor.title"), rows, full ? el("small", {
      text: t("admin.projectStatuses.limit", { count: MAX_CUSTOM_FIELD_OPTIONS }) }) : add);
    (target ?? rows.querySelector("button") ?? add).focus();
  }

  function actions(label: string, id?: string) {
    return el("div", { cls: "prood-cf-actions" },
      el("button", { cls: "prood-btn-secondary", text: t("action.cancel"),
        on: { click: () => mode === "add" ? dialog.close() : list(id) } }),
      el("button", { type: "submit", cls: "prood-btn-primary", text: label, attrs: { "data-status-submit": true } }));
  }

  function field(title: string, control: HTMLElement) {
    return el("label", { cls: "prood-cf-label" }, title, control);
  }

  function form(status?: ProjectStatusDto) {
    const name = el("input", { cls: "prood-input", required: true, val: status?.name ?? initial,
      placeholder: t("admin.projectStatuses.namePlaceholder"),
      attrs: { maxlength: MAX_CUSTOM_FIELD_OPTION_LABEL_LENGTH, "data-status-name": true } });
    const category = el("select", { cls: "prood-select", disabled: !!status, attrs: { "data-status-category": true } },
      ...(["todo", "in_progress", "done"] as const).map(c => el("option", {
        val: c, text: t(`category.${c}`), selected: c === status?.category })));
    const color = el("select", { cls: "prood-select" }, ...CUSTOM_FIELD_OPTION_COLORS.map(c =>
      el("option", { val: c, text: t(`cf.${c}`) })));
    color.value = status?.color ?? statusColors[status?.category ?? "todo"];
    color.dataset.cfColor = color.value;
    let custom = false;
    color.onchange = () => { custom = true; color.dataset.cfColor = color.value; };
    category.onchange = () => {
      if (!custom) color.dataset.cfColor = color.value = statusColors[category.value as StatusCategory];
    };
    const title = status ? t("statusEditor.title") : t("admin.projectStatuses.create");
    const editor = el("form", { cls: "prood-cf-form" }, el("fieldset", {},
      field(t("admin.projectStatuses.name"), name),
      el("div", { cls: "prood-cf-pair" }, field(t("admin.projectStatuses.category"), category),
        field(t("cf.color"), color)), actions(status ? t("action.save") : title, status?.id)));
    editor.onsubmit = event => {
      event.preventDefault();
      const label = name.value.trim();
      if (!label || label.length > MAX_CUSTOM_FIELD_OPTION_LABEL_LENGTH ||
          options.some(s => s.id !== status?.id && s.name === label)) {
        error.textContent = t(!label || label.length > MAX_CUSTOM_FIELD_OPTION_LABEL_LENGTH
          ? "error.validation" : "error.statusNameTaken");
        name.focus();
        return;
      }
      const changes = { name: label, color: color.value as CustomFieldOptionColor };
      void save(() => status
        ? updateProjectStatus(project.id, status.id, { ...changes, expectedFieldId: status.fieldId, expectedFieldVersion: status.fieldVersion })
        : createProjectStatus(project.id, { ...changes, expectedFieldId: options[0]?.fieldId ?? null, category: category.value as StatusCategory }),
        status?.id, mode === "add");
    };
    show(title, editor);
    name.focus();
    name.select();
  }

  function remove(status: ProjectStatusDto) {
    const remaining = options.filter(item => item.id !== status.id);
    const replacement = el("select", { cls: "prood-select", required: true, attrs: { "data-status-replacement": true } },
      el("option", { val: "", disabled: true, selected: true, text: "—" }),
      ...remaining.map(item => el("option", { val: item.id, text: item.name })),
      el("option", { val: "none", text: t("statusEditor.clear") }));
    const confirm = el("form", { cls: "prood-cf-form" }, el("fieldset", {},
      el("strong", { text: t("statusEditor.confirm", { name: status.name }) }),
      el("div", { text: t("statusEditor.warning") }),
      field(t("statusEditor.replacement"), replacement), actions(t("statusEditor.delete"), status.id)));
    confirm.onsubmit = event => {
      event.preventDefault();
      if (!replacement.value) return;
      void save(() => deleteProjectStatus(project.id, status.id, {
        expectedFieldId: status.fieldId,
        expectedFieldVersion: status.fieldVersion,
        replacementStatusId: replacement.value === "none" ? null : replacement.value as StatusId,
      }));
    };
    show(t("statusEditor.delete"), confirm);
    replacement.focus();
  }

  if (mode === "add" && options.length < MAX_CUSTOM_FIELD_OPTIONS) form();
  else list();
  return dialog;
}
