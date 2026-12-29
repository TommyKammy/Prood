import type {
  ProjectId,
  ProjectViewKind,
  ProjectTabLayout,
  ProjectViewLayout,
  ProjectViewTabId,
  SupportedUiLocale,
  TaskCompletionFilter,
  TaskDueFilter,
  TaskKind,
  UiTheme,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import type { CONTRACT_VERSION } from "./index.js";

export interface UserUiPreferencesDto {
  theme: UiTheme;
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  locale: SupportedUiLocale | null;
  updatedAt: string | null;
}

export interface UserUiPreferencesResponse {
  contractVersion: typeof CONTRACT_VERSION;
  preferences: UserUiPreferencesDto;
}

export interface UpdateUserUiPreferencesRequest {
  expectedUpdatedAt?: string | null;
  theme?: UiTheme;
  sidebarWidth?: number;
  sidebarCollapsed?: boolean;
  locale?: SupportedUiLocale | null;
}

/**
 * Persisted list-view filter for a project view tab. Empty or omitted arrays
 * mean that dimension is unrestricted, matching the task-list filter contract.
 */
export interface ProjectViewTabFilterDto {
  status?: string[];
  section?: string[];
  assignee?: string[];
  source?: string;
  createdBy?: string[];
  dueBucket?: TaskDueFilter[];
  taskKind?: TaskKind[];
  completion?: TaskCompletionFilter;
  includeSubtasks?: boolean;
  cf?: string[];
}

export type ProjectViewLayoutDto = ProjectViewLayout;

export interface ProjectViewTabDto {
  id: ProjectViewTabId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  name: string;
  viewKind: ProjectViewKind;
  filters: ProjectViewTabFilterDto;
  icon: string | null;
  layout: ProjectViewLayoutDto;
  position: number;
  isDefault: boolean;
  version: number;
  createdBy: UserId | null;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectTabSettings {
  revision: string;
  personal: ProjectTabLayout | null;
  shared: ProjectTabLayout | null;
}

export interface SaveProjectTabsRequest {
  expectedRevision: string;
  scope: "personal" | "shared";
  layout: ProjectTabLayout | null;
}

export interface ProjectViewTabListResponse {
  settings?: ProjectTabSettings;
  contractVersion: typeof CONTRACT_VERSION;
  projectId: ProjectId;
  tabs: ProjectViewTabDto[];
}

export interface ProjectViewTabResponse {
  contractVersion: typeof CONTRACT_VERSION;
  tab: ProjectViewTabDto;
  idempotentReplay?: boolean;
}

export interface CreateProjectViewTabRequest {
  name: string;
  viewKind: ProjectViewKind;
  filters?: ProjectViewTabFilterDto;
  icon?: string | null;
  layout?: ProjectViewLayoutDto;
  isDefault?: boolean;
  idempotencyKey?: string;
}

export interface UpdateProjectViewTabRequest {
  name?: string;
  viewKind?: ProjectViewKind;
  filters?: ProjectViewTabFilterDto;
  icon?: string | null;
  layout?: ProjectViewLayoutDto;
  isDefault?: boolean;
  expectedVersion: number;
}

export interface ReorderProjectViewTabsRequest {
  expectedOrder?: string[];
  tabIds: ProjectViewTabId[];
}

export interface DeleteProjectViewTabResponse {
  contractVersion: typeof CONTRACT_VERSION;
  tabId: ProjectViewTabId;
  deleted: true;
}
