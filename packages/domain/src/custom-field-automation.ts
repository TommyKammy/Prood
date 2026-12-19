import {
  type CustomFieldOptionDefinition,
  type CustomFieldType,
  type CustomFieldValue,
  MAX_CUSTOM_FIELD_MULTI_SELECT_VALUES,
  MAX_CUSTOM_FIELD_TEXT_VALUE_LENGTH,
} from "./custom-fields.js";
import {
  isValidEntityId,
  type CustomFieldId,
  type CustomFieldOptionId,
  type UserId,
} from "./id.js";
import { isValidIsoDate } from "./iso-date.js";

export const MAX_CUSTOM_FIELD_CONDITION_CLAUSES = 20;
export const MAX_CUSTOM_FIELD_CONDITION_DEPTH = 3;
export const MAX_RELATIVE_DATE_DAYS = 3650;
export const MAX_AUTOMATION_CASCADE_DEPTH = 5;

export type CustomFieldConditionCombinator = "and" | "or";
export type CustomFieldTriggerChangeKind = "any" | "set" | "cleared";

export type CustomFieldConditionOperator =
  | "is_empty"
  | "is_not_empty"
  | "eq"
  | "neq"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "between"
  | "on"
  | "before"
  | "after"
  | "today"
  | "before_today"
  | "after_today"
  | "within_next_days"
  | "past_days"
  | "in"
  | "contains_any"
  | "contains_all"
  | "equals_set"
  | "is_true"
  | "is_false"
  | "contains"
  | "not_contains"
  | "starts_with";

export interface CustomFieldConditionClause {
  readonly kind: "clause";
  readonly fieldId: CustomFieldId;
  readonly op: CustomFieldConditionOperator;
  readonly value?: string | number | boolean;
  readonly valueTo?: string | number;
  readonly days?: number;
  readonly optionIds?: CustomFieldOptionId[];
  readonly caseSensitive?: boolean;
}

export interface CustomFieldConditionGroup {
  readonly combinator: CustomFieldConditionCombinator;
  readonly conditions: CustomFieldConditionNode[];
}

export type CustomFieldConditionNode =
  | CustomFieldConditionClause
  | CustomFieldConditionGroup;

export interface RelativeDateActionValue {
  readonly relativeDays: number;
}

export type CustomFieldActionValue =
  | CustomFieldValue
  | null
  | RelativeDateActionValue;

export interface CustomFieldConditionTraceEntry {
  readonly clauseId: string;
  readonly fieldId: CustomFieldId;
  readonly fieldName?: string;
  readonly op: CustomFieldConditionOperator;
  readonly matched: boolean;
  readonly actual: CustomFieldValue | null;
  readonly brokenReference?: boolean;
  readonly reason?: string;
}

const VALID_COMBINATORS = new Set<string>(["and", "or"]);
const VALID_CHANGE_KINDS = new Set<string>(["any", "set", "cleared"]);

const OPERATORS_BY_TYPE: Readonly<Record<CustomFieldType, ReadonlySet<CustomFieldConditionOperator>>> = {
  text: new Set<CustomFieldConditionOperator>([
    "is_empty",
    "is_not_empty",
    "eq",
    "neq",
    "contains",
    "not_contains",
    "starts_with",
  ]),
  number: new Set<CustomFieldConditionOperator>([
    "is_empty",
    "is_not_empty",
    "eq",
    "neq",
    "gt",
    "gte",
    "lt",
    "lte",
    "between",
  ]),
  date: new Set<CustomFieldConditionOperator>([
    "is_empty",
    "is_not_empty",
    "on",
    "before",
    "after",
    "between",
    "today",
    "before_today",
    "after_today",
    "within_next_days",
    "past_days",
  ]),
  single_select: new Set<CustomFieldConditionOperator>([
    "is_empty",
    "is_not_empty",
    "eq",
    "neq",
    "in",
  ]),
  multi_select: new Set<CustomFieldConditionOperator>([
    "is_empty",
    "is_not_empty",
    "contains_any",
    "contains_all",
    "equals_set",
  ]),
  user: new Set<CustomFieldConditionOperator>([
    "is_empty",
    "is_not_empty",
    "eq",
    "neq",
  ]),
  boolean: new Set<CustomFieldConditionOperator>([
    "is_empty",
    "is_not_empty",
    "is_true",
    "is_false",
  ]),
};

