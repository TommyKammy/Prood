import type { ProjectVisibility, StatusCategory } from "./access.js";
import {
  isCustomFieldOptionColor,
  isCustomFieldType,
  MAX_CUSTOM_FIELDS_PER_PROJECT,
  MAX_CUSTOM_FIELD_DESCRIPTION_LENGTH,
  MAX_CUSTOM_FIELD_NAME_LENGTH,
  MAX_CUSTOM_FIELD_OPTIONS,
  MAX_CUSTOM_FIELD_OPTION_LABEL_LENGTH,
  MAX_CUSTOM_FIELD_TEXT_VALUE_LENGTH,
  validateCustomFieldUnit,
  type CustomFieldOptionColor,
  type CustomFieldType,
  type CustomFieldValue,
} from "./custom-fields.js";
import { isValidIsoDate } from "./iso-date.js";
import {
  isValidEntityId,
  type CustomFieldId,
  type CustomFieldOptionId,
  type WorkspaceCustomFieldId,
} from "./id.js";
import {
  isProjectColor,
  isProjectHealthStatus,
  isValidProjectIcon,
  MAX_PROJECT_DESCRIPTION_LENGTH,
  type ProjectColor,
  type ProjectHealthStatus,
} from "./project-lifecycle.js";
import { isTaskKind, isValidTaskProgress, type TaskKind } from "./task-kind.js";
import {
  isProjectViewKind,
  LIST_COLUMN_WIDTHS,
  MAX_PROJECT_VIEW_TABS,
  MAX_PROJECT_VIEW_TAB_NAME_LENGTH,
  normalizeProjectViewIcon,
  sanitizeProjectViewLayout,
  type CustomFieldColumn,
  type ProjectTabLayout,
  type ProjectViewKind,
  type ProjectViewLayout,
} from "./ui-preferences.js";

export const MAX_TEMPLATE_NAME_LENGTH = 120;
export const MAX_TEMPLATE_DESCRIPTION_LENGTH = 4000;
export const MAX_TASK_TEMPLATE_TITLE_LENGTH = 500;
export const MAX_TASK_TEMPLATE_SUBTASKS = 30;
export const MAX_PROJECT_TEMPLATE_SECTIONS = 50;
export const MAX_PROJECT_TEMPLATE_STATUSES = 20;
export const MAX_PROJECT_TEMPLATE_TASKS = 100;
export const MAX_PROJECT_TEMPLATE_DEPENDENCIES = 200;
export const MAX_PROJECT_TEMPLATE_AUTOMATIONS = 50;
export const MAX_TEMPLATE_CHANGE_NOTE_LENGTH = 300;
export const MAX_TASK_TEMPLATES_PER_SCOPE = 100;
export const MAX_PROJECT_TEMPLATES_PER_WORKSPACE = 100;
export const MAX_TEMPLATE_OFFSET_DAYS = 3650;

export const PROJECT_TEMPLATE_VISIBILITIES = ["workspace", "private"] as const;
export type ProjectTemplateVisibility =
  (typeof PROJECT_TEMPLATE_VISIBILITIES)[number];

export function isProjectTemplateVisibility(
  value: unknown,
): value is ProjectTemplateVisibility {
  return value === "workspace" || value === "private";
}

const VALID_STATUS_CATEGORIES = new Set<StatusCategory>([
  "todo",
  "in_progress",
  "done",
]);

const TASK_TEMPLATE_PAYLOAD_KEYS = new Set([
  "title",
  "description",
  "taskKind",
  "progress",
  "statusCategory",
  "startOffsetDays",
  "dueOffsetDays",
  "subtasks",
]);

const TASK_TEMPLATE_SUBTASK_KEYS = new Set([
  "templateTaskKey",
  "title",
  "description",
  "taskKind",
  "startOffsetDays",
  "dueOffsetDays",
]);

const PROJECT_TEMPLATE_SUBTASK_KEYS = new Set([
  ...TASK_TEMPLATE_SUBTASK_KEYS,
  "customFields",
]);

const PROJECT_TEMPLATE_STATUS_KEYS = new Set(["name", "category"]);
const PROJECT_TEMPLATE_SECTION_KEYS = new Set(["name"]);
const PROJECT_TEMPLATE_TASK_KEYS = new Set([
  "templateTaskKey",
  "parentTaskKey",
  "title",
  "description",
  "sectionName",
  "statusName",
  "statusCategory",
  "taskKind",
  "progress",
  "estimateHours",
  "startOffsetDays",
  "dueOffsetDays",
  "customFields",
  "subtasks",
]);

const PROJECT_TEMPLATE_DEP_KEYS = new Set(["blockerKey", "blockedKey"]);
const PROJECT_TEMPLATE_CF_OPTION_KEYS = new Set([
  "key",
  "label",
  "color",
  "archived",
  "position",
  "libraryOptionId",
]);
const PROJECT_TEMPLATE_CF_KEYS = new Set([
  "key",
  "name",
  "description",
  "fieldType",
  "unit",
  "required",
  "libraryFieldId",
  "options",
]);
const PROJECT_TEMPLATE_VIEW_TAB_KEYS = new Set([
  "key",
  "name",
  "viewKind",
  "icon",
  "position",
  "isDefault",
  "filters",
  "layout",
]);
const PROJECT_TEMPLATE_SHARED_TAB_LAYOUT_KEYS = new Set([
  "order",
  "hidden",
  "defaultKey",
]);
const PROJECT_TEMPLATE_AUTOMATION_KEYS = new Set([
  "ruleKey",
  "definition",
  "requiresReapproval",
  "strippedSensitiveRefs",
]);

