import type { ProjectVisibility, StatusCategory } from "./access.js";
import {
  isProjectColor,
  isProjectHealthStatus,
  isValidProjectIcon,
  MAX_PROJECT_DESCRIPTION_LENGTH,
  type ProjectColor,
  type ProjectHealthStatus,
} from "./project-lifecycle.js";
import { isTaskKind, isValidTaskProgress, type TaskKind } from "./task-kind.js";

export const MAX_TEMPLATE_NAME_LENGTH = 120;
export const MAX_TEMPLATE_DESCRIPTION_LENGTH = 4000;
export const MAX_TASK_TEMPLATE_TITLE_LENGTH = 500;
export const MAX_TASK_TEMPLATE_SUBTASKS = 30;
export const MAX_PROJECT_TEMPLATE_SECTIONS = 50;
export const MAX_PROJECT_TEMPLATE_STATUSES = 20;
export const MAX_PROJECT_TEMPLATE_TASKS = 100;
export const MAX_TASK_TEMPLATES_PER_SCOPE = 100;
export const MAX_PROJECT_TEMPLATES_PER_WORKSPACE = 100;
export const MAX_TEMPLATE_OFFSET_DAYS = 3650;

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
  "title",
  "description",
  "taskKind",
  "dueOffsetDays",
]);

const PROJECT_TEMPLATE_STATUS_KEYS = new Set(["name", "category"]);
const PROJECT_TEMPLATE_SECTION_KEYS = new Set(["name"]);
const PROJECT_TEMPLATE_TASK_KEYS = new Set([
  "title",
  "description",
  "sectionName",
  "statusName",
  "statusCategory",
  "taskKind",
  "progress",
  "startOffsetDays",
  "dueOffsetDays",
  "subtasks",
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
]);

export interface TaskTemplateSubtaskSpec {
  title: string;
  description: string;
  taskKind: TaskKind;
  dueOffsetDays: number | null;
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

export interface ProjectTemplateTaskSpec {
  title: string;
  description: string;
  sectionName: string | null;
  statusName: string | null;
  statusCategory: StatusCategory | null;
  taskKind: TaskKind;
  progress: number;
  startOffsetDays: number | null;
  dueOffsetDays: number | null;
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

function parseSubtaskSpecList(
  raw: unknown,
): { ok: true; value: TaskTemplateSubtaskSpec[] } | { ok: false } {
  if (raw === undefined) {
    return { ok: true, value: [] };
  }
  if (!Array.isArray(raw) || raw.length > MAX_TASK_TEMPLATE_SUBTASKS) {
    return { ok: false };
  }
  const out: TaskTemplateSubtaskSpec[] = [];
  for (const item of raw) {
    if (!isPlainRecord(item) || hasExtraKeys(item, TASK_TEMPLATE_SUBTASK_KEYS)) {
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
    const dueOffset = parseOptionalOffsetDays(item.dueOffsetDays);
    if (!dueOffset.ok) {
      return { ok: false };
    }
    out.push({
      title,
      description,
      taskKind,
      dueOffsetDays: dueOffset.value,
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
export function validateProjectTemplatePayload(
  raw: unknown,
): { ok: true; value: ProjectTemplatePayload } | { ok: false } {
  if (!isPlainRecord(raw) || hasExtraKeys(raw, PROJECT_TEMPLATE_PAYLOAD_KEYS)) {
    return { ok: false };
  }
  const kind = raw.kind === undefined ? "general" : raw.kind;
  if (kind !== "general" && kind !== "development") {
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
      if (!name || name.length > 80) return { ok: false };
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
      const subtasks = parseSubtaskSpecList(taskRaw.subtasks);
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
      tasks.push({
        title,
        description: taskDesc,
        sectionName,
        statusName,
        statusCategory: statusCategory.value,
        taskKind,
        progress,
        startOffsetDays: startOffset.value,
        dueOffsetDays: dueOffset.value,
        subtasks: subtasks.value,
      });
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
    },
  };
}
