import { LIST_COLUMN_WIDTHS, parseCustomColumns, sanitizeProjectViewLayout,
  type CustomFieldColumn, type ListColumnKey, type ProjectViewLayout, type ProjectViewColumnId } from "@prood/domain";
import type { CustomFieldDefinitionDto as Field } from "@prood/contracts";
import { resolveOrderedListColumns } from "../workspace/task-view-model.js";
import type { TaskListViewOptions } from "./state.js";

export type Column = {
  id: string; name: string; width: number; min: number; max: number; initial: number;
  visible: boolean; field?: Field; builtin?: ListColumnKey;
};
export const initialWidth = (field: Field) => field.fieldType === "text" || field.fieldType === "multi_select" ? 208 : 148;
export const clampWidth = (col: Column, size: number) => Math.round(Math.max(col.min, Math.min(col.max, size)));

// Only personal settings remember the position and width of hidden fields.
// Shared views must not reference fields that the user chose to leave out.
export type PersonalLayout = ProjectViewLayout & { hiddenCustomIds?: string[] };

export function sharedColumns(layout: PersonalLayout): ProjectViewLayout {
  const { hiddenCustomIds, customColumns, ...other } = layout;
  return { ...other, customColumns: customColumns?.filter(c => !hiddenCustomIds?.includes(c.id)) ?? [] };
}

export function readPersonal(raw: string | null): PersonalLayout | null {
  if (!raw) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) {
      if (!value || typeof value !== "object") return null;
      const { hiddenCustomIds, ...stored } = value as PersonalLayout;
      const parsed = sanitizeProjectViewLayout(stored);
      if (!parsed) return null;
      // Ignore non-column attributes even in a manually edited browser entry.
      const { columnOrder, columnWidths, hiddenColumns, customColumns } = parsed;
      const result: PersonalLayout = {};
      if (columnOrder) result.columnOrder = columnOrder;
      if (columnWidths) result.columnWidths = columnWidths;
      if (hiddenColumns) result.hiddenColumns = hiddenColumns;
      if (customColumns) result.customColumns = customColumns;
      if (Array.isArray(hiddenCustomIds)) {
        result.hiddenCustomIds = customColumns?.filter(c => hiddenCustomIds.includes(c.id)).map(c => c.id);
      }
      return result;
    }
    // Phase 18 stored only the visible custom columns. Repair duplicate or
    // malformed entries individually without ever relaxing the server parser.
    const unique = new Map<string, CustomFieldColumn>();
    for (const item of value) {
      const col = parseCustomColumns([item])?.[0];
      if (col && !unique.has(col.id)) unique.set(col.id, col);
    }
    const customColumns = parseCustomColumns([...unique.values()]);
    return customColumns && (unique.size || !value.length) ? { customColumns } : null;
  } catch { return null; }
}

export function listColumns(opts: TaskListViewOptions, fields: Field[], layout: PersonalLayout) {
  const { i18n: { t }, project, tasks } = opts;
  const hidden = new Set(layout.hiddenColumns);
  const hasKey = project.kind === "development" || project.devSettings !== null || tasks.some(task => task.issueKey != null);
  const keys: ListColumnKey[] = resolveOrderedListColumns(layout.columnOrder);
  if (hasKey) {
    const index = layout.columnOrder?.indexOf("issueKey") ?? -1;
    keys.splice(Math.max(0, index), 0, "issueKey");
  }
  // The label distinguishes columns in the header and visibility menu only.
  const hasStatusName = fields.some(f => f.name.trim().toLowerCase() === t("list.col.status").toLowerCase());
  const builtin = (key: ListColumnKey): Column => {
    const [min, max, initial] = LIST_COLUMN_WIDTHS[key];
    const name = key === "title" ? t("task.col.title") : key === "issueKey" ? t("task.col.key") :
      key === "status" && hasStatusName ? t("list.col.taskStatus") : t(`list.col.${key}`);
    return { id: key, builtin: key, name, min, max, initial, width: layout.columnWidths?.[key] ?? initial,
      visible: key === "title" || !hidden.has(key) };
  };
  const byId = new Map(fields.map(f => [f.id, f]));
  function custom(field: Field, saved?: CustomFieldColumn): Column {
    const initial = initialWidth(field);
    return { field, id: field.id, name: field.name, initial, min: 96, max: 480,
      width: saved?.width ?? initial, visible: !!saved && !layout.hiddenCustomIds?.includes(field.id) };
  }
  const cols = keys.map(builtin);
  // Slots include hidden built-ins so grouping or a temporary pane cannot shift the saved position.
  const saved = layout.customColumns ?? [];
  for (const col of [...saved].reverse()) {
    const field = byId.get(col.id);
    if (!field) continue;
    byId.delete(col.id);
    cols.splice(Math.min(keys.length, col.slot ?? keys.length), 0, custom(field, col));
  }
  cols.unshift(builtin("title"));
  for (const field of byId.values()) cols.push(custom(field));
  return project.statuses?.length === 0 ? cols.filter(col => col.id !== "status") : cols;
}

