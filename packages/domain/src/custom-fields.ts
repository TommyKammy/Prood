import {
  isValidEntityId,
  type CustomFieldId,
  type CustomFieldOptionId,
  type UserId,
} from "./id.js";
import { isValidIsoDate } from "./iso-date.js";

export const CUSTOM_FIELD_TYPES = [
  "text",
  "number",
  "single_select",
  "multi_select",
  "date",
  "user",
  "boolean",
] as const;

export type CustomFieldType = (typeof CUSTOM_FIELD_TYPES)[number];

export const MAX_CUSTOM_FIELDS_PER_PROJECT = 50;
export const MAX_CUSTOM_FIELD_NAME_LENGTH = 80;
export const MAX_CUSTOM_FIELD_DESCRIPTION_LENGTH = 400;
export const MAX_CUSTOM_FIELD_OPTIONS = 50;
export const MAX_CUSTOM_FIELD_OPTION_LABEL_LENGTH = 60;
export const MAX_CUSTOM_FIELD_TEXT_VALUE_LENGTH = 1000;
export const MAX_CUSTOM_FIELD_MULTI_SELECT_VALUES = 25;
export const MAX_CUSTOM_FIELD_FILTER_CLAUSES = 10;
export const MAX_CUSTOM_FIELD_UNIT_LENGTH = 16;

export const CUSTOM_FIELD_OPTION_COLORS = [
  "slate",
  "red",
  "amber",
  "green",
  "blue",
  "indigo",
  "purple",
  "pink",
] as const;

export type CustomFieldOptionColor = (typeof CUSTOM_FIELD_OPTION_COLORS)[number];

export interface CustomFieldOptionDefinition {
  id: CustomFieldOptionId;
  label: string;
  color: CustomFieldOptionColor;
  position: number;
  archived: boolean;
}

export type CustomFieldValue = string | number | boolean | string[];

export interface ParsedCustomFieldFilterToken {
  fieldId: CustomFieldId;
  rawValue: string;
}

export interface ResolvedCustomFieldFilter {
  fieldId: CustomFieldId;
  fieldType: CustomFieldType;
  isEmpty?: boolean;
  textValue?: string;
  numberValue?: number;
  dateValue?: string;
  userValue?: UserId;
  boolValue?: boolean;
  optionId?: CustomFieldOptionId;
}

const CUSTOM_FIELD_TYPE_SET = /*#__PURE__*/ new Set<string>(CUSTOM_FIELD_TYPES);
const CUSTOM_FIELD_COLOR_SET = /*#__PURE__*/ new Set<string>(
  CUSTOM_FIELD_OPTION_COLORS,
);

/** Returns `true` when `value` is a supported Stage 5B custom field type. */
export function isCustomFieldType(value: unknown): value is CustomFieldType {
  return typeof value === "string" && CUSTOM_FIELD_TYPE_SET.has(value);
}

/** Returns `true` when `value` is an allowed option badge color token. */
export function isCustomFieldOptionColor(
  value: unknown,
): value is CustomFieldOptionColor {
  return typeof value === "string" && CUSTOM_FIELD_COLOR_SET.has(value);
}

/** Validates and trims a custom field definition name. */
export function validateCustomFieldName(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_CUSTOM_FIELD_NAME_LENGTH) {
    return null;
  }
  return trimmed;
}

/** Validates and normalizes an optional numeric unit label (e.g. "JPY", "hrs", "%"). */
export function validateCustomFieldUnit(
  fieldType: CustomFieldType,
  rawUnit: unknown,
): { ok: true; unit: string | null } | { ok: false } {
  if (rawUnit === undefined || rawUnit === null || rawUnit === "") {
    return { ok: true, unit: null };
  }
  if (typeof rawUnit !== "string") {
    return { ok: false };
  }
  const trimmed = rawUnit.trim();
  if (trimmed.length === 0) {
    return { ok: true, unit: null };
  }
  if (fieldType !== "number") {
    return { ok: false };
  }
  if (
    trimmed.length > MAX_CUSTOM_FIELD_UNIT_LENGTH ||
    /[\u0000-\u001F\u007F]/.test(trimmed)
  ) {
    return { ok: false };
  }
  return { ok: true, unit: trimmed };
}

/** Formats a numeric custom field value with locale grouping and optional unit suffix. */
export function formatCustomFieldNumber(
  value: number,
  unit?: string | null,
  locale = "en-US",
): string {
  const safeVal = Object.is(value, -0) ? 0 : value;
  const formatted = new Intl.NumberFormat(locale, {
    maximumFractionDigits: 6,
  }).format(safeVal);
  return unit ? `${formatted} ${unit}` : formatted;
}

/** Validates and trims a custom field description (defaults to `""`). */
export function validateCustomFieldDescription(value: unknown): string | null {
  if (value === undefined) {
    return "";
  }
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length > MAX_CUSTOM_FIELD_DESCRIPTION_LENGTH) {
    return null;
  }
  return trimmed;
}