const PROJECT_TEMPLATE_PAYLOAD_KEYS = new Set([
  "kind",
  "visibility",
  "description",
  "color",
  "icon",
  "projectStatus",
  "statuses",
  "sections",
  "tasks",
  "dependencies",
  "customFields",
  "viewTabs",
  "sharedTabLayout",
  "automations",
]);

export interface TaskTemplateSubtaskSpec {
  templateTaskKey?: string;
  title: string;
  description: string;
  taskKind: TaskKind;
  startOffsetDays?: number | null;
  dueOffsetDays: number | null;
  customFields?: Record<string, CustomFieldValue>;
}

export interface TaskTemplatePayload {
  title: string;
  description: string;
  taskKind: TaskKind;
  progress: number;
  statusCategory: StatusCategory | null;
  startOffsetDays: number | null;
  dueOffsetDays: number | null;
  subtasks: TaskTemplateSubtaskSpec[];
}

export interface ProjectTemplateStatusSpec {
  name: string;
  category: StatusCategory;
}

export interface ProjectTemplateSectionSpec {
  name: string;
}

export interface ProjectTemplateDependencySpec {
  blockerKey: string;
  blockedKey: string;
}

export interface ProjectTemplateCustomFieldOptionSpec {
  key: string;
  label: string;
  color: CustomFieldOptionColor;
  archived: boolean;
  position: number;
  libraryOptionId?: CustomFieldOptionId | null;
}

export interface ProjectTemplateCustomFieldSpec {
  key: string;
  name: string;
  description: string;
  fieldType: CustomFieldType;
  unit: string | null;
  required: boolean;
  libraryFieldId: WorkspaceCustomFieldId | null;
  options: ProjectTemplateCustomFieldOptionSpec[];
}

export interface ProjectTemplateViewTabSpec {
  key: string;
  name: string;
  viewKind: ProjectViewKind;
  icon: string | null;
  position: number;
  isDefault: boolean;
  filters: Record<string, unknown>;
  layout: ProjectViewLayout;
}

export interface ProjectTemplateAutomationSpec {
  ruleKey: string;
  definition: Record<string, unknown>;
  requiresReapproval: true;
  strippedSensitiveRefs: string[];
}

export interface ProjectTemplateTaskSpec {
  templateTaskKey?: string;
  parentTaskKey?: string | null;
  title: string;
  description: string;
  sectionName: string | null;
  statusName: string | null;
  statusCategory: StatusCategory | null;
  taskKind: TaskKind;
  progress: number;
  estimateHours?: number | null;
  startOffsetDays: number | null;
  dueOffsetDays: number | null;
  customFields?: Record<string, CustomFieldValue>;
  subtasks: TaskTemplateSubtaskSpec[];
}

export interface ProjectTemplatePayload {
  kind: "general" | "development";
  visibility: ProjectVisibility;
  description: string;
  color: ProjectColor | null;
  icon: string | null;
  projectStatus: ProjectHealthStatus | null;
  statuses: ProjectTemplateStatusSpec[];
  sections: ProjectTemplateSectionSpec[];
  tasks: ProjectTemplateTaskSpec[];
  dependencies?: ProjectTemplateDependencySpec[];
  customFields?: ProjectTemplateCustomFieldSpec[];
  viewTabs?: ProjectTemplateViewTabSpec[];
  sharedTabLayout?: ProjectTabLayout | null;
  automations?: ProjectTemplateAutomationSpec[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function hasExtraKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return true;
  }
  return false;
}

function parseOptionalOffsetDays(
  value: unknown,
): { ok: true; value: number | null } | { ok: false } {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < -MAX_TEMPLATE_OFFSET_DAYS ||
    value > MAX_TEMPLATE_OFFSET_DAYS
  ) {
    return { ok: false };
  }
  return { ok: true, value };
}

function parseOptionalStatusCategory(
  value: unknown,
): { ok: true; value: StatusCategory | null } | { ok: false } {
  if (value === undefined || value === null) {
    return { ok: true, value: null };
  }
  if (
    typeof value !== "string" ||
    !VALID_STATUS_CATEGORIES.has(value as StatusCategory)
  ) {
    return { ok: false };
  }
  return { ok: true, value: value as StatusCategory };
}

function parseTemplateCustomFieldValues(
  raw: unknown,
): { ok: true; value: Record<string, CustomFieldValue> | undefined } | { ok: false } {
  if (raw === undefined) {
    return { ok: true, value: undefined };
  }
  if (!isPlainRecord(raw)) {
    return { ok: false };
  }
  const cleanCf: Record<string, CustomFieldValue> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!k || k.length > 80) return { ok: false };
    if (
      typeof v === "string" ||
      (typeof v === "number" && Number.isFinite(v)) ||
      typeof v === "boolean" ||
      (Array.isArray(v) && v.every((entry) => typeof entry === "string"))
    ) {
      cleanCf[k] = v as CustomFieldValue;
    } else {
      return { ok: false };
    }
  }
  return { ok: true, value: cleanCf };
}