const ALL_OPERATORS = new Set<string>([
  "is_empty",
  "is_not_empty",
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "between",
  "on",
  "before",
  "after",
  "today",
  "before_today",
  "after_today",
  "within_next_days",
  "past_days",
  "in",
  "contains_any",
  "contains_all",
  "equals_set",
  "is_true",
  "is_false",
  "contains",
  "not_contains",
  "starts_with",
]);

const CLAUSE_ALLOWED_KEYS = new Set<string>([
  "kind",
  "fieldId",
  "op",
  "value",
  "valueTo",
  "days",
  "optionIds",
  "caseSensitive",
]);

const GROUP_ALLOWED_KEYS = new Set<string>(["combinator", "conditions"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(obj).every((k) => allowed.has(k));
}

export function isCustomFieldTriggerChangeKind(
  value: unknown,
): value is CustomFieldTriggerChangeKind {
  return typeof value === "string" && VALID_CHANGE_KINDS.has(value);
}

export function isRelativeDateActionValue(
  value: unknown,
): value is RelativeDateActionValue {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== "relativeDays") return false;
  const days = value.relativeDays;
  return (
    typeof days === "number" &&
    Number.isInteger(days) &&
    days >= -MAX_RELATIVE_DATE_DAYS &&
    days <= MAX_RELATIVE_DATE_DAYS
  );
}

export function getAllowedOperatorsForFieldType(
  fieldType: CustomFieldType,
): readonly CustomFieldConditionOperator[] {
  return Array.from(OPERATORS_BY_TYPE[fieldType]);
}

export function isCustomFieldValueEmpty(
  value: CustomFieldValue | null | undefined,
): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.length === 0;
  if (Array.isArray(value)) return value.length === 0;
  // 0 (number) and false (boolean) are explicitly NOT empty.
  return false;
}

/**
 * Canonical equality check for two custom-field values.
 * Distinguishes `0` vs `null`, `false` vs `null`, and compares `multi_select` sets ignoring order.
 */
export function areCustomFieldValuesEqual(
  a: CustomFieldValue | null | undefined,
  b: CustomFieldValue | null | undefined,
): boolean {
  const normA = a === undefined ? null : a;
  const normB = b === undefined ? null : b;
  if (normA === null || normB === null) {
    return normA === normB;
  }
  if (Array.isArray(normA) || Array.isArray(normB)) {
    if (!Array.isArray(normA) || !Array.isArray(normB)) return false;
    const setA = Array.from(new Set(normA)).sort();
    const setB = Array.from(new Set(normB)).sort();
    if (setA.length !== setB.length) return false;
    return setA.every((item, idx) => item === setB[idx]);
  }
  if (typeof normA === "number" && typeof normB === "number") {
    const x = Object.is(normA, -0) ? 0 : normA;
    const y = Object.is(normB, -0) ? 0 : normB;
    return x === y;
  }
  return normA === normB;
}

/**
 * Pure UTC calendar arithmetic adding `deltaDays` to an ISO `YYYY-MM-DD` date.
 * Handles month-end and leap years deterministically without local timezone drift.
 */
