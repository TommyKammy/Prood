import type { CustomFieldDefinitionDto as Field } from "@prood/contracts";
import type { CustomFieldColumn } from "@prood/domain";
import { clampWidth, inTable, insertColumn, listColumns, mergeCustom, readPersonal, sharedColumns, snapshot, type Column, type PersonalLayout } from "./column-layout.js";
import { isListStateCurrent, type ListViewLocalState, type TaskListViewOptions } from "./state.js";

export function columnPreferences(opts: TaskListViewOptions, state: ListViewLocalState, fields: Field[]) {
  const { t } = opts.i18n;
  const key = "prood:field-columns:" + (opts.fieldViewKey ?? opts.project.id);
  let raw: string | null = null;
  try { raw = localStorage.getItem(key); } catch { /* readable defaults in private browsing */ }
  const local = readPersonal(raw);
  const layout = { ...opts.layout, ...local };
  const autoTitle = layout.columnWidths?.title === undefined;
  const all = listColumns(opts, fields, layout);
  const visible = all.filter(c => inTable(c, opts));
  const current = snapshot(all, autoTitle);
  const active = () => isListStateCurrent(state) && state.columnViewKey === key;
  if (state.columnViewKey !== key) state.columnError = undefined;
  state.columnViewKey = key;
  const unavailable = opts.fieldLoad === "failed" || opts.fieldLoad === "loading";
  state.columnsUnavailable = unavailable;

  function write(next: PersonalLayout | null, expected = raw) {
    // A failed definition request does not mean the project has zero fields.
    // Guard older open dialogs as well as the freshly rendered controls.
    if (!active() || unavailable || state.columnsUnavailable) return false;
    try {
      if (localStorage.getItem(key) !== expected) {
        state.columnError = t("list.columnConflict");
        return false;
      }
      if (next) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
      state.columnError = undefined;
      return true;
    } catch { state.columnError = t("cf.storage"); return false; }
  }
  function apply(next: PersonalLayout | null, focus?: string) {
    if (!active()) return;
    if (!opts.fieldViewKey && next) {
      // Embedded lists without a user/view scope are controlled by the caller.
      opts.onLayoutChange?.({ ...opts.layout, ...sharedColumns(next) });
      return;
    }
    if (write(next) && state.fieldSort?.view === key &&
        (!next || !sharedColumns(next).customColumns?.some(c => c.id === state.fieldSort?.id))) state.fieldSort = undefined;
    state.rerenderLatest?.(focus);
  }
  function share(next = current, confirmed = false) {
    if (!opts.canShareFields || !active() || !opts.onLayoutChange ||
        (!confirmed && !window.confirm(t("cf.shareConfirm")))) return false;
    // Save the draft locally first. A failed request or newer personal edit
    // must never leave the user without their own configuration.
    if (!write(next)) {
      if (!confirmed) state.rerenderLatest?.();
      return false;
    }
    const sent = JSON.stringify(next);
    opts.onLayoutChange({ ...opts.layout, ...sharedColumns(next) }, () => {
      try {
        if (localStorage.getItem(key) === sent) localStorage.removeItem(key);
      } catch { if (active()) state.columnError = t("cf.storage"); }
    });
    return true;
  }
  function move(source: Column, target: Column, after: boolean, panel = false) {
    const next = insertColumn(all, source, target, after);
    if (next === all) return;
    apply(snapshot(next, autoTitle), panel ? `[data-column-grab="${source.id}"]` : `[data-column-button="${source.id}"]`);
  }
  function resize(col: Column, value?: number, panel = false) {
    const width = value == null ? col.initial : clampWidth(col, value);
    const next = all.map(c => c === col ? { ...c, width } : c);
    apply(snapshot(next, col.id === "title" ? value == null : autoTitle),
      panel ? `[data-column-width="${col.id}"]` : `[data-column-resize="${col.id}"]`);
  }
  function toggle(col: Column, panel = false) {
    if (col.id === "title") return;
    const next = all.map(c => c === col ? { ...c, visible: !col.visible } : c);
    apply(snapshot(next, autoTitle), panel ? `[data-column-toggle="${col.id}"]` : "[data-list-columns-toggle]");
  }
  function custom(draft: CustomFieldColumn[]) {
    return mergeCustom(current, draft);
  }
  return { key, raw, local, unavailable, current: sharedColumns(current), all, visible, autoTitle, active, write, apply, move, resize, toggle, share, custom };
}
export type ColumnPreferences = ReturnType<typeof columnPreferences>;