function parseSubtaskSpecList(
  raw: unknown,
  allowCustomFields = false,
): { ok: true; value: TaskTemplateSubtaskSpec[] } | { ok: false } {
  if (raw === undefined) {
    return { ok: true, value: [] };
  }
  if (!Array.isArray(raw) || raw.length > MAX_TASK_TEMPLATE_SUBTASKS) {
    return { ok: false };
  }
  const allowedKeys = allowCustomFields
    ? PROJECT_TEMPLATE_SUBTASK_KEYS
    : TASK_TEMPLATE_SUBTASK_KEYS;
  const out: TaskTemplateSubtaskSpec[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item) || hasExtraKeys(item, allowedKeys)) {
      return { ok: false };
    }
    const title = typeof item.title === "string" ? item.title.trim() : "";
    if (!title || title.length > MAX_TASK_TEMPLATE_TITLE_LENGTH) {
      return { ok: false };
    }
    if (item.description !== undefined && typeof item.description !== "string") {
      return { ok: false };
    }
    const description =
      typeof item.description === "string" ? item.description.trim() : "";
    if (description.length > MAX_TEMPLATE_DESCRIPTION_LENGTH) {
      return { ok: false };
    }
    const taskKind: TaskKind =
      item.taskKind === undefined ? "task" : (item.taskKind as TaskKind);
    if (!isTaskKind(taskKind)) {
      return { ok: false };
    }
    const startOffset = parseOptionalOffsetDays(item.startOffsetDays);
    const dueOffset = parseOptionalOffsetDays(item.dueOffsetDays);
    if (!startOffset.ok || !dueOffset.ok) {
      return { ok: false };
    }
    if (
      startOffset.value !== null &&
      dueOffset.value !== null &&
      startOffset.value > dueOffset.value
    ) {
      return { ok: false };
    }
    let templateTaskKey: string | undefined;
    if (item.templateTaskKey !== undefined) {
      if (typeof item.templateTaskKey !== "string" || !item.templateTaskKey.trim() || item.templateTaskKey.length > 80) {
        return { ok: false };
      }
      templateTaskKey = item.templateTaskKey.trim();
    }
    const cfRes = allowCustomFields
      ? parseTemplateCustomFieldValues(item.customFields)
      : ({ ok: true, value: undefined } as const);
    if (!cfRes.ok) {
      return { ok: false };
    }
    out.push({
      ...(templateTaskKey ? { templateTaskKey } : {}),
      title,
      description,
      taskKind,
      ...(item.startOffsetDays !== undefined ? { startOffsetDays: startOffset.value } : {}),
      dueOffsetDays: dueOffset.value,
      ...(cfRes.value !== undefined ? { customFields: cfRes.value } : {}),
    });
  }
  return { ok: true, value: out };
}

/**
 * Validates and normalizes a TaskTemplate payload stored as JSON.
 */
export function validateTaskTemplatePayload(
  raw: unknown,
): { ok: true; value: TaskTemplatePayload } | { ok: false } {
  if (!isPlainRecord(raw) || hasExtraKeys(raw, TASK_TEMPLATE_PAYLOAD_KEYS)) {
    return { ok: false };
  }
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!title || title.length > MAX_TASK_TEMPLATE_TITLE_LENGTH) {
    return { ok: false };
  }
  if (raw.description !== undefined && typeof raw.description !== "string") {
    return { ok: false };
  }
  const description =
    typeof raw.description === "string" ? raw.description.trim() : "";
  if (description.length > MAX_TEMPLATE_DESCRIPTION_LENGTH) {
    return { ok: false };
  }
  const taskKind: TaskKind =
    raw.taskKind === undefined ? "task" : (raw.taskKind as TaskKind);
  if (!isTaskKind(taskKind)) {
    return { ok: false };
  }
  const progress = raw.progress === undefined ? 0 : raw.progress;
  if (!isValidTaskProgress(progress)) {
    return { ok: false };
  }
  const statusCategory = parseOptionalStatusCategory(raw.statusCategory);
  const startOffset = parseOptionalOffsetDays(raw.startOffsetDays);
  const dueOffset = parseOptionalOffsetDays(raw.dueOffsetDays);
  if (!statusCategory.ok || !startOffset.ok || !dueOffset.ok) {
    return { ok: false };
  }
  if (
    startOffset.value !== null &&
    dueOffset.value !== null &&
    startOffset.value > dueOffset.value
  ) {
    return { ok: false };
  }
  const subtasks = parseSubtaskSpecList(raw.subtasks);
  if (!subtasks.ok) {
    return { ok: false };
  }
  return {
    ok: true,
    value: {
      title,
      description,
      taskKind,
      progress,
      statusCategory: statusCategory.value,
      startOffsetDays: startOffset.value,
      dueOffsetDays: dueOffset.value,
      subtasks: subtasks.value,
    },
  };
}

/**
 * Validates and normalizes a ProjectTemplate payload stored as JSON.
 */