export function addIsoDays(isoDate: string, deltaDays: number): string {
  if (!isValidIsoDate(isoDate) || !Number.isInteger(deltaDays)) {
    throw new Error(`Invalid addIsoDays arguments: ${isoDate}, ${deltaDays}`);
  }
  const [yStr, mStr, dStr] = isoDate.split("-");
  const utc = Date.UTC(Number(yStr), Number(mStr) - 1, Number(dStr) + deltaDays);
  const dt = new Date(utc);
  const y = String(dt.getUTCFullYear()).padStart(4, "0");
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function isConditionGroup(
  node: CustomFieldConditionNode,
): node is CustomFieldConditionGroup {
  return "combinator" in node;
}

function parseClause(raw: unknown): CustomFieldConditionClause | null {
  if (!isPlainObject(raw) || !hasOnlyKeys(raw, CLAUSE_ALLOWED_KEYS)) {
    return null;
  }
  if (raw.kind !== undefined && raw.kind !== "clause") {
    return null;
  }
  if (typeof raw.fieldId !== "string" || !isValidEntityId("cfd", raw.fieldId)) {
    return null;
  }
  if (typeof raw.op !== "string" || !ALL_OPERATORS.has(raw.op)) {
    return null;
  }
  const op = raw.op as CustomFieldConditionOperator;

  if (raw.value !== undefined) {
    if (
      typeof raw.value !== "string" &&
      typeof raw.value !== "number" &&
      typeof raw.value !== "boolean"
    ) {
      return null;
    }
    if (typeof raw.value === "number" && !Number.isFinite(raw.value)) {
      return null;
    }
    if (typeof raw.value === "string" && raw.value.length > MAX_CUSTOM_FIELD_TEXT_VALUE_LENGTH) {
      return null;
    }
  }
  if (raw.valueTo !== undefined) {
    if (typeof raw.valueTo !== "string" && typeof raw.valueTo !== "number") {
      return null;
    }
    if (typeof raw.valueTo === "number" && !Number.isFinite(raw.valueTo)) {
      return null;
    }
    if (typeof raw.valueTo === "string" && raw.valueTo.length > MAX_CUSTOM_FIELD_TEXT_VALUE_LENGTH) {
      return null;
    }
  }
  if (raw.days !== undefined) {
    if (
      typeof raw.days !== "number" ||
      !Number.isInteger(raw.days) ||
      raw.days < 0 ||
      raw.days > MAX_RELATIVE_DATE_DAYS
    ) {
      return null;
    }
  }
  let optionIds: CustomFieldOptionId[] | undefined;
  if (raw.optionIds !== undefined) {
    if (
      !Array.isArray(raw.optionIds) ||
      raw.optionIds.length > MAX_CUSTOM_FIELD_MULTI_SELECT_VALUES
    ) {
      return null;
    }
    const unique: CustomFieldOptionId[] = [];
    const seen = new Set<string>();
    for (const item of raw.optionIds) {
      if (typeof item !== "string" || !isValidEntityId("cfo", item)) {
        return null;
      }
      if (!seen.has(item)) {
        seen.add(item);
        unique.push(item as CustomFieldOptionId);
      }
    }
    optionIds = unique;
  }
  if (raw.caseSensitive !== undefined && typeof raw.caseSensitive !== "boolean") {
    return null;
  }

  const clause: CustomFieldConditionClause = {
    kind: "clause",
    fieldId: raw.fieldId as CustomFieldId,
    op,
    ...(raw.value !== undefined
      ? {
          value:
            typeof raw.value === "number" && Object.is(raw.value, -0)
              ? 0
              : raw.value,
        }
      : {}),
    ...(raw.valueTo !== undefined
      ? {
          valueTo:
            typeof raw.valueTo === "number" && Object.is(raw.valueTo, -0)
              ? 0
              : raw.valueTo,
        }
      : {}),
    ...(raw.days !== undefined ? { days: raw.days } : {}),
    ...(optionIds !== undefined ? { optionIds } : {}),
    ...(raw.caseSensitive !== undefined ? { caseSensitive: raw.caseSensitive } : {}),
  };
  return clause;
}

/**
 * Strictly parses a nested AND/OR custom-field condition group.
 * Enforces max nesting depth (`3`) and max total leaf clauses (`20`).
 */
export function parseCustomFieldConditionGroup(
  raw: unknown,
): CustomFieldConditionGroup | null {
  let clauseCount = 0;

  function parseGroup(node: unknown, depth: number): CustomFieldConditionGroup | null {
    if (depth > MAX_CUSTOM_FIELD_CONDITION_DEPTH) return null;
    if (!isPlainObject(node) || !hasOnlyKeys(node, GROUP_ALLOWED_KEYS)) {
      return null;
    }
    if (typeof node.combinator !== "string" || !VALID_COMBINATORS.has(node.combinator)) {
      return null;
    }
    if (!Array.isArray(node.conditions) || node.conditions.length === 0) {
      return null;
    }
    if (node.conditions.length > MAX_CUSTOM_FIELD_CONDITION_CLAUSES) {
      return null;
    }
    const parsedNodes: CustomFieldConditionNode[] = [];
    for (const child of node.conditions) {
      if (isPlainObject(child) && "combinator" in child) {
        const subGroup = parseGroup(child, depth + 1);
        if (!subGroup) return null;
        parsedNodes.push(subGroup);
      } else {
        clauseCount += 1;
        if (clauseCount > MAX_CUSTOM_FIELD_CONDITION_CLAUSES) return null;
        const clause = parseClause(child);
        if (!clause) return null;
        parsedNodes.push(clause);
      }
    }
    return {
      combinator: node.combinator as CustomFieldConditionCombinator,
      conditions: parsedNodes,
    };
  }

  return parseGroup(raw, 1);
}

/**
 * Collects all custom-field IDs and select-option references used in a condition tree.
 */
export function extractConditionFieldRefs(
  group: CustomFieldConditionGroup | undefined,
): {
  fieldIds: CustomFieldId[];
  optionRefs: Array<{ fieldId: CustomFieldId; optionId: CustomFieldOptionId }>;
} {
  const fieldIdSet = new Set<CustomFieldId>();
  const optionRefMap = new Map<string, { fieldId: CustomFieldId; optionId: CustomFieldOptionId }>();

  function visit(node: CustomFieldConditionNode): void {
    if (isConditionGroup(node)) {
      for (const child of node.conditions) visit(child);
      return;
    }
    fieldIdSet.add(node.fieldId);
    if (typeof node.value === "string" && isValidEntityId("cfo", node.value)) {
      const key = `${node.fieldId}:${node.value}`;
      optionRefMap.set(key, {
        fieldId: node.fieldId,
        optionId: node.value as CustomFieldOptionId,
      });
    }
    if (node.optionIds) {
      for (const optId of node.optionIds) {
        const key = `${node.fieldId}:${optId}`;
        optionRefMap.set(key, { fieldId: node.fieldId, optionId: optId });
      }
    }
  }

  if (group) visit(group);
  return {
    fieldIds: Array.from(fieldIdSet),
    optionRefs: Array.from(optionRefMap.values()),
  };
}

/**
 * Validates that every clause in a condition group matches its active field's
 * type, allowed operator set, value shape, and existing option IDs.
 */
export function validateConditionGroupAgainstFields(
  group: CustomFieldConditionGroup,
  fieldsById: ReadonlyMap<
    CustomFieldId,
    { fieldType: CustomFieldType; options: readonly CustomFieldOptionDefinition[] }
  >,
): boolean {
  function validateClause(clause: CustomFieldConditionClause): boolean {
    const def = fieldsById.get(clause.fieldId);
    if (!def) return false;
    if (!OPERATORS_BY_TYPE[def.fieldType].has(clause.op)) return false;

    if (clause.op === "is_empty" || clause.op === "is_not_empty") {
      return (
        clause.value === undefined &&
        clause.valueTo === undefined &&
        clause.days === undefined &&
        clause.optionIds === undefined
      );
    }

    switch (def.fieldType) {
      case "number": {
        if (clause.days !== undefined || clause.optionIds !== undefined) return false;
        if (typeof clause.value !== "number" || !Number.isFinite(clause.value)) {
          return false;
        }
        if (clause.op === "between") {
          return (
            typeof clause.valueTo === "number" &&
            Number.isFinite(clause.valueTo) &&
            clause.value <= clause.valueTo
          );
        }
        return clause.valueTo === undefined;
      }
      case "date": {
        if (clause.optionIds !== undefined) return false;
        if (
          clause.op === "today" ||
          clause.op === "before_today" ||
          clause.op === "after_today"
        ) {
          return (
            clause.value === undefined &&
            clause.valueTo === undefined &&
            clause.days === undefined
          );
        }
        if (clause.op === "within_next_days" || clause.op === "past_days") {
          return (
            clause.value === undefined &&
            clause.valueTo === undefined &&
            typeof clause.days === "number" &&
            Number.isInteger(clause.days) &&
            clause.days >= 0 &&
            clause.days <= MAX_RELATIVE_DATE_DAYS
          );
        }
        if (clause.days !== undefined) return false;
        if (typeof clause.value !== "string" || !isValidIsoDate(clause.value)) {
          return false;
        }
        if (clause.op === "between") {
          return (
            typeof clause.valueTo === "string" &&
            isValidIsoDate(clause.valueTo) &&
            clause.value <= clause.valueTo
          );
        }
        return clause.valueTo === undefined;
      }
      case "single_select": {
        if (clause.valueTo !== undefined || clause.days !== undefined) return false;
        const optIds = new Set(def.options.map((o) => o.id));
        if (clause.op === "in") {
          return (
            clause.value === undefined &&
            Array.isArray(clause.optionIds) &&
            clause.optionIds.length > 0 &&
            clause.optionIds.every((id) => optIds.has(id))
          );
        }
        return (
          clause.optionIds === undefined &&
          typeof clause.value === "string" &&
          optIds.has(clause.value as CustomFieldOptionId)
        );
      }
      case "multi_select": {
        if (
          clause.value !== undefined ||
          clause.valueTo !== undefined ||
          clause.days !== undefined
        ) {
          return false;
        }
        const optIds = new Set(def.options.map((o) => o.id));
        return (
          Array.isArray(clause.optionIds) &&
          clause.optionIds.length > 0 &&
          clause.optionIds.every((id) => optIds.has(id))
        );
      }
      case "user": {
        return (
          clause.valueTo === undefined &&
          clause.days === undefined &&
          clause.optionIds === undefined &&
          typeof clause.value === "string" &&
          isValidEntityId("usr", clause.value)
        );
      }
      case "boolean": {
        return (
          clause.value === undefined &&
          clause.valueTo === undefined &&
          clause.days === undefined &&
          clause.optionIds === undefined
        );
      }
      case "text": {
        return (
          clause.valueTo === undefined &&
          clause.days === undefined &&
          clause.optionIds === undefined &&
          typeof clause.value === "string" &&
          clause.value.length > 0 &&
          clause.value.length <= MAX_CUSTOM_FIELD_TEXT_VALUE_LENGTH
        );
      }
    }
  }

  function validateGroup(g: CustomFieldConditionGroup): boolean {
    if (g.conditions.length === 0) return false;
    return g.conditions.every((node) =>
      isConditionGroup(node) ? validateGroup(node) : validateClause(node),
    );
  }

  return validateGroup(group);
}

function evaluateClause(
  clause: CustomFieldConditionClause,
  clauseId: string,
  values: Readonly<Record<string, CustomFieldValue | null | undefined>>,
  fieldsById: ReadonlyMap<CustomFieldId, { fieldType: CustomFieldType; name?: string }>,
  referenceDate: string,
): CustomFieldConditionTraceEntry {
  const def = fieldsById.get(clause.fieldId);
  const rawActual = values[clause.fieldId];
  const actual: CustomFieldValue | null = rawActual === undefined ? null : rawActual;
  if (!def) {
    return {
      clauseId,
      fieldId: clause.fieldId,
      op: clause.op,
      matched: false,
      actual,
      brokenReference: true,
      reason: "broken_field_reference",
    };
  }

  const base = {
    clauseId,
    fieldId: clause.fieldId,
    ...(def.name !== undefined ? { fieldName: def.name } : {}),
    op: clause.op,
    actual,
  };

  if (clause.op === "is_empty") {
    return { ...base, matched: isCustomFieldValueEmpty(actual) };
  }
  if (clause.op === "is_not_empty") {
    return { ...base, matched: !isCustomFieldValueEmpty(actual) };
  }

  // Explicitly: unset/empty values evaluate to FALSE for every value comparison.
  if (isCustomFieldValueEmpty(actual)) {
    return { ...base, matched: false, reason: "empty" };
  }

  switch (def.fieldType) {
    case "number": {
      if (typeof actual !== "number" || !Number.isFinite(actual)) {
        return { ...base, matched: false, reason: "type_mismatch" };
      }
      const val = Object.is(actual, -0) ? 0 : actual;
      const target = typeof clause.value === "number" ? clause.value : NaN;
      switch (clause.op) {
        case "eq":
          return { ...base, matched: val === target };
        case "neq":
          return { ...base, matched: val !== target };
        case "gt":
          return { ...base, matched: val > target };
        case "gte":
          return { ...base, matched: val >= target };
        case "lt":
          return { ...base, matched: val < target };
        case "lte":
          return { ...base, matched: val <= target };
        case "between": {
          const to = typeof clause.valueTo === "number" ? clause.valueTo : NaN;
          return { ...base, matched: val >= target && val <= to };
        }
        default:
          return { ...base, matched: false, reason: "unsupported_op" };
      }
    }
    case "date": {
      if (typeof actual !== "string" || !isValidIsoDate(actual)) {
        return { ...base, matched: false, reason: "type_mismatch" };
      }
      switch (clause.op) {
        case "on":
          return { ...base, matched: actual === clause.value };
        case "before":
          return {
            ...base,
            matched: typeof clause.value === "string" && actual < clause.value,
          };
        case "after":
          return {
            ...base,
            matched: typeof clause.value === "string" && actual > clause.value,
          };
        case "between":
          return {
            ...base,
            matched:
              typeof clause.value === "string" &&
              typeof clause.valueTo === "string" &&
              actual >= clause.value &&
              actual <= clause.valueTo,
          };
        case "today":
          return { ...base, matched: actual === referenceDate };
        case "before_today":
          return { ...base, matched: actual < referenceDate };
        case "after_today":
          return { ...base, matched: actual > referenceDate };
        case "within_next_days": {
          if (typeof clause.days !== "number" || !isValidIsoDate(referenceDate)) {
            return { ...base, matched: false, reason: "invalid_reference_date" };
          }
          const end = addIsoDays(referenceDate, clause.days);
          return { ...base, matched: actual >= referenceDate && actual <= end };
        }
        case "past_days": {
          if (typeof clause.days !== "number" || !isValidIsoDate(referenceDate)) {
            return { ...base, matched: false, reason: "invalid_reference_date" };
          }
          const start = addIsoDays(referenceDate, -clause.days);
          return { ...base, matched: actual >= start && actual <= referenceDate };
        }
        default:
          return { ...base, matched: false, reason: "unsupported_op" };
      }
    }
    case "single_select": {
      if (typeof actual !== "string") {
        return { ...base, matched: false, reason: "type_mismatch" };
      }
      switch (clause.op) {
        case "eq":
          return { ...base, matched: actual === clause.value };
        case "neq":
          return { ...base, matched: actual !== clause.value };
        case "in":
          return {
            ...base,
            matched: Boolean(clause.optionIds?.includes(actual as CustomFieldOptionId)),
          };
        default:
          return { ...base, matched: false, reason: "unsupported_op" };
      }
    }
    case "multi_select": {
      if (!Array.isArray(actual)) {
        return { ...base, matched: false, reason: "type_mismatch" };
      }
      const actualSet = new Set(actual);
      const targets = clause.optionIds ?? [];
      switch (clause.op) {
        case "contains_any":
          return { ...base, matched: targets.some((id) => actualSet.has(id)) };
        case "contains_all":
          return { ...base, matched: targets.every((id) => actualSet.has(id)) };
        case "equals_set": {
          const targetSet = new Set<string>(targets);
          return {
            ...base,
            matched:
              actualSet.size === targetSet.size &&
              Array.from(targetSet).every((id) => actualSet.has(id)),
          };
        }
        default:
          return { ...base, matched: false, reason: "unsupported_op" };
      }
    }
    case "user": {
      if (typeof actual !== "string") {
        return { ...base, matched: false, reason: "type_mismatch" };
      }
      switch (clause.op) {
        case "eq":
          return { ...base, matched: actual === (clause.value as UserId) };
        case "neq":
          return { ...base, matched: actual !== (clause.value as UserId) };
        default:
          return { ...base, matched: false, reason: "unsupported_op" };
      }
    }
    case "boolean": {
      if (typeof actual !== "boolean") {
        return { ...base, matched: false, reason: "type_mismatch" };
      }
      switch (clause.op) {
        case "is_true":
          return { ...base, matched: actual === true };
        case "is_false":
          return { ...base, matched: actual === false };
        default:
          return { ...base, matched: false, reason: "unsupported_op" };
      }
    }
    case "text": {
      if (typeof actual !== "string" || typeof clause.value !== "string") {
        return { ...base, matched: false, reason: "type_mismatch" };
      }
      const hay = clause.caseSensitive ? actual : actual.toLocaleLowerCase("en-US");
      const needle = clause.caseSensitive
        ? clause.value
        : clause.value.toLocaleLowerCase("en-US");
      switch (clause.op) {
        case "eq":
          return { ...base, matched: hay === needle };
        case "neq":
          return { ...base, matched: hay !== needle };
        case "contains":
          return { ...base, matched: hay.includes(needle) };
        case "not_contains":
          return { ...base, matched: !hay.includes(needle) };
        case "starts_with":
          return { ...base, matched: hay.startsWith(needle) };
        default:
          return { ...base, matched: false, reason: "unsupported_op" };
      }
    }
  }
}

export interface EvaluatedConditionGroupResult {
  readonly matched: boolean;
  readonly brokenReference: boolean;
  readonly trace: CustomFieldConditionTraceEntry[];
}

/**
 * Purely evaluates a nested AND/OR condition group against task custom-field values
 * using a pinned `referenceDate` (`YYYY-MM-DD`).
 */
export function evaluateCustomFieldConditionGroup(input: {
  group: CustomFieldConditionGroup;
  values: Readonly<Record<string, CustomFieldValue | null | undefined>>;
  fieldsById: ReadonlyMap<CustomFieldId, { fieldType: CustomFieldType; name?: string }>;
  referenceDate: string;
}): EvaluatedConditionGroupResult {
  const trace: CustomFieldConditionTraceEntry[] = [];
  let seq = 0;
  let brokenReference = false;

  function evalNode(node: CustomFieldConditionNode): boolean {
    if (isConditionGroup(node)) {
      if (node.combinator === "and") {
        let allMatched = true;
        for (const child of node.conditions) {
          const ok = evalNode(child);
          if (!ok) allMatched = false;
        }
        return allMatched;
      }
      let anyMatched = false;
      for (const child of node.conditions) {
        const ok = evalNode(child);
        if (ok) anyMatched = true;
      }
      return anyMatched;
    }
    seq += 1;
    const entry = evaluateClause(
      node,
      `c_${seq}`,
      input.values,
      input.fieldsById,
      input.referenceDate,
    );
    if (entry.brokenReference) {
      brokenReference = true;
    }
    trace.push(entry);
    return entry.matched;
  }

  const matched = evalNode(input.group);
  return {
    matched: brokenReference ? false : matched,
    brokenReference,
    trace,
  };
}
