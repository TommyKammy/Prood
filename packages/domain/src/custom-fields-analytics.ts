import {
  isValidEntityId,
  type CustomFieldId,
  type CustomFieldOptionId,
  type UserId,
  type WorkspaceCustomFieldId,
} from "./id.js";
import { isValidIsoDate } from "./iso-date.js";
import type {
  CustomFieldOptionDefinition,
  CustomFieldType,
  CustomFieldValue,
} from "./custom-fields.js";

export interface NumericAggregationSummary {
  sum: number;
  avg: number | null;
  min: number | null;
  max: number | null;
  populatedCount: number;
  emptyCount: number;
  totalCount: number;
}

function roundSafe(value: number): number {
  const rounded = Math.round(value * 1_000_000) / 1_000_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/**
 * Computes exact numeric aggregations distinguishing `0` (populated) from
 * `null`/`undefined` (empty). Average denominator is `populatedCount`.
 */
export function aggregateNumericFieldValues(
  values: readonly (number | null | undefined)[],
): NumericAggregationSummary {
  let sum = 0;
  let min: number | null = null;
  let max: number | null = null;
  let populatedCount = 0;
  let emptyCount = 0;

  for (const raw of values) {
    if (raw === null || raw === undefined || typeof raw !== "number" || !Number.isFinite(raw)) {
      emptyCount += 1;
      continue;
    }
    const v = Object.is(raw, -0) ? 0 : raw;
    sum += v;
    if (min === null || v < min) min = v;
    if (max === null || v > max) max = v;
    populatedCount += 1;
  }

  return {
    sum: roundSafe(sum),
    avg: populatedCount > 0 ? roundSafe(sum / populatedCount) : null,
    min,
    max,
    populatedCount,
    emptyCount,
    totalCount: values.length,
  };
}

export interface CategoricalAggregationBucket {
  key: string;
  label: string;
  count: number;
}

export interface CategoricalAggregationSummary {
  buckets: CategoricalAggregationBucket[];
  populatedCount: number;
  emptyCount: number;
  totalCount: number;
}

/**
 * Computes categorical counts for `single_select`, `multi_select`, `boolean`,
 * or `user` custom fields. For `multi_select`, a task contributes to each
 * selected option bucket while `populatedCount` counts distinct non-empty tasks.
 */
export function aggregateCategoricalFieldValues(input: {
  fieldType: "single_select" | "multi_select" | "boolean" | "user";
  values: readonly (CustomFieldValue | null | undefined)[];
  options?: readonly CustomFieldOptionDefinition[];
  userNames?: ReadonlyMap<string, string>;
}): CategoricalAggregationSummary {
  const counts = new Map<string, { label: string; count: number }>();
  if (
    (input.fieldType === "single_select" || input.fieldType === "multi_select") &&
    input.options
  ) {
    for (const opt of input.options) {
      if (!opt.archived) {
        counts.set(opt.id, { label: opt.label, count: 0 });
      }
    }
  } else if (input.fieldType === "boolean") {
    counts.set("true", { label: "true", count: 0 });
    counts.set("false", { label: "false", count: 0 });
  }

  let populatedCount = 0;
  let emptyCount = 0;
  for (const raw of input.values) {
    if (raw === null || raw === undefined) {
      emptyCount += 1;
      continue;
    }
    if (input.fieldType === "multi_select") {
      if (!Array.isArray(raw) || raw.length === 0) {
        emptyCount += 1;
        continue;
      }
      populatedCount += 1;
      for (const optId of new Set(raw)) {
        if (typeof optId !== "string") continue;
        const existing = counts.get(optId);
        if (existing) {
          existing.count += 1;
        } else {
          const opt = input.options?.find((o) => o.id === optId);
          counts.set(optId, { label: opt?.label ?? optId, count: 1 });
        }
      }
    } else if (input.fieldType === "boolean") {
      if (typeof raw !== "boolean") {
        emptyCount += 1;
        continue;
      }
      populatedCount += 1;
      const key = raw ? "true" : "false";
      counts.set(key, { label: key, count: (counts.get(key)?.count ?? 0) + 1 });
    } else if (input.fieldType === "single_select") {
      if (typeof raw !== "string" || raw.length === 0) {
        emptyCount += 1;
        continue;
      }
      populatedCount += 1;
      const existing = counts.get(raw);
      if (existing) {
        existing.count += 1;
      } else {
        const opt = input.options?.find((o) => o.id === raw);
        counts.set(raw, { label: opt?.label ?? raw, count: 1 });
      }
    } else {
      if (typeof raw !== "string" || raw.length === 0) {
        emptyCount += 1;
        continue;
      }
      populatedCount += 1;
      const label = input.userNames?.get(raw) ?? raw;
      const existing = counts.get(raw);
      if (existing) {
        existing.count += 1;
      } else {
        counts.set(raw, { label, count: 1 });
      }
    }
  }

  return {
    buckets: Array.from(counts.entries()).map(([key, v]) => ({
      key,
      label: v.label,
      count: v.count,
    })),
    populatedCount,
    emptyCount,
    totalCount: input.values.length,
  };
}

/**
 * Computes the canonical cross-project rollup identity for a custom field
 * definition. Library-linked fields merge ONLY when library ID, type, and unit
 * match; project-local fields remain isolated by their own `cfd_*` ID so
 * same-name different-ID fields never collide silently (UX-184).
 */
export function resolveCrossProjectFieldKey(def: {
  id: CustomFieldId;
  libraryFieldId: WorkspaceCustomFieldId | null;
  fieldType: CustomFieldType;
  unit: string | null;
}): string {
  if (def.libraryFieldId) {
    return `lib:${def.libraryFieldId}:${def.fieldType}:${def.unit ?? ""}`;
  }
  return `local:${def.id}`;
}

export const CUSTOM_FIELD_SEARCH_OPERATORS = [
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "between",
  "before",
  "after",
  "contains",
  "in",
  "not_in",
  "contains_any",
  "contains_all",
  "is_true",
  "is_false",
  "is_empty",
  "is_not_empty",
] as const;

export type CustomFieldSearchOperator =
  (typeof CUSTOM_FIELD_SEARCH_OPERATORS)[number];

const SEARCH_OP_SET = /*#__PURE__*/ new Set<string>(
  CUSTOM_FIELD_SEARCH_OPERATORS,
);

export const MAX_CUSTOM_FIELD_SEARCH_CLAUSES = 10;

export interface CustomFieldSearchClause {
  fieldId?: CustomFieldId;
  libraryFieldId?: WorkspaceCustomFieldId;
  operator: CustomFieldSearchOperator;
  value?: string | number | boolean;
  min?: string | number;
  max?: string | number;
  values?: string[];
}

const ALLOWED_CLAUSE_KEYS = new Set([
  "fieldId",
  "libraryFieldId",
  "operator",
  "value",
  "min",
  "max",
  "values",
]);

/** Validates typed custom field search filter clauses for search API and saved searches (UX-186). */
export function validateCustomFieldSearchClauses(
  raw: unknown,
): { ok: true; clauses: CustomFieldSearchClause[] } | { ok: false } {
  if (raw === undefined || raw === null) {
    return { ok: true, clauses: [] };
  }
  if (!Array.isArray(raw) || raw.length > MAX_CUSTOM_FIELD_SEARCH_CLAUSES) {
    return { ok: false };
  }
  const clauses: CustomFieldSearchClause[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { ok: false };
    }
    const rec = item as Record<string, unknown>;
    for (const k of Object.keys(rec)) {
      if (!ALLOWED_CLAUSE_KEYS.has(k)) return { ok: false };
    }
    const hasField = rec.fieldId !== undefined;
    const hasLib = rec.libraryFieldId !== undefined;
    if (hasField === hasLib) {
      return { ok: false };
    }
    if (hasField && (typeof rec.fieldId !== "string" || !isValidEntityId("cfd", rec.fieldId))) {
      return { ok: false };
    }
    if (
      hasLib &&
      (typeof rec.libraryFieldId !== "string" ||
        !isValidEntityId("wcf", rec.libraryFieldId))
    ) {
      return { ok: false };
    }
    if (typeof rec.operator !== "string" || !SEARCH_OP_SET.has(rec.operator)) {
      return { ok: false };
    }
    const op = rec.operator as CustomFieldSearchOperator;
    const clause: CustomFieldSearchClause = {
      ...(hasField ? { fieldId: rec.fieldId as CustomFieldId } : {}),
      ...(hasLib ? { libraryFieldId: rec.libraryFieldId as WorkspaceCustomFieldId } : {}),
      operator: op,
    };

    if (op === "is_empty" || op === "is_not_empty" || op === "is_true" || op === "is_false") {
      clauses.push(clause);
      continue;
    }
    if (op === "between") {
      const validMin =
        rec.min === undefined ||
        (typeof rec.min === "number" && Number.isFinite(rec.min)) ||
        (typeof rec.min === "string" && isValidIsoDate(rec.min));
      const validMax =
        rec.max === undefined ||
        (typeof rec.max === "number" && Number.isFinite(rec.max)) ||
        (typeof rec.max === "string" && isValidIsoDate(rec.max));
      if (!validMin || !validMax || (rec.min === undefined && rec.max === undefined)) {
        return { ok: false };
      }
      if (rec.min !== undefined) clause.min = rec.min as string | number;
      if (rec.max !== undefined) clause.max = rec.max as string | number;
      clauses.push(clause);
      continue;
    }
    if (
      op === "in" ||
      op === "not_in" ||
      op === "contains_any" ||
      op === "contains_all"
    ) {
      if (
        !Array.isArray(rec.values) ||
        rec.values.length === 0 ||
        rec.values.length > 50 ||
        !rec.values.every((v) => typeof v === "string" && v.length > 0 && v.length <= 128)
      ) {
        return { ok: false };
      }
      clause.values = [...new Set(rec.values as string[])];
      clauses.push(clause);
      continue;
    }
    if (
      typeof rec.value !== "string" &&
      !(typeof rec.value === "number" && Number.isFinite(rec.value)) &&
      typeof rec.value !== "boolean"
    ) {
      return { ok: false };
    }
    if (typeof rec.value === "string" && rec.value.length > 500) {
      return { ok: false };
    }
    clause.value = rec.value;
    clauses.push(clause);
  }
  return { ok: true, clauses };
}