function sanitizeTemplateViewLayout(raw: unknown): ProjectViewLayout | null {
  if (raw === undefined) {
    return {};
  }
  if (!isPlainRecord(raw)) {
    return null;
  }
  const baseSource: Record<string, unknown> = { ...raw };
  const rawCustomColumns = baseSource.customColumns;
  const rawBoardCardFields = baseSource.boardCardFields;
  const rawSubFieldId = baseSource.subGroupByFieldId;
  const rawGroupByFieldId = baseSource.groupByFieldId;
  const wasCustomFieldGroupBy = baseSource.groupBy === "custom_field";
  delete baseSource.customColumns;
  delete baseSource.boardCardFields;
  delete baseSource.groupByFieldId;
  delete baseSource.subGroupByFieldId;
  if (wasCustomFieldGroupBy) {
    baseSource.groupBy = "section";
  }

  const base = sanitizeProjectViewLayout(baseSource);
  if (!base) {
    return null;
  }

  if (rawCustomColumns !== undefined) {
    if (
      !Array.isArray(rawCustomColumns) ||
      rawCustomColumns.length > MAX_CUSTOM_FIELDS_PER_PROJECT
    ) {
      return null;
    }
    const seen = new Set<string>();
    const columns: CustomFieldColumn[] = [];
    for (const col of rawCustomColumns) {
      if (
        !isPlainRecord(col) ||
        Object.keys(col).some((k) => k !== "id" && k !== "width" && k !== "slot") ||
        typeof col.id !== "string"
      ) {
        return null;
      }
      const key = col.id.trim();
      if (
        !key ||
        key.length > 80 ||
        seen.has(key) ||
        typeof col.width !== "number" ||
        !Number.isInteger(col.width) ||
        col.width < 96 ||
        col.width > 480
      ) {
        return null;
      }
      if (
        col.slot !== undefined &&
        (typeof col.slot !== "number" ||
          !Number.isInteger(col.slot) ||
          col.slot < 0 ||
          col.slot >= Object.keys(LIST_COLUMN_WIDTHS).length)
      ) {
        return null;
      }
      seen.add(key);
      columns.push({
        id: key as CustomFieldId,
        width: col.width,
        ...(col.slot !== undefined ? { slot: col.slot } : {}),
      });
    }
    base.customColumns = columns;
  }

  if (rawBoardCardFields !== undefined) {
    if (!Array.isArray(rawBoardCardFields) || rawBoardCardFields.length > 10) {
      return null;
    }
    const seen = new Set<string>();
    const fields: CustomFieldId[] = [];
    for (const entry of rawBoardCardFields) {
      if (typeof entry !== "string") {
        return null;
      }
      const key = entry.trim();
      if (!key || key.length > 80) {
        return null;
      }
      if (!seen.has(key)) {
        seen.add(key);
        fields.push(key as CustomFieldId);
      }
    }
    base.boardCardFields = fields;
  }

  for (const [key, value] of [["groupByFieldId", rawGroupByFieldId], ["subGroupByFieldId", rawSubFieldId]] as const) {
    if (value === undefined) continue;
    if (value === null) base[key] = null;
    else if (typeof value === "string" && value.trim() && value.trim().length <= 80) {
      base[key] = value.trim() as CustomFieldId;
    } else return null;
  }

  if (wasCustomFieldGroupBy) {
    base.groupBy = "custom_field";
  }

  return base;
}

