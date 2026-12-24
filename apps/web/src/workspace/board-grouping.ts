import type { CustomFieldDefinitionDto, ProjectDto, ProjectViewLayoutDto } from "@prood/contracts";
import type { CustomFieldId, ProjectViewGroupBy } from "@prood/domain";

export interface BoardGrouping {
  axis: ProjectViewGroupBy;
  fieldId: CustomFieldId | null;
  unavailable: boolean;
}

export function boardFields(project: ProjectDto, fields: readonly CustomFieldDefinitionDto[]) {
  return fields.filter(f => f.projectId === project.id && f.deletedAt === null &&
    f.id !== project.statusFieldId &&
    ["single_select", "multi_select", "boolean", "user"].includes(f.fieldType));
}

// Resolve by identity, never by label or array position. The status renderer
// retains legacy status IDs for task edits while the layout pins the field.
export function resolveBoardGrouping(
  project: ProjectDto, fields: readonly CustomFieldDefinitionDto[],
  hasSections: boolean, layout?: ProjectViewLayoutDto,
): BoardGrouping {
  const axis = layout?.groupBy ?? (hasSections ? "section" : project.statuses.length ? "status" : "completion");
  const fieldId = axis === "custom_field" ? layout?.groupByFieldId ?? null : null;
  if (axis === "status" || (fieldId && fieldId === project.statusFieldId)) {
    return { axis: "status", fieldId: project.statusFieldId ?? null, unavailable: !project.statuses.length };
  }
  return { axis, fieldId, unavailable: axis === "custom_field" && !fields.some(f => f.id === fieldId) };
}

export function boardLayoutGroup(group: BoardGrouping): Pick<ProjectViewLayoutDto, "groupBy" | "groupByFieldId"> {
  return {
    groupBy: group.axis === "status" && group.fieldId ? "custom_field" : group.axis,
    groupByFieldId: group.fieldId,
  };
}