function isEmptyFieldValue(value: CustomFieldValue | null | undefined): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  return false;
}

export interface SearchableCustomFieldDef {
  id: CustomFieldId;
  libraryFieldId: WorkspaceCustomFieldId | null;
  fieldType: CustomFieldType;
}

/** Evaluates typed custom field search clauses (AND semantics) against one task's values. */
export function matchesCustomFieldSearchClauses(
  taskValues: Readonly<Record<string, CustomFieldValue>>,
  projectFieldDefs: readonly SearchableCustomFieldDef[],
  clauses: readonly CustomFieldSearchClause[],
): boolean {
  if (clauses.length === 0) return true;
  const byId = new Map<CustomFieldId, SearchableCustomFieldDef>();
  const byLibId = new Map<WorkspaceCustomFieldId, SearchableCustomFieldDef>();
  for (const def of projectFieldDefs) {
    byId.set(def.id, def);
    if (def.libraryFieldId) {
      byLibId.set(def.libraryFieldId, def);
    }
  }

  for (const clause of clauses) {
    const def = clause.fieldId
      ? byId.get(clause.fieldId)
      : clause.libraryFieldId
        ? byLibId.get(clause.libraryFieldId)
        : undefined;
    if (!def) {
      if (clause.operator === "is_empty") continue;
      return false;
    }
    const raw = taskValues[def.id];
    const empty = isEmptyFieldValue(raw);

    switch (clause.operator) {
      case "is_empty":
        if (!empty) return false;
        break;
      case "is_not_empty":
        if (empty) return false;
        break;
      case "is_true":
        if (def.fieldType !== "boolean" || raw !== true) return false;
        break;
      case "is_false":
        if (def.fieldType !== "boolean" || raw !== false) return false;
        break;
      case "contains": {
        if (def.fieldType !== "text" || typeof raw !== "string" || typeof clause.value !== "string") {
          return false;
        }
        const hay = raw.normalize("NFKC").toLowerCase();
        const needle = clause.value.normalize("NFKC").toLowerCase();
        if (!hay.includes(needle)) return false;
        break;
      }
      case "eq": {
        if (empty) return false;
        if (def.fieldType === "text" && typeof raw === "string" && typeof clause.value === "string") {
          if (raw.normalize("NFKC").toLowerCase() !== clause.value.normalize("NFKC").toLowerCase()) {
            return false;
          }
        } else if (raw !== clause.value) {
          return false;
        }
        break;
      }
      case "neq": {
        if (empty) return false;
        if (def.fieldType === "text" && typeof raw === "string" && typeof clause.value === "string") {
          if (raw.normalize("NFKC").toLowerCase() === clause.value.normalize("NFKC").toLowerCase()) {
            return false;
          }
        } else if (raw === clause.value) {
          return false;
        }
        break;
      }
      case "gt":
        if (def.fieldType !== "number" || typeof raw !== "number" || typeof clause.value !== "number" || !(raw > clause.value)) {
          return false;
        }
        break;
      case "gte":
        if (def.fieldType !== "number" || typeof raw !== "number" || typeof clause.value !== "number" || !(raw >= clause.value)) {
          return false;
        }
        break;
      case "lt":
        if (def.fieldType !== "number" || typeof raw !== "number" || typeof clause.value !== "number" || !(raw < clause.value)) {
          return false;
        }
        break;
      case "lte":
        if (def.fieldType !== "number" || typeof raw !== "number" || typeof clause.value !== "number" || !(raw <= clause.value)) {
          return false;
        }
        break;
      case "before":
        if (def.fieldType !== "date" || typeof raw !== "string" || typeof clause.value !== "string" || !(raw < clause.value)) {
          return false;
        }
        break;
      case "after":
        if (def.fieldType !== "date" || typeof raw !== "string" || typeof clause.value !== "string" || !(raw > clause.value)) {
          return false;
        }
        break;
      case "between": {
        if (empty) return false;
        if (def.fieldType === "number") {
          if (typeof raw !== "number") return false;
          if (typeof clause.min === "number" && raw < clause.min) return false;
          if (typeof clause.max === "number" && raw > clause.max) return false;
        } else if (def.fieldType === "date") {
          if (typeof raw !== "string") return false;
          if (typeof clause.min === "string" && raw < clause.min) return false;
          if (typeof clause.max === "string" && raw > clause.max) return false;
        } else {
          return false;
        }
        break;
      }
      case "in": {
        if (empty || !clause.values) return false;
        if (def.fieldType === "single_select" && typeof raw === "string") {
          if (!clause.values.includes(raw)) return false;
        } else if (def.fieldType === "user" && typeof raw === "string") {
          if (!clause.values.includes(raw as UserId)) return false;
        } else {
          return false;
        }
        break;
      }
      case "not_in": {
        if (!clause.values) return false;
        if (empty) break;
        if (def.fieldType === "single_select" && typeof raw === "string") {
          if (clause.values.includes(raw)) return false;
        } else if (def.fieldType === "user" && typeof raw === "string") {
          if (clause.values.includes(raw as UserId)) return false;
        } else {
          return false;
        }
        break;
      }
      case "contains_any": {
        if (def.fieldType !== "multi_select" || !Array.isArray(raw) || !clause.values) return false;
        if (!clause.values.some((optId) => raw.includes(optId as CustomFieldOptionId))) {
          return false;
        }
        break;
      }
      case "contains_all": {
        if (def.fieldType !== "multi_select" || !Array.isArray(raw) || !clause.values) return false;
        if (!clause.values.every((optId) => raw.includes(optId as CustomFieldOptionId))) {
          return false;
        }
        break;
      }
    }
  }
  return true;
}