export function inTable(col: Column, opts: TaskListViewOptions) {
  if (!col.visible) return false;
  if (col.id === "section") return !!opts.sections?.length && (opts.layout?.groupBy ?? "section") !== "section";
  if (!opts.layout && (col.id === "startOn" || col.id === "dueOn")) {
    const key = col.id;
    return opts.tasks.some(task => task[key] !== null);
  }
  return true;
}

// Avoid duplicating long field IDs in the 4 KiB view payload. columnOrder
// stays compatible with clients that only know about built-in columns.
export function snapshot(cols: Column[], autoTitle: boolean): PersonalLayout {
  const columnOrder: ProjectViewColumnId[] = [], hiddenColumns: ProjectViewColumnId[] = [];
  const columnWidths: NonNullable<ProjectViewLayout["columnWidths"]> = {};
  const customColumns: CustomFieldColumn[] = [];
  const hiddenCustomIds: string[] = [];
  for (const col of cols) {
    if (col.builtin) {
      if (col.builtin !== "title") {
        columnOrder.push(col.builtin);
        if (!col.visible) hiddenColumns.push(col.builtin);
      }
      if (col.builtin === "title" ? !autoTitle : col.width !== col.initial) columnWidths[col.builtin] = col.width;
    } else if (col.field) {
      if (!col.visible) hiddenCustomIds.push(col.field.id);
      customColumns.push({ id: col.field.id, width: col.width, slot: columnOrder.length });
    }
  }
  return { columnOrder, hiddenColumns, columnWidths, customColumns, hiddenCustomIds };
}

export function insertColumn(cols: Column[], source: Column, target: Column, after: boolean) {
  if (source === target || source.id === "title" || target.id === "title") return cols;
  const next = cols.filter(c => c !== source);
  next.splice(next.indexOf(target) + Number(after), 0, source);
  return next.every((c, i) => c === cols[i]) ? cols : next;
}

// The add/manage dialog edits the custom subset. Keep the mixed order of
// other columns when it adds, hides or reorders fields.
export function mergeCustom(layout: PersonalLayout, draft: CustomFieldColumn[]): PersonalLayout {
  const previous = layout.customColumns ?? [];
  const keep = new Set(draft.map(c => c.id));
  const hiddenCustomIds = previous.filter(c => !keep.has(c.id)).map(c => c.id);
  // Replace the visible subsequence, preserving the slots occupied by hidden columns.
  let index = 0;
  const customColumns = previous.map(c => {
    if (!keep.has(c.id)) return c;
    const { id, width } = draft[index++]!;
    return { id, width, slot: c.slot };
  });
  const end = layout.columnOrder?.length ?? 0;
  for (const { id, width } of draft.slice(index)) customColumns.push({ id, width, slot: end });
  return { ...layout, customColumns, hiddenCustomIds };
}