export interface ValidateCustomFieldOptionsInputItem {
  id?: unknown;
  label?: unknown;
  color?: unknown;
  archived?: unknown;
}

/**
 * Validates and normalizes option definitions for `single_select` / `multi_select`.
 * Rejects duplicate labels (case-insensitive) and duplicate/invalid `cfo_*` IDs.
 */
export function validateCustomFieldOptions(
  rawOptions: unknown,
  nextOptionId: () => CustomFieldOptionId,
  existingOptions?: readonly CustomFieldOptionDefinition[],
  comparison: "default" | "legacyWorkflow" = "default",
):
  | { ok: true; options: CustomFieldOptionDefinition[] }
  | { ok: false } {
  if (!Array.isArray(rawOptions)) {
    return { ok: false };
  }
  if (
    rawOptions.length === 0 ||
    rawOptions.length > MAX_CUSTOM_FIELD_OPTIONS
  ) {
    return { ok: false };
  }

  const existingById = new Map<CustomFieldOptionId, CustomFieldOptionDefinition>(
    (existingOptions ?? []).map((opt) => [opt.id, opt]),
  );
  const seenIds = new Set<CustomFieldOptionId>();
  const seenLabels = new Set<string>();
  const normalized: CustomFieldOptionDefinition[] = [];

  for (let i = 0; i < rawOptions.length; i += 1) {
    const raw = rawOptions[i];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false };
    }
    const item = raw as ValidateCustomFieldOptionsInputItem;
    if (typeof item.label !== "string") {
      return { ok: false };
    }
    const label = item.label.trim();
    if (
      label.length === 0 ||
      label.length > MAX_CUSTOM_FIELD_OPTION_LABEL_LENGTH
    ) {
      return { ok: false };
    }
    const labelKey = comparison === "legacyWorkflow" ? label : label.toLocaleLowerCase("en-US");
    if (seenLabels.has(labelKey)) {
      return { ok: false };
    }
    seenLabels.add(labelKey);

    let id: CustomFieldOptionId;
    if (item.id !== undefined) {
      if (typeof item.id !== "string" || !isValidEntityId("cfo", item.id)) {
        return { ok: false };
      }
      id = item.id as CustomFieldOptionId;
    } else {
      id = nextOptionId();
    }
    if (seenIds.has(id)) {
      return { ok: false };
    }
    seenIds.add(id);

    const prior = existingById.get(id);
    const color: CustomFieldOptionColor =
      item.color === undefined
        ? (prior?.color ?? "slate")
        : isCustomFieldOptionColor(item.color)
          ? item.color
          : (() => {
              return "slate" as CustomFieldOptionColor;
            })();
    if (item.color !== undefined && !isCustomFieldOptionColor(item.color)) {
      return { ok: false };
    }
    if (item.archived !== undefined && typeof item.archived !== "boolean") {
      return { ok: false };
    }

    normalized.push({
      id,
      label,
      color,
      position: i,
      archived: item.archived ?? prior?.archived ?? false,
    });
  }

  return { ok: true, options: normalized };
}

export type CustomFieldValueValidationResult =
  | { ok: true; cleared: true; value: null }
  | {
      ok: true;
      cleared: false;
      value: CustomFieldValue;
      textValue: string | null;
      numberValue: number | null;
      dateValue: string | null;
      userValue: UserId | null;
      boolValue: boolean | null;
      optionId: CustomFieldOptionId | null;
      multiOptionIds: CustomFieldOptionId[] | null;
    }
  | { ok: false };

/**
 * Strictly validates one untrusted custom-field value against its definition
 * (`text`, `number`, `single_select`, `multi_select`, `date`, `user`, `boolean`).
 */
