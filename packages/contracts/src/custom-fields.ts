import type {
  CustomFieldId,
  CustomFieldOptionColor,
  CustomFieldOptionId,
  CustomFieldType,
  CustomFieldValue,
  ProjectId,
  TaskPublicId,
  WorkspaceId,
} from "@prood/domain";
import type { CONTRACT_VERSION } from "./index.js";

export interface CustomFieldOptionDto {
  id: CustomFieldOptionId;
  label: string;
  color: CustomFieldOptionColor;
  position: number;
  archived: boolean;
}

export interface CustomFieldDefinitionDto {
  id: CustomFieldId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  name: string;
  description: string;
  fieldType: CustomFieldType;
  required: boolean;
  options: CustomFieldOptionDto[];
  position: number;
  version: number;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type CustomFieldValueDto = CustomFieldValue;

export interface CreateCustomFieldOptionInput {
  label: string;
  color?: CustomFieldOptionColor;
}

export interface UpdateCustomFieldOptionInput {
  id?: CustomFieldOptionId;
  label: string;
  color?: CustomFieldOptionColor;
  archived?: boolean;
}

export interface CreateCustomFieldRequest {
  name: string;
  description?: string;
  fieldType: CustomFieldType;
  required?: boolean;
  options?: CreateCustomFieldOptionInput[];
}

export interface UpdateCustomFieldRequest {
  expectedVersion: number;
  name?: string;
  description?: string;
  required?: boolean;
  options?: UpdateCustomFieldOptionInput[];
}

export interface ReorderCustomFieldsRequest {
  fieldIds: CustomFieldId[];
}

export interface SetTaskCustomFieldValuesRequest {
  expectedTaskVersion?: number;
  values: Record<string, CustomFieldValueDto | null>;
}

export interface CustomFieldDefinitionResponse {
  contractVersion: typeof CONTRACT_VERSION;
  field: CustomFieldDefinitionDto;
}

export interface CustomFieldDefinitionListResponse {
  /** Returned only for an authorized, explicitly requested deletion preview. */
  usage?: { fieldId: CustomFieldId; visibleTasks: number };
  removal?: {
    level: "unused" | "personal" | "shared";
    sharedColumn: boolean;
    canUndoRequired: boolean;
    filterViews: { id: string; name: string; version: number }[];
    canClearFilters: boolean;
    blockers: ("required" | "form" | "filter" | "automation")[];
    /** Active automation rules referencing this field when blocked by `automation`. */
    automationRules?: Array<{ rule: string; revision: number }>;
    /** Binds confirmation to the exact usage reviewed, without exposing task or editor IDs. */
    guard: string;
  };
  contractVersion: typeof CONTRACT_VERSION;
  projectId: ProjectId;
  fields: CustomFieldDefinitionDto[];
}

export interface TaskCustomFieldValuesResponse {
  contractVersion: typeof CONTRACT_VERSION;
  taskId: TaskPublicId;
  taskVersion: number;
  customFields: Record<string, CustomFieldValueDto>;
}

export interface AppliedCustomFieldFilterDto {
  fieldId: CustomFieldId;
  rawValue: string;
}
