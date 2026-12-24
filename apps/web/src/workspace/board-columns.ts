import type { CreateTaskRequest, CustomFieldDefinitionDto, TaskDto, UpdateTaskRequest } from "@prood/contracts";
import type { CustomFieldValue, ProjectViewGroupBy, SectionId, StatusId, UserId } from "@prood/domain";

export type BoardInitial = Pick<CreateTaskRequest, "completed" | "assigneeId"> & {
  customFields?: Record<string, CustomFieldValue>;
};

export interface ColumnMove {
  patch: UpdateTaskRequest;
  undo?: UpdateTaskRequest;
}

// Column IDs are local to their axis. Never infer a workflow transition from
// completion, or a date from a bucket such as "next 7 days".
export function columnInitial(axis: ProjectViewGroupBy, key: string, field?: CustomFieldDefinitionDto): BoardInitial | null {
  if (axis === "completion") return { completed: key === "completed" };
  if (axis === "assignee") return { assigneeId: key === "unassigned" ? null : key as UserId };
  if (axis !== "custom_field" || !field) return null;
  if (key === "cf:__unset__") return field.required ? null : {};
  const token = key.slice(3);
  const value = field.fieldType === "multi_select" ? [token] :
    field.fieldType === "boolean" ? token === "true" : token;
  return { customFields: { [field.id]: value } };
}

export function columnMove(
  task: TaskDto, axis: ProjectViewGroupBy, from: string, to: string, field?: CustomFieldDefinitionDto,
): ColumnMove | "required" | null {
  if (from === to) return null;
  if (axis === "status") {
    return { patch: { statusId: to === "none" ? null : to as StatusId }, undo: { statusId: task.statusId } };
  }
  if (axis === "section") {
    return { patch: { sectionId: to === "none" ? null : to as SectionId }, undo: { sectionId: task.sectionId } };
  }
  if (axis === "assignee") {
    return { patch: { assigneeId: to === "unassigned" ? null : to as UserId }, undo: { assigneeId: task.assigneeId } };
  }
  if (axis !== "custom_field" || !field) return null;
  const initial = columnInitial(axis, to, field);
  const old = task.customFields?.[field.id] ?? null;
  let value = initial?.customFields?.[field.id] ?? null;
  if (field.fieldType === "multi_select") {
    // Removing a single tag must not erase other (including retired) tags.
    const values = Array.isArray(old) ? old.filter(id => id !== from.slice(3)) : [];
    const replacement = Array.isArray(value) ? value[0] : undefined;
    if (replacement && !values.includes(replacement)) values.push(replacement);
    value = values.length ? values : null;
  }
  if (value === null && field.required) return "required";
  // A previously unset required field or a retired single choice cannot
  // be restored by a subsequent PATCH. Retained multi-select tags are valid.
  const canRestore = old === null ? !field.required : field.fieldType !== "single_select" ||
    field.options.some(option => option.id === old && !option.archived);
  return {
    patch: { customFields: { [field.id]: value } },
    ...(canRestore && { undo: { customFields: { [field.id]: old } } }),
  };
}
