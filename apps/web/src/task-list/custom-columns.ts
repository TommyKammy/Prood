import type { CustomFieldDefinitionDto as Field, ProjectViewLayoutDto, TaskDto } from "@prood/contracts";
import { parseCustomColumns, type CustomFieldColumn, type CustomFieldId } from "@prood/domain";
import { fieldHeader } from "./field-header.js";
import { loadProjectMembersCached, peekProjectMembersCached } from "../task-api.js";
import { customFieldLabel } from "../custom-field-label.js";
import { confirmFieldDeletion, fieldDialog, fieldForm } from "../custom-field-editor.js";
import { el } from "../dom.js";
import type { ListViewLocalState, TaskListViewOptions } from "./state.js";

const initialWidth = (field: Field) => field.fieldType === "text" || field.fieldType === "multi_select" ? 208 : 148;

export function listCustomColumns(opts: TaskListViewOptions, state: ListViewLocalState,
  emit: (patch: Partial<ProjectViewLayoutDto>) => void) {
  const { project, i18n: { t } } = opts;
  const key = "prood:field-columns:" + (opts.fieldViewKey ?? project.id);
  const fields = (opts.customFields ?? []).filter(f => !f.deletedAt && f.projectId === project.id);
  const byId = new Map(fields.map(f => [f.id, f]));
  let local: CustomFieldColumn[] | null = null;
  try { local = parseCustomColumns(JSON.parse(localStorage.getItem(key) ?? "null")); }
  catch { /* A shared view is still usable when storage is unavailable. */ }
  const selected = local ?? opts.layout?.customColumns;
  const shown = (selected ?? []).flatMap(col => {
    const field = byId.get(col.id);
    return field ? [{ field, width: col.width }] : [];
  });
  const manage = opts.canManageFields ?? (project.myRole === "admin" && !project.deletedAt && !project.archivedAt);
  const current = () => shown.map(({ field, width }) => ({ id: field.id, width }));
  const sorted = state.fieldSort?.view === key ? state.fieldSort : undefined;
  const sortField = sorted && shown.find(col => col.field.id === sorted.id)?.field;
  const sortDir = sortField && sorted?.dir;
  const sort = (field: Field | undefined, dir: "asc" | "desc" = "asc") => {
    state.fieldSort = field ? { view: key, id: field.id, dir } : undefined;
    state.rerenderLatest?.();
    if (field?.fieldType === "user" && !peekProjectMembersCached(project.id)?.fresh) {
      void loadProjectMembersCached(project.id).then(() => state.rerenderLatest?.());
    }
  };
  const collator = sortField && new Intl.Collator(opts.i18n.getLocale(), { numeric: true, sensitivity: "base" });
  const members = sortField?.fieldType === "user" ? peekProjectMembersCached(project.id)?.members : undefined;
  function ordered(items: readonly TaskDto[]) {
    if (!sortField || !collator) return items;
    const def = sortField;
    const keys = new Map(items.map(task => {
      const v = task.customFields?.[def.id];
      const value = v == null ? null : typeof v === "boolean" || typeof v === "number" ? Number(v)
        : customFieldLabel(def, v, t, members);
      return [task.id, value];
    }));
    return [...items].sort((a, b) => {
      const left = keys.get(a.id), right = keys.get(b.id);
      if (left == null || right == null) return Number(left == null) - Number(right == null);
      const cmp = typeof left === "number" && typeof right === "number"
        ? left - right : collator.compare(String(left), String(right));
      return sortDir === "desc" ? -cmp : cmp;
    });
  }
  function applyPersonal(next: CustomFieldColumn[], focus?: string) {
    try { localStorage.setItem(key, JSON.stringify(next)); }
    catch { state.errorText = t("cf.storage"); state.rerenderLatest?.(); return; }
    if (sorted && !next.some(c => c.id === sorted.id)) state.fieldSort = undefined;
    state.rerenderLatest?.(focus);
  }
  const hide = (field: Field) => applyPersonal(current().filter(c => c.id !== field.id), "[data-cf-columns]");
  const show = (field: Field) => applyPersonal([...current(), { id: field.id, width: initialWidth(field) }],
    `[data-cf-menu-toggle="${field.id}"]`);
  function remove(field: Field) {
    if (!manage) return;
    const dialog = confirmFieldDeletion(project, field, t, () => {
      if (sorted?.id === field.id) state.fieldSort = undefined;
      const filters = opts.filters;
      const cf = filters?.cf?.filter(token => !token.startsWith(field.id + ":"));
      if (filters && cf && cf.length !== filters.cf?.length) opts.onFiltersChange?.({ ...filters, cf });
      else void opts.onRefresh?.();
    }, () => hide(field));
    dialog.addEventListener("close", () => {
      if (state.fieldDialog === dialog) state.fieldDialog = undefined;
    });
    state.fieldDialog = dialog;
  }
  function open(focus?: CustomFieldId) {
    const box = fieldDialog(t("cf.columns"), () => {
      if (state.fieldDialog === box.dialog) state.fieldDialog = undefined;
    });
    state.fieldDialog = box.dialog;
    box.close.setAttribute("aria-label", t("action.close"));
    const draft = current();
    const notice = el("div", { cls: "prood-auth-feedback", attrs: { role: "alert" } });
    const save = (action: "personal" | "reset" | "share", added?: Field) => {
      if (!box.dialog.open) return;
      try {
        if (action !== "personal") localStorage.removeItem(key);
        else localStorage.setItem(key, JSON.stringify(draft));
      } catch {
        notice.textContent = t("cf.storage");
        box.body.prepend(notice);
        if (added) void opts.onRefresh?.();
        return;
      }
      box.dialog.close();
      if (sorted && (action === "reset" || !draft.some(c => c.id === sorted.id))) state.fieldSort = undefined;
      if (action === "share") emit({ customColumns: draft });
      else if (added) void opts.onRefresh?.();
      else state.rerenderLatest?.();
    };
    function editor(field?: Field) {
      if (!manage) return;
      box.heading.textContent = field ? t("cf.edit") : t("cf.add");
      box.body.replaceChildren(fieldForm({
        project, field, t, busy: box.busy, cancel: () => focus ? box.dialog.close() : configure(field?.id),
        saved: updated => {
          if (!field) {
            draft.push({ id: updated.id, width: initialWidth(updated) });
            save("personal", updated);
          } else {
            box.dialog.close();
            void opts.onRefresh?.();
          }
        },
      }));
      box.body.querySelector<HTMLInputElement>("[data-cf-name]")?.focus();
    }
    function configure(target?: CustomFieldId) {
      box.heading.textContent = t("cf.columns");
      const sortedFields = [...fields].sort((a, b) => {
        const rank = (f: Field) => { const n = draft.findIndex(c => c.id === f.id); return n < 0 ? Infinity : n; };
        return rank(a) - rank(b);
      });
      const list = el("div", { cls: "prood-cf-choices" });
      for (const field of sortedFields) {
        const i = draft.findIndex(c => c.id === field.id);
        const col = draft[i];
        const check = el("input", { type: "checkbox", checked: !!col,
          attrs: { "data-cf-show": field.id, "aria-label": field.name } });
        check.onchange = () => {
          if (check.checked) draft.push({ id: field.id, width: initialWidth(field) });
          else draft.splice(i, 1);
          configure(field.id);
        };
        const row = el("div", { cls: "prood-cf-choice" },
          el("label", { cls: "prood-checkbox-row" }, check, el("span", { text: field.name })));
        if (col) {
          const width = el("input", { cls: "prood-input", type: "number", val: String(col.width),
            attrs: { min: 96, max: 480, "data-cf-width": field.id, "aria-label": t("cf.width") + " · " + field.name } });
          width.onchange = () => {
            col.width = Math.max(96, Math.min(480, Math.round(width.valueAsNumber || col.width)));
            width.value = String(col.width);
          };
          const move = (delta: number) => el("button", {
            cls: "prood-icon-btn", disabled: !draft[i + delta], text: delta < 0 ? "←" : "→",
            attrs: { "data-cf-move": delta, "aria-label": t(delta < 0 ? "list.columnMoveUp" : "list.columnMoveDown") + " · " + field.name },
            on: { click: () => {
              draft.splice(i, 1); draft.splice(i + delta, 0, col);
              configure(field.id);
            } },
          });
          row.append(el("label", { cls: "prood-cf-size" }, width, "px"), move(-1), move(1));
        }
        if (!col) row.append(el("button", {
          cls: "prood-btn-secondary prood-btn-compact", text: t("cf.show"),
          attrs: { "data-cf-show-now": field.id }, on: { click: () => {
            draft.push({ id: field.id, width: initialWidth(field) });
            save("personal");
          } },
        }));
        if (manage) row.append(el("button", {
          cls: "prood-btn-secondary prood-btn-compact", text: t("cf.edit"),
          attrs: { "data-cf-edit": field.id }, on: { click: () => editor(field) },
        }));
        list.append(row);
      }
      const add = el("button", { cls: "prood-btn-secondary", text: "+ " + t("cf.add"),
        attrs: { "data-cf-new": true }, on: { click: () => editor() } });
      const buttons = el("div", { cls: "prood-cf-actions" });
      if (local) buttons.append(el("button", { cls: "prood-btn-secondary", text: t("cf.reset"),
        attrs: { "data-cf-reset": true }, on: { click: () => save("reset") } }));
      if (opts.canShareFields) buttons.append(el("button", {
        cls: "prood-btn-secondary", text: t("cf.share"), attrs: { "data-cf-share": true },
        on: { click: () => { if (window.confirm(t("cf.shareConfirm"))) save("share"); } },
      }));
      buttons.append(el("button", { cls: "prood-btn-primary", text: t("cf.apply"),
        attrs: { "data-cf-apply": true }, on: { click: () => save("personal") } }));
      box.body.replaceChildren(el("small", { text: t("cf.private") }), notice, list, buttons);
      if (manage) box.body.prepend(add);
      appendSettingsLink();
      if (!fields.length) list.append(el("p", { text: t("cf.noFields") }));
      if (target) list.querySelector<HTMLInputElement>(`[data-cf-show="${target}"]`)?.focus();
    }
    function appendSettingsLink() {
      if (!manage || !opts.onFieldSettings) return;
      box.body.append(el("button", {
        cls: "prood-list-tool", text: t("cf.gotoRestore"), attrs: { "data-cf-settings": true },
        on: { click: () => { box.dialog.close(); opts.onFieldSettings?.(); } },
      }));
    }
    if (focus && manage) editor(byId.get(focus));
    else if (!fields.length && manage) {
      editor();
      appendSettingsLink();
    } else configure(focus);
  }
  const header = (field: Field, width: number) => {
    const index = shown.findIndex(c => c.field === field);
    return fieldHeader(field, width, t, {
      sortDir: sorted?.id === field.id ? sorted.dir : undefined,
      sort: dir => sort(dir ? field : undefined, dir),
      filter: () => {
        state.toolbarPanel = "filter";
        state.filterDraft.clear();
        const prefix = field.id + ":";
        const value = opts.filters?.cf?.find(token => token.startsWith(prefix))?.slice(prefix.length);
        state.filterDraft.set("cf", [field.id, value ?? ""]);
        state.rerenderLatest?.("[data-filter-cf-value]");
      },
      edit: manage ? () => open(field.id) : undefined,
      remove: manage ? () => remove(field) : undefined,
      hide: () => hide(field),
      first: index === 0, last: index === shown.length - 1,
      move: delta => {
        const next = current();
        next.splice(index + delta, 0, ...next.splice(index, 1));
        applyPersonal(next, `[data-cf-menu-toggle="${field.id}"]`);
      },
      resize: size => {
        const next = current();
        next[index]!.width = size;
        applyPersonal(next, `[data-cf-resize="${field.id}"]`);
      },
    });
  };
  return { shown, open, header, hide, show, sort, sortField, sortDir, ordered, fields, available: manage || !!fields.length };
}
