import type { CustomFieldDefinitionDto as Field, ProjectViewLayoutDto, TaskDto } from "@prood/contracts";
import type { CustomFieldId, ProjectViewSortBy } from "@prood/domain";
import { columnHeader, openFieldMenu } from "./field-header.js";
import { listCustomFields, restoreCustomField, loadProjectMembersCached, peekProjectMembersCached } from "../task-api.js";
import { customFieldLabel } from "../custom-field-label.js";
import { fieldUndoToast, removeProjectField } from "../custom-field-removal.js";
import { fieldDialog, fieldForm } from "../custom-field-editor.js";
import { el } from "../dom.js";
import { isListStateCurrent, type ListViewLocalState, type TaskListViewOptions } from "./state.js";

import { initialWidth, readPersonal, sharedColumns, mergeCustom, type Column } from "./column-layout.js";
import { columnPreferences } from "./column-preferences.js";

export function listCustomColumns(opts: TaskListViewOptions, state: ListViewLocalState,
  emit: (patch: Partial<ProjectViewLayoutDto>) => void) {
  const { project, i18n: { t } } = opts;
  const fields = (opts.customFields ?? []).filter(f => !f.deletedAt && f.projectId === project.id);
  const prefs = columnPreferences(opts, state, fields);
  const { local, key } = prefs;
  const shown = prefs.visible.flatMap(col => col.field ? [{ field: col.field, width: col.width }] : []);
  const manage = opts.canManageFields ?? (project.myRole === "admin" && !project.deletedAt && !project.archivedAt);
  const rememberedWidth = (field: Field) => prefs.all.find(c => c.id === field.id)?.width ?? initialWidth(field);
  const current = () => prefs.current.customColumns!.map(c => ({ ...c }));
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
  const hide = (field: Field) => prefs.apply(prefs.custom(current().filter(c => c.id !== field.id)), "[data-cf-columns]");
  state.removeField = manage ? remove : undefined;
  state.hasPendingPaneField = opts.hasPendingPaneField;
  function undo(field: Field, clearedFilters = false, onRestore?: (field: Field) => void) {
    state.fieldToast?.remove();
    state.fieldToast = fieldUndoToast(field, t, {
      clearedFilters,
      remove: added => { if (isListStateCurrent(state)) state.removeField?.(added, true); },
      restored: restored => {
        if (!isListStateCurrent(state)) return;
        onRestore?.(restored);
        // Applying other column edits while detached may have dropped
        // this column. Merge it back without reverting those edits.
        const previous = current().find(c => c.id === restored.id);
        try {
          const raw = localStorage.getItem(key);
          const latest = readPersonal(raw);
          if (previous && latest?.customColumns) {
            latest.hiddenCustomIds = latest.hiddenCustomIds?.filter(id => id !== restored.id);
            if (!latest.customColumns.some(c => c.id === restored.id)) {
              const index = shown.findIndex(c => c.field.id === restored.id);
              latest.customColumns.splice(index, 0, previous);
            }
            prefs.write(latest, raw);
          }
        } catch { state.columnError = t("cf.storage"); }
        void opts.onRefresh?.();
      },
      dismiss: toast => { if (state.fieldToast === toast) state.fieldToast = undefined; },
    });
    state.rerenderLatest?.();
  }
  function remove(field: Field, undoCreation = false, manager?: {
    detached: () => void; restored: (field: Field) => void; hide: () => void;
  }) {
    if (!manage || !isListStateCurrent(state)) return;
    const dialog = removeProjectField(project, field, t, (removed, cleared) => {
      if (!isListStateCurrent(state)) return;
      if (state.fieldSort?.id === field.id) state.fieldSort = undefined;
      state.createCustomFieldDrafts.delete(field.id);
      for (const cell of state.customCellDrafts.keys()) {
        if (cell.endsWith(":" + field.id)) state.customCellDrafts.delete(cell);
      }
      manager?.detached();
      undo(removed, cleared, manager?.restored);
      if (cleared) opts.onViewFiltersCleared?.();
      const filters = opts.filters;
      const cf = filters?.cf?.filter(token => !token.startsWith(field.id + ":"));
      if (filters && cf && cf.length !== filters.cf?.length) opts.onFiltersChange?.({ ...filters, cf });
      else void opts.onRefresh?.();
    }, { undoCreation, hide: shown.some(c => c.field.id === field.id)
      ? manager?.hide ?? (() => hide(field)) : undefined });
    dialog.addEventListener("close", () => {
      if (state.fieldDialog === dialog) state.fieldDialog = undefined;
    });
    state.fieldDialog = dialog;
  }
  function open(focus?: CustomFieldId) {
    const box = fieldDialog(t("cf.columns"), () => {
      if (state.fieldManager === box.dialog) state.fieldManager = undefined;
      if (state.fieldToast?.parentNode === box.dialog) state.rerenderLatest?.();
    });
    state.fieldManager = box.dialog;
    box.close.setAttribute("aria-label", t("action.close"));
    const draft = current();
    const original = JSON.stringify(draft);
    // The dialog edits only visible custom fields. Reinsert at the remembered
    // rank so another field never inherits this field's slot among built-ins.
    const ranks = new Map(prefs.all.map((col, index) => [col.id, index]));
    function show(field: Field) {
      const rank = ranks.get(field.id) ?? Infinity;
      const index = draft.filter(c => (ranks.get(c.id) ?? Infinity) < rank).length;
      draft.splice(index, 0, { id: field.id, width: rememberedWidth(field) });
    }
    let expected = prefs.raw;
    let rebased: ReturnType<typeof readPersonal> = null;
    const available = [...fields];
    function detachFromManager(field: Field) {
      if (JSON.stringify(draft) === original) {
        box.dialog.close();
        remove(field);
        return;
      }
      // Keep unrelated personal edits in the open manager, even if the
      // project action is cancelled, blocked, or undone.
      const index = draft.findIndex(c => c.id === field.id);
      const prior = draft[index];
      remove(field, false, {
        detached: () => {
          available.splice(available.indexOf(field), 1);
          if (prior) draft.splice(index, 1);
          configure();
        },
        restored: restored => {
          if (!box.dialog.open) return;
          available.push(restored);
          if (prior) draft.splice(index, 0, prior);
          configure(restored.id);
        },
        hide: () => {
          if (prior) draft.splice(index, 1);
          configure(field.id);
        },
      });
    }
    const notice = el("div", { cls: "prood-auth-feedback", attrs: { role: "alert" } });
    const save = (action: "personal" | "reset" | "share", added?: Field) => {
      if (!box.dialog.open) return;
      const next = rebased ? mergeCustom(rebased, draft) : prefs.custom(draft);
      if (action === "share" && !window.confirm(t("cf.shareConfirm"))) return;
      const saved = action === "share" ? prefs.share(next, true) : prefs.write(action === "reset" ? null : next, expected);
      if (!saved) {
        notice.textContent = state.columnsUnavailable ? t("list.fieldsUnavailable") : state.columnError || t("cf.storage");
        box.body.prepend(notice);
        if (added) {
          box.busy(false);
          box.body.querySelectorAll("fieldset, button").forEach(node => node.setAttribute("disabled", ""));
          void opts.onRefresh?.();
        }
        return;
      }
      box.dialog.close();
      if (sorted && (action === "reset" || !draft.some(c => c.id === sorted.id))) state.fieldSort = undefined;
      if (action === "share") return;
      if (added) void opts.onRefresh?.();
      else state.rerenderLatest?.();
    };
    function editor(field?: Field) {
      if (!manage) return;
      box.heading.textContent = field ? t("cf.edit") : t("cf.add");
      box.dialog.setAttribute("aria-label", box.heading.textContent);
      box.body.replaceChildren(fieldForm({
        project, field, t, busy: box.busy, cancel: () => focus ? box.dialog.close() : configure(field?.id),
        saved: updated => {
          if (!field) {
            if (!box.dialog.open || !isListStateCurrent(state)) return;
            undo(updated);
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
      box.dialog.setAttribute("aria-label", box.heading.textContent);
      const sortedFields = [...available].sort((a, b) => {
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
          if (check.checked) show(field);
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
            show(field);
            save("personal");
          } },
        }));
        const more = el("button", { cls: "prood-icon-btn prood-cf-more", text: "⋯", attrs: {
          "data-cf-more": field.id, "aria-haspopup": "menu", "aria-expanded": "false",
          "aria-label": t("cf.actions", { name: field.name }),
        } });
        more.onclick = () => openFieldMenu(more, field, t, {
          visible: !!col,
          toggle: () => {
            if (col) draft.splice(i, 1);
            else show(field);
            save("personal");
          },
          edit: manage ? () => editor(field) : undefined,
          remove: manage ? () => detachFromManager(field) : undefined,
        });
        row.append(more);
        list.append(row);
      }
      const add = el("button", { cls: "prood-btn-secondary", text: "+ " + t("cf.add"),
        attrs: { "data-cf-new": true }, on: { click: () => editor() } });
      const buttons = el("div", { cls: "prood-cf-actions" });
      if (local) buttons.append(el("button", { cls: "prood-btn-secondary", text: t("cf.reset"),
        attrs: { "data-cf-reset": true }, on: { click: () => save("reset") } }));
      if (opts.canShareFields) buttons.append(el("button", {
        cls: "prood-btn-secondary", text: t("cf.share"), attrs: { "data-cf-share": true },
        on: { click: () => { save("share"); } },
      }));
      buttons.append(el("button", { cls: "prood-btn-primary", text: t("cf.apply"),
        attrs: { "data-cf-apply": true }, on: { click: () => save("personal") } }));
      box.body.replaceChildren(el("div", { cls: "prood-cf-scope" },
        el("strong", { text: t("cf.personal") }), el("small", { text: t("cf.private") })), notice, list, buttons);
      if (manage) box.body.prepend(el("div", { cls: "prood-cf-scope" },
        el("strong", { text: t("cf.everyone") }), add, removedButton()));
      if (!available.length) list.append(el("p", { text: t("cf.noFields") }));
      if (target) list.querySelector<HTMLInputElement>(`[data-cf-show="${target}"]`)?.focus();
    }
    function removedButton() {
      const button = el("button", { cls: "prood-btn-secondary", text: t("settings.customFieldsDeletedSection"),
        attrs: { "data-cf-removed": true } });
      button.onclick = async () => {
        button.disabled = true;
        const result = await listCustomFields(project.id, true);
        if (!box.dialog.open || !button.isConnected) return;
        button.disabled = false;
        if (!result.ok) {
          notice.textContent = t(result.messageKey as never);
          box.body.prepend(notice);
          return;
        }
        const removed = result.data.fields.filter(f => f.deletedAt && f.projectId === project.id)
          .sort((a, b) => b.deletedAt!.localeCompare(a.deletedAt!));
        box.heading.textContent = t("settings.customFieldsDeletedSection");
        box.dialog.setAttribute("aria-label", box.heading.textContent);
        const back = el("button", { cls: "prood-list-tool", text: "← " + t("cf.columns"),
          attrs: { "data-cf-back": true }, on: { click: () => configure() } });
        const list = el("div", { cls: "prood-cf-choices" });
        notice.textContent = "";
        box.body.replaceChildren(back, el("small", { text: t("cf.restoreHint") }), notice, list);
        if (!removed.length) list.append(el("p", { text: t("cf.noneRemoved") }));
        for (const field of removed) {
          const restore = el("button", { cls: "prood-btn-secondary prood-btn-compact",
            text: t("settings.customFieldsRestore"), attrs: { "data-cf-restore": field.id } });
          restore.onclick = async () => {
            box.busy(true);
            back.disabled = true;
            list.inert = true;
            const res = await restoreCustomField(project.id, field.id, field.version);
            if (!box.dialog.open) return;
            if (!res.ok) {
              notice.textContent = t(res.messageKey as never);
              box.busy(false);
              back.disabled = false;
              list.inert = false;
              restore.focus();
              return;
            }
            if (state.fieldToast?.dataset.cfFieldToast === field.id) {
              state.fieldToast.remove();
              state.fieldToast = undefined;
            }
            // The manager may predate a removal in another tab. Rebase
            // unchanged preferences and insert the restored ID at most once.
            if (JSON.stringify(draft) === original) {
              try { expected = localStorage.getItem(key); } catch { /* report on write */ }
              rebased = readPersonal(expected);
            }
            const latest = rebased?.customColumns ? sharedColumns(rebased).customColumns! : opts.layout?.customColumns ?? [];
            const active = new Set(result.data.fields.filter(f => !f.deletedAt).map(f => f.id));
            active.add(field.id);
            if (rebased?.customColumns) rebased.customColumns = rebased.customColumns.filter(c => active.has(c.id));
            const base = JSON.stringify(draft) === original ? latest : draft;
            const next = base.filter(c => active.has(c.id));
            if (!next.some(c => c.id === field.id)) {
              const index = latest.findIndex(c => c.id === field.id);
              const prior = latest[index];
              next.splice(prior ? index : next.length, 0, prior ?? { id: field.id, width: rememberedWidth(field) });
            }
            draft.splice(0, draft.length, ...next);
            save("personal", res.data.field);
          };
          const date = new Date(field.deletedAt!).toLocaleDateString(opts.i18n.getLocale());
          list.append(el("div", { cls: "prood-cf-choice", attrs: { "data-cf-deleted-row": field.id } },
            el("span", { text: field.name }), el("small", { cls: "prood-muted", text: date }), restore));
        }
        back.focus();
      };
      return button;
    }
    if (focus && manage) editor(fields.find(f => f.id === focus));
    else if (!fields.length && manage) {
      editor();
      box.body.prepend(el("div", { cls: "prood-cf-scope" },
        el("strong", { text: t("cf.everyone") }), removedButton()));
    } else configure(focus);
  }
  const header = (col: Column) => {
    const field = col.field;
    const configure = () => {
      state.toolbarPanel = "options";
      state.rerenderLatest?.(`[data-column-width="${col.id}"]`);
    };
    if (!field) {
      const sortKeys: Partial<Record<string, ProjectViewSortBy>> = {
        title: "title", assignee: "assignee", status: "status", startOn: "start", dueOn: "due", progress: "progress",
      };
      const sortBy = sortKeys[col.id];
      return columnHeader(col, prefs, t, {
        configure,
        edit: col.id === "status" && manage && opts.manageStatuses ? () => opts.manageStatuses!("manage") : undefined,
        sortDir: sortBy && opts.layout?.sortBy === sortBy && !sortField ? opts.layout.sortDir ?? "asc" : undefined,
        sort: sortBy ? dir => {
          state.fieldSort = undefined;
          emit({ sortBy: dir ? sortBy : "manual", sortDir: dir ?? "asc" });
        } : undefined,
      });
    }
    return columnHeader(col, prefs, t, {
      configure,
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
    });
  };
  return { prefs, shown, open, header, sort, sortField, sortDir, ordered, fields, available: !prefs.unavailable && (manage || !!fields.length) };
}