export function validateCustomFieldValue(input: {
  fieldType: CustomFieldType;
  required: boolean;
  options: readonly CustomFieldOptionDefinition[];
  rawValue: unknown;
}): CustomFieldValueValidationResult {
  const { fieldType, required, options, rawValue } = input;

  if (rawValue === null || rawValue === "") {
    if (required) {
      return { ok: false };
    }
    return { ok: true, cleared: true, value: null };
  }

  switch (fieldType) {
    case "text": {
      if (typeof rawValue !== "string") {
        return { ok: false };
      }
      if (rawValue.length > MAX_CUSTOM_FIELD_TEXT_VALUE_LENGTH) {
        return { ok: false };
      }
      if (required && rawValue.trim().length === 0) {
        return { ok: false };
      }
      return {
        ok: true,
        cleared: false,
        value: rawValue,
        textValue: rawValue,
        numberValue: null,
        dateValue: null,
        userValue: null,
        boolValue: null,
        optionId: null,
        multiOptionIds: null,
      };
    }

    case "number": {
      if (typeof rawValue !== "number" || !Number.isFinite(rawValue)) {
        return { ok: false };
      }
      const normalized = Object.is(rawValue, -0) ? 0 : rawValue;
      return {
        ok: true,
        cleared: false,
        value: normalized,
        textValue: null,
        numberValue: normalized,
        dateValue: null,
        userValue: null,
        boolValue: null,
        optionId: null,
        multiOptionIds: null,
      };
    }

    case "date": {
      if (typeof rawValue !== "string" || !isValidIsoDate(rawValue)) {
        return { ok: false };
      }
      return {
        ok: true,
        cleared: false,
        value: rawValue,
        textValue: null,
        numberValue: null,
        dateValue: rawValue,
        userValue: null,
        boolValue: null,
        optionId: null,
        multiOptionIds: null,
      };
    }

    case "user": {
      if (typeof rawValue !== "string" || !isValidEntityId("usr", rawValue)) {
        return { ok: false };
      }
      const userId = rawValue as UserId;
      return {
        ok: true,
        cleared: false,
        value: userId,
        textValue: null,
        numberValue: null,
        dateValue: null,
        userValue: userId,
        boolValue: null,
        optionId: null,
        multiOptionIds: null,
      };
    }

    case "boolean": {
      if (typeof rawValue !== "boolean") {
        return { ok: false };
      }
      return {
        ok: true,
        cleared: false,
        value: rawValue,
        textValue: null,
        numberValue: null,
        dateValue: null,
        userValue: null,
        boolValue: rawValue,
        optionId: null,
        multiOptionIds: null,
      };
    }

    case "single_select": {
      if (typeof rawValue !== "string" || !isValidEntityId("cfo", rawValue)) {
        return { ok: false };
      }
      const opt = options.find((o) => o.id === rawValue && !o.archived);
      if (!opt) {
        return { ok: false };
      }
      return {
        ok: true,
        cleared: false,
        value: opt.id,
        textValue: null,
        numberValue: null,
        dateValue: null,
        userValue: null,
        boolValue: null,
        optionId: opt.id,
        multiOptionIds: null,
      };
    }

    case "multi_select": {
      if (!Array.isArray(rawValue)) {
        return { ok: false };
      }
      if (rawValue.length === 0) {
        if (required) {
          return { ok: false };
        }
        return { ok: true, cleared: true, value: null };
      }
      if (rawValue.length > MAX_CUSTOM_FIELD_MULTI_SELECT_VALUES) {
        return { ok: false };
      }
      const allowedOptionIds = new Set(
        options.filter((o) => !o.archived).map((o) => o.id),
      );
      const unique = new Set<CustomFieldOptionId>();
      for (const entry of rawValue) {
        if (
          typeof entry !== "string" ||
          !isValidEntityId("cfo", entry) ||
          !allowedOptionIds.has(entry as CustomFieldOptionId)
        ) {
          return { ok: false };
        }
        unique.add(entry as CustomFieldOptionId);
      }
      const sorted = Array.from(unique).sort();
      return {
        ok: true,
        cleared: false,
        value: sorted,
        textValue: null,
        numberValue: null,
        dateValue: null,
        userValue: null,
        boolValue: null,
        optionId: null,
        multiOptionIds: sorted,
      };
    }
  }
}

/**
 * Parses repeatable `cf=<fieldId>:<value>` query tokens. Rejects malformed
 * tokens or requests exceeding `MAX_CUSTOM_FIELD_FILTER_CLAUSES`.
 */
export function parseCustomFieldFilterTokens(
  rawCf: string | readonly string[] | null | undefined,
):
  | { ok: true; tokens: ParsedCustomFieldFilterToken[] }
  | { ok: false } {
  if (rawCf === undefined || rawCf === null) {
    return { ok: true, tokens: [] };
  }
  const entries = Array.isArray(rawCf) ? rawCf : [rawCf];
  const tokens: ParsedCustomFieldFilterToken[] = [];

  for (const entry of entries) {
    if (typeof entry !== "string") {
      return { ok: false };
    }
    if (entry.length === 0) {
      continue;
    }
    const sepIndex = entry.indexOf(":");
    if (sepIndex === -1 && entry.trim().length === 0) {
      continue;
    }
    if (sepIndex <= 0) {
      return { ok: false };
    }
    const fieldId = entry.slice(0, sepIndex).trim();
    const rawValue = entry.slice(sepIndex + 1);
    if (!isValidEntityId("cfd", fieldId) || rawValue.length === 0) {
      return { ok: false };
    }
    tokens.push({
      fieldId: fieldId as CustomFieldId,
      rawValue,
    });
    if (tokens.length > MAX_CUSTOM_FIELD_FILTER_CLAUSES) {
      return { ok: false };
    }
  }

  return { ok: true, tokens };
}