export function validateProjectTemplatePayload(
  raw: unknown,
): { ok: true; value: ProjectTemplatePayload } | { ok: false } {
  if (!isPlainRecord(raw) || hasExtraKeys(raw, PROJECT_TEMPLATE_PAYLOAD_KEYS)) {
    return { ok: false };
  }
  const kind = raw.kind === undefined ? "general" : raw.kind;
  if (kind !== "general") {
    return { ok: false };
  }
  const visibility = raw.visibility === undefined ? "workspace" : raw.visibility;
  if (visibility !== "workspace" && visibility !== "private") {
    return { ok: false };
  }
  if (raw.description !== undefined && typeof raw.description !== "string") {
    return { ok: false };
  }
  const description =
    typeof raw.description === "string" ? raw.description.trim() : "";
  if (description.length > MAX_PROJECT_DESCRIPTION_LENGTH) {
    return { ok: false };
  }
  let color: ProjectColor | null = null;
  if (raw.color !== undefined && raw.color !== null) {
    if (!isProjectColor(raw.color)) return { ok: false };
    color = raw.color;
  }
  let icon: string | null = null;
  if (raw.icon !== undefined && raw.icon !== null) {
    if (typeof raw.icon !== "string") return { ok: false };
    const trimmedIcon = raw.icon.trim();
    if (trimmedIcon !== "" && !isValidProjectIcon(trimmedIcon)) {
      return { ok: false };
    }
    icon = trimmedIcon === "" ? null : trimmedIcon;
  }
  let projectStatus: ProjectHealthStatus | null = null;
  if (raw.projectStatus !== undefined && raw.projectStatus !== null) {
    if (!isProjectHealthStatus(raw.projectStatus)) return { ok: false };
    projectStatus = raw.projectStatus;
  }

  const statuses: ProjectTemplateStatusSpec[] = [];
  const statusNames = new Set<string>();
  if (raw.statuses !== undefined) {
    if (
      !Array.isArray(raw.statuses) ||
      raw.statuses.length > MAX_PROJECT_TEMPLATE_STATUSES
    ) {
      return { ok: false };
    }
    for (const st of raw.statuses) {
      if (!isPlainRecord(st) || hasExtraKeys(st, PROJECT_TEMPLATE_STATUS_KEYS)) {
        return { ok: false };
      }
      const name = typeof st.name === "string" ? st.name.trim() : "";
      if (!name || name.length > MAX_CUSTOM_FIELD_OPTION_LABEL_LENGTH) return { ok: false };
      const normalized = name.toLowerCase();
      if (statusNames.has(normalized)) return { ok: false };
      if (
        typeof st.category !== "string" ||
        !VALID_STATUS_CATEGORIES.has(st.category as StatusCategory)
      ) {
        return { ok: false };
      }
      statusNames.add(normalized);
      statuses.push({ name, category: st.category as StatusCategory });
    }
  }

  const sections: ProjectTemplateSectionSpec[] = [];
  const sectionNames = new Set<string>();
  if (raw.sections !== undefined) {
    if (
      !Array.isArray(raw.sections) ||
      raw.sections.length > MAX_PROJECT_TEMPLATE_SECTIONS
    ) {
      return { ok: false };
    }
    for (const sec of raw.sections) {
      if (!isPlainRecord(sec) || hasExtraKeys(sec, PROJECT_TEMPLATE_SECTION_KEYS)) {
        return { ok: false };
      }
      const name = typeof sec.name === "string" ? sec.name.trim() : "";
      if (!name || name.length > 120) return { ok: false };
      const normalized = name.toLowerCase();
      if (sectionNames.has(normalized)) return { ok: false };
      sectionNames.add(normalized);
      sections.push({ name });
    }
  }

  const tasks: ProjectTemplateTaskSpec[] = [];
  let totalTaskRows = 0;
  if (raw.tasks !== undefined) {
    if (!Array.isArray(raw.tasks)) {
      return { ok: false };
    }
    const seenTemplateTaskKeys = new Set<string>();
    for (const taskRaw of raw.tasks) {
      if (
        !isPlainRecord(taskRaw) ||
        hasExtraKeys(taskRaw, PROJECT_TEMPLATE_TASK_KEYS)
      ) {
        return { ok: false };
      }
      const title = typeof taskRaw.title === "string" ? taskRaw.title.trim() : "";
      if (!title || title.length > MAX_TASK_TEMPLATE_TITLE_LENGTH) {
        return { ok: false };
      }
      if (
        taskRaw.description !== undefined &&
        typeof taskRaw.description !== "string"
      ) {
        return { ok: false };
      }
      const taskDesc =
        typeof taskRaw.description === "string" ? taskRaw.description.trim() : "";
      if (taskDesc.length > MAX_TEMPLATE_DESCRIPTION_LENGTH) {
        return { ok: false };
      }
      let sectionName: string | null = null;
      if (taskRaw.sectionName !== undefined && taskRaw.sectionName !== null) {
        if (typeof taskRaw.sectionName !== "string") return { ok: false };
        const trimmedSec = taskRaw.sectionName.trim();
        if (trimmedSec !== "") {
          if (!sectionNames.has(trimmedSec.toLowerCase())) {
            return { ok: false };
          }
          sectionName = trimmedSec;
        }
      }
      let statusName: string | null = null;
      if (taskRaw.statusName !== undefined && taskRaw.statusName !== null) {
        if (typeof taskRaw.statusName !== "string") return { ok: false };
        const trimmedSt = taskRaw.statusName.trim();
        if (trimmedSt !== "") {
          if (statuses.length > 0 && !statusNames.has(trimmedSt.toLowerCase())) {
            return { ok: false };
          }
          statusName = trimmedSt;
        }
      }
      const statusCategory = parseOptionalStatusCategory(taskRaw.statusCategory);
      const taskKind: TaskKind =
        taskRaw.taskKind === undefined
          ? "task"
          : (taskRaw.taskKind as TaskKind);
      const progress = taskRaw.progress === undefined ? 0 : taskRaw.progress;
      const startOffset = parseOptionalOffsetDays(taskRaw.startOffsetDays);
      const dueOffset = parseOptionalOffsetDays(taskRaw.dueOffsetDays);
      const subtasks = parseSubtaskSpecList(taskRaw.subtasks, true);
      if (
        !statusCategory.ok ||
        !isTaskKind(taskKind) ||
        !isValidTaskProgress(progress) ||
        !startOffset.ok ||
        !dueOffset.ok ||
        !subtasks.ok
      ) {
        return { ok: false };
      }
      if (
        startOffset.value !== null &&
        dueOffset.value !== null &&
        startOffset.value > dueOffset.value
      ) {
        return { ok: false };
      }
      totalTaskRows += 1 + subtasks.value.length;
      if (totalTaskRows > MAX_PROJECT_TEMPLATE_TASKS) {
        return { ok: false };
      }
      let templateTaskKey: string | undefined;
      if (taskRaw.templateTaskKey !== undefined) {
        if (typeof taskRaw.templateTaskKey !== "string" || !taskRaw.templateTaskKey.trim() || taskRaw.templateTaskKey.length > 80) {
          return { ok: false };
        }
        templateTaskKey = taskRaw.templateTaskKey.trim();
        if (seenTemplateTaskKeys.has(templateTaskKey)) {
          return { ok: false };
        }
        seenTemplateTaskKeys.add(templateTaskKey);
      }
      for (const sub of subtasks.value) {
        if (sub.templateTaskKey) {
          if (seenTemplateTaskKeys.has(sub.templateTaskKey)) {
            return { ok: false };
          }
          seenTemplateTaskKeys.add(sub.templateTaskKey);
        }
      }
      let parentTaskKey: string | null | undefined;
      if (taskRaw.parentTaskKey !== undefined) {
        if (taskRaw.parentTaskKey === null) {
          parentTaskKey = null;
        } else if (typeof taskRaw.parentTaskKey === "string" && taskRaw.parentTaskKey.trim() && taskRaw.parentTaskKey.length <= 80) {
          parentTaskKey = taskRaw.parentTaskKey.trim();
        } else {
          return { ok: false };
        }
      }
      let estimateHours: number | null | undefined;
      if (taskRaw.estimateHours !== undefined) {
        if (taskRaw.estimateHours === null) {
          estimateHours = null;
        } else if (
          typeof taskRaw.estimateHours === "number" &&
          Number.isFinite(taskRaw.estimateHours) &&
          taskRaw.estimateHours >= 0 &&
          taskRaw.estimateHours <= 100000 &&
          Number(taskRaw.estimateHours.toFixed(2)) === taskRaw.estimateHours
        ) {
          estimateHours = taskRaw.estimateHours;
        } else {
          return { ok: false };
        }
      }
      const cfRes = parseTemplateCustomFieldValues(taskRaw.customFields);
      if (!cfRes.ok) return { ok: false };
      const taskCustomFields = cfRes.value;
      tasks.push({
        ...(templateTaskKey ? { templateTaskKey } : {}),
        ...(parentTaskKey !== undefined ? { parentTaskKey } : {}),
        title,
        description: taskDesc,
        sectionName,
        statusName,
        statusCategory: statusCategory.value,
        taskKind,
        progress,
        ...(estimateHours !== undefined ? { estimateHours } : {}),
        startOffsetDays: startOffset.value,
        dueOffsetDays: dueOffset.value,
        ...(taskCustomFields ? { customFields: taskCustomFields } : {}),
        subtasks: subtasks.value,
      });
    }
  }

  let dependencies: ProjectTemplateDependencySpec[] | undefined;
  if (raw.dependencies !== undefined) {
    if (!Array.isArray(raw.dependencies) || raw.dependencies.length > MAX_PROJECT_TEMPLATE_DEPENDENCIES) {
      return { ok: false };
    }
    dependencies = [];
    for (const dep of raw.dependencies) {
      if (!isPlainRecord(dep) || hasExtraKeys(dep, PROJECT_TEMPLATE_DEP_KEYS)) {
        return { ok: false };
      }
      if (
        typeof dep.blockerKey !== "string" || !dep.blockerKey.trim() || dep.blockerKey.length > 80 ||
        typeof dep.blockedKey !== "string" || !dep.blockedKey.trim() || dep.blockedKey.length > 80
      ) {
        return { ok: false };
      }
      dependencies.push({
        blockerKey: dep.blockerKey.trim(),
        blockedKey: dep.blockedKey.trim(),
      });
    }
  }

  let customFields: ProjectTemplateCustomFieldSpec[] | undefined;
  if (raw.customFields !== undefined) {
    if (!Array.isArray(raw.customFields) || raw.customFields.length + 1 > MAX_CUSTOM_FIELDS_PER_PROJECT) {
      return { ok: false };
    }
    customFields = [];
    const seenCfKeys = new Set<string>();
    const seenOptKeys = new Set<string>();
    for (const cf of raw.customFields) {
      if (!isPlainRecord(cf) || hasExtraKeys(cf, PROJECT_TEMPLATE_CF_KEYS)) {
        return { ok: false };
      }
      const key = typeof cf.key === "string" ? cf.key.trim() : "";
      const name = typeof cf.name === "string" ? cf.name.trim() : "";
      const desc = cf.description === undefined ? "" : typeof cf.description === "string" ? cf.description.trim() : null;
      if (
        !key || key.length > 80 || seenCfKeys.has(key) ||
        !name || name.length > MAX_CUSTOM_FIELD_NAME_LENGTH ||
        desc === null || desc.length > MAX_CUSTOM_FIELD_DESCRIPTION_LENGTH ||
        !isCustomFieldType(cf.fieldType) ||
        typeof cf.required !== "boolean"
      ) {
        return { ok: false };
      }
      const unitCheck = validateCustomFieldUnit(cf.fieldType, cf.unit);
      if (!unitCheck.ok) return { ok: false };
      let libraryFieldId: WorkspaceCustomFieldId | null = null;
      if (cf.libraryFieldId !== undefined && cf.libraryFieldId !== null) {
        if (typeof cf.libraryFieldId !== "string" || !isValidEntityId("wcf", cf.libraryFieldId)) {
          return { ok: false };
        }
        libraryFieldId = cf.libraryFieldId as WorkspaceCustomFieldId;
      }
      if (!Array.isArray(cf.options) || cf.options.length > MAX_CUSTOM_FIELD_OPTIONS) {
        return { ok: false };
      }
      const options: ProjectTemplateCustomFieldOptionSpec[] = [];
      for (const opt of cf.options) {
        if (!isPlainRecord(opt) || hasExtraKeys(opt, PROJECT_TEMPLATE_CF_OPTION_KEYS)) {
          return { ok: false };
        }
        const optKey = typeof opt.key === "string" ? opt.key.trim() : "";
        const optLabel = typeof opt.label === "string" ? opt.label.trim() : "";
        if (
          !optKey || optKey.length > 80 || seenOptKeys.has(optKey) ||
          !optLabel || optLabel.length > MAX_CUSTOM_FIELD_OPTION_LABEL_LENGTH ||
          !isCustomFieldOptionColor(opt.color) ||
          typeof opt.archived !== "boolean" ||
          typeof opt.position !== "number" || !Number.isInteger(opt.position) || opt.position < 0
        ) {
          return { ok: false };
        }
        let libraryOptionId: CustomFieldOptionId | null | undefined;
        if (opt.libraryOptionId !== undefined) {
          if (opt.libraryOptionId === null) {
            libraryOptionId = null;
          } else if (
            typeof opt.libraryOptionId === "string" &&
            isValidEntityId("cfo", opt.libraryOptionId)
          ) {
            libraryOptionId = opt.libraryOptionId as CustomFieldOptionId;
          } else {
            return { ok: false };
          }
        }
        seenOptKeys.add(optKey);
        options.push({
          key: optKey,
          label: optLabel,
          color: opt.color,
          archived: opt.archived,
          position: opt.position,
          ...(libraryOptionId !== undefined ? { libraryOptionId } : {}),
        });
      }
      if (
        cf.required &&
        (cf.fieldType === "single_select" || cf.fieldType === "multi_select") &&
        !options.some((o) => !o.archived)
      ) {
        return { ok: false };
      }
      seenCfKeys.add(key);
      customFields.push({
        key,
        name,
        description: desc,
        fieldType: cf.fieldType,
        unit: unitCheck.unit,
        required: cf.required,
        libraryFieldId,
        options,
      });
    }
  }

  let viewTabs: ProjectTemplateViewTabSpec[] | undefined;
  if (raw.viewTabs !== undefined) {
    if (!Array.isArray(raw.viewTabs) || raw.viewTabs.length > MAX_PROJECT_VIEW_TABS) {
      return { ok: false };
    }
    viewTabs = [];
    const seenTabKeys = new Set<string>();
    let hasDefaultTab = false;
    for (const tab of raw.viewTabs) {
      if (!isPlainRecord(tab) || hasExtraKeys(tab, PROJECT_TEMPLATE_VIEW_TAB_KEYS)) {
        return { ok: false };
      }
      const key = typeof tab.key === "string" ? tab.key.trim() : "";
      const name = typeof tab.name === "string" ? tab.name.trim() : "";
      const iconRes = normalizeProjectViewIcon(tab.icon ?? null);
      const layout = sanitizeTemplateViewLayout(tab.layout ?? {});
      if (
        !key || key.length > 80 || seenTabKeys.has(key) ||
        !name || name.length > MAX_PROJECT_VIEW_TAB_NAME_LENGTH ||
        !isProjectViewKind(tab.viewKind) ||
        !iconRes.ok ||
        typeof tab.position !== "number" || !Number.isInteger(tab.position) || tab.position < 0 ||
        typeof tab.isDefault !== "boolean" ||
        (tab.isDefault && hasDefaultTab) ||
        !isPlainRecord(tab.filters ?? {}) ||
        !layout
      ) {
        return { ok: false };
      }
      if (tab.isDefault) {
        hasDefaultTab = true;
      }
      seenTabKeys.add(key);
      viewTabs.push({
        key,
        name,
        viewKind: tab.viewKind,
        icon: iconRes.icon,
        position: tab.position,
        isDefault: tab.isDefault,
        filters: isPlainRecord(tab.filters) ? tab.filters : {},
        layout,
      });
    }
  }

  let sharedTabLayout: ProjectTabLayout | null | undefined;
  if (raw.sharedTabLayout !== undefined) {
    if (raw.sharedTabLayout === null) {
      sharedTabLayout = null;
    } else {
      if (!isPlainRecord(raw.sharedTabLayout) || hasExtraKeys(raw.sharedTabLayout, PROJECT_TEMPLATE_SHARED_TAB_LAYOUT_KEYS)) {
        return { ok: false };
      }
      const order = raw.sharedTabLayout.order;
      const hidden = raw.sharedTabLayout.hidden;
      const defaultKey = raw.sharedTabLayout.defaultKey;
      if (
        !Array.isArray(order) || !order.every((k) => typeof k === "string" && k.length <= 80) ||
        !Array.isArray(hidden) || !hidden.every((k) => typeof k === "string" && k.length <= 80) ||
        (defaultKey !== null && (typeof defaultKey !== "string" || defaultKey.length > 80))
      ) {
        return { ok: false };
      }
      sharedTabLayout = {
        order: [...order],
        hidden: [...hidden],
        defaultKey: defaultKey ?? null,
      };
    }
  }

  let automations: ProjectTemplateAutomationSpec[] | undefined;
  if (raw.automations !== undefined) {
    if (!Array.isArray(raw.automations) || raw.automations.length > MAX_PROJECT_TEMPLATE_AUTOMATIONS) {
      return { ok: false };
    }
    automations = [];
    const seenRuleKeys = new Set<string>();
    for (const auto of raw.automations) {
      if (!isPlainRecord(auto) || hasExtraKeys(auto, PROJECT_TEMPLATE_AUTOMATION_KEYS)) {
        return { ok: false };
      }
      const ruleKey = typeof auto.ruleKey === "string" ? auto.ruleKey.trim() : "";
      if (
        !ruleKey || ruleKey.length > 100 || seenRuleKeys.has(ruleKey) ||
        !isPlainRecord(auto.definition) ||
        auto.requiresReapproval !== true ||
        !Array.isArray(auto.strippedSensitiveRefs) ||
        !auto.strippedSensitiveRefs.every((s) => typeof s === "string")
      ) {
        return { ok: false };
      }
      seenRuleKeys.add(ruleKey);
      automations.push({
        ruleKey,
        definition: auto.definition,
        requiresReapproval: true,
        strippedSensitiveRefs: [...auto.strippedSensitiveRefs],
      });
    }
  }

  // Reject unresolved parentTaskKey references, self-parenting, and cyclic chains across outer tasks and nested subtasks.
  const allTemplateTaskKeys = new Set<string>();
  for (const t of tasks) {
    if (t.templateTaskKey) allTemplateTaskKeys.add(t.templateTaskKey);
    for (const s of t.subtasks) {
      if (s.templateTaskKey) allTemplateTaskKeys.add(s.templateTaskKey);
    }
  }
  const parentKeyByTaskKey = new Map<string, string>();
  for (const t of tasks) {
    if (t.parentTaskKey && !allTemplateTaskKeys.has(t.parentTaskKey)) {
      return { ok: false };
    }
    if (t.templateTaskKey && t.parentTaskKey) {
      if (t.templateTaskKey === t.parentTaskKey) {
        return { ok: false };
      }
      parentKeyByTaskKey.set(t.templateTaskKey, t.parentTaskKey);
    }
    for (const s of t.subtasks) {
      if (s.templateTaskKey && t.templateTaskKey) {
        parentKeyByTaskKey.set(s.templateTaskKey, t.templateTaskKey);
      }
    }
  }
  for (const startKey of parentKeyByTaskKey.keys()) {
    const visited = new Set<string>([startKey]);
    let cur = parentKeyByTaskKey.get(startKey);
    while (cur !== undefined) {
      if (visited.has(cur)) {
        return { ok: false };
      }
      visited.add(cur);
      cur = parentKeyByTaskKey.get(cur);
    }
  }

  // Validate task/subtask custom field values against declared field definitions.
  if (customFields !== undefined && customFields.length > 0) {
    const cfByKey = new Map(customFields.map((f) => [f.key, f]));
    const isValidEncodedValue = (
      cf: ProjectTemplateCustomFieldSpec,
      val: CustomFieldValue,
    ): boolean => {
      switch (cf.fieldType) {
        case "text":
          return typeof val === "string" && val.length <= MAX_CUSTOM_FIELD_TEXT_VALUE_LENGTH;
        case "number":
          return typeof val === "number" && Number.isFinite(val);
        case "date":
          return typeof val === "string" && isValidIsoDate(val);
        case "boolean":
          return typeof val === "boolean";
        case "user":
          return true; // stripped on instantiation
        case "single_select":
          return typeof val === "string" && cf.options.some((o) => o.key === val);
        case "multi_select": {
          if (!Array.isArray(val)) return false;
          const validKeys = new Set(cf.options.map((o) => o.key));
          return val.every((entry) => typeof entry === "string" && validKeys.has(entry));
        }
      }
    };
    const validateTaskCfMap = (cfMap: Record<string, CustomFieldValue> | undefined): boolean => {
      if (!cfMap) return true;
      for (const [fKey, val] of Object.entries(cfMap)) {
        const cf = cfByKey.get(fKey);
        if (cf && !isValidEncodedValue(cf, val)) {
          return false;
        }
      }
      return true;
    };
    for (const t of tasks) {
      if (!validateTaskCfMap(t.customFields)) return { ok: false };
      for (const s of t.subtasks) {
        if (!validateTaskCfMap(s.customFields)) return { ok: false };
      }
    }
  }

  return {
    ok: true,
    value: {
      kind,
      visibility,
      description,
      color,
      icon,
      projectStatus,
      statuses,
      sections,
      tasks,
      ...(dependencies !== undefined ? { dependencies } : {}),
      ...(customFields !== undefined ? { customFields } : {}),
      ...(viewTabs !== undefined ? { viewTabs } : {}),
      ...(sharedTabLayout !== undefined ? { sharedTabLayout } : {}),
      ...(automations !== undefined ? { automations } : {}),
    },
  };
}
