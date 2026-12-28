import type {
  CustomFieldId,
  CustomFieldOptionColor,
  CustomFieldOptionId,
  CustomFieldType,
  CustomFieldValue,
  ProjectId,
  TaskPublicId,
  WorkspaceCustomFieldId,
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
  libraryFieldId?: WorkspaceCustomFieldId | null;
  name: string;
  description: string;
  fieldType: CustomFieldType;
  unit?: string | null;
  required: boolean;
  options: CustomFieldOptionDto[];
  position: number;
  version: number;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceCustomFieldUsageDto {
  projectId: ProjectId;
  projectName: string;
  fieldId: CustomFieldId;
  valueCount: number;
}

export interface WorkspaceCustomFieldDto {
  id: WorkspaceCustomFieldId;
  workspaceId: WorkspaceId;
  name: string;
  description: string;
  fieldType: CustomFieldType;
  unit: string | null;
  required: boolean;
  options: CustomFieldOptionDto[];
  version: number;
  linkedProjectCount: number;
  deletedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CreateWorkspaceCustomFieldRequest {
  name: string;
  description?: string;
  fieldType: CustomFieldType;
  unit?: string | null;
  required?: boolean;
  options?: CreateCustomFieldOptionInput[];
}

export interface UpdateWorkspaceCustomFieldRequest {
  expectedVersion: number;
  name?: string;
  description?: string;
  unit?: string | null;
  required?: boolean;
  options?: UpdateCustomFieldOptionInput[];
}

export interface WorkspaceCustomFieldListResponse {
  contractVersion: typeof CONTRACT_VERSION;
  workspaceId: WorkspaceId;
  fields: WorkspaceCustomFieldDto[];
}

export interface WorkspaceCustomFieldResponse {
  contractVersion: typeof CONTRACT_VERSION;
  field: WorkspaceCustomFieldDto;
}

export interface WorkspaceCustomFieldImpactResponse {
  contractVersion: typeof CONTRACT_VERSION;
  field: WorkspaceCustomFieldDto;
  linkedProjects: WorkspaceCustomFieldUsageDto[];
  totalLinkedProjects: number;
  totalValueCount: number;
  automationRuleCount: number;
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
  libraryFieldId?: WorkspaceCustomFieldId | null;
  name?: string;
  description?: string;
  fieldType?: CustomFieldType;
  unit?: string | null;
  required?: boolean;
  options?: CreateCustomFieldOptionInput[];
}

export interface UpdateCustomFieldRequest {
  expectedVersion: number;
  name?: string;
  description?: string;
  unit?: string | null;
  required?: boolean;
  options?: UpdateCustomFieldOptionInput[];
}

export interface ReorderCustomFieldsRequest {
  expectedOrder?: string[];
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
