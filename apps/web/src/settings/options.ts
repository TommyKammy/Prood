import type {
  CloneProjectResponse,
  ProjectDevSettingsResponse,
  ProjectDto,
  ProjectTemplateDto,
  TaskTemplateDto,
  WorkspaceAiPublicAvailabilityDto,
  WorkspaceSettingsDto,
} from "@prood/contracts";
import {
  type ProjectColor,
  type ProjectHealthStatus,
  type ProjectTemplateId,
  type ProjectTemplateVisibility,
  type ProjectVisibility,
  type StatusId,
  type TaskTemplateId,
  type UserId,
  type WorkspaceId,
  type WorkspaceRole,
} from "@prood/domain";
import type { I18nInstance } from "../i18n/messages.js";

export interface SettingsPanelOptions {
  category?: string;
  onCategoryChange?: (category: string) => void;
  onDiscardProjectGeneral?: () => void;
  userId?: UserId;
  projects?: readonly ProjectDto[];
  workspaceRole: WorkspaceRole | null;
  workspaceId?: WorkspaceId;
  isInstanceAdmin?: boolean;
  onRefreshSession?: () => void;
  onReloadWorkspace?: () => void;
  manageStatuses?: import("../status-editor.js").StatusManager;
  workspaceSettings: WorkspaceSettingsDto | null;
  project: ProjectDto | null;
  devSettings: ProjectDevSettingsResponse | null;
  i18n: I18nInstance;
  savingWorkspace: boolean;
  savingProject: boolean;
  workspaceNotice: string;
  workspaceError: string;
  projectNotice: string;
  projectError: string;
  prefixDraft: string;
  startStatusDraft: StatusId | "";
  workspaceDevDraft: boolean | null;
  onPrefixDraftChange: (prefix: string) => void;
  onStartStatusDraftChange: (statusId: StatusId | "") => void;
  onWorkspaceDevDraftChange: (enabled: boolean) => void;
  onSaveWorkspaceSettings: (devProjectsEnabled: boolean) => void;
  onEnableDevProject: (prefix: string, startStatusId: StatusId | null) => void;
  onUpdateDevProjectSettings: (
    prefix: string,
    startStatusId: StatusId | null,
  ) => void;
  projectGeneralDraft?: {
    name: string;
    description: string;
    color: ProjectColor | "";
    icon: string;
    visibility: ProjectVisibility;
    projectStatus: ProjectHealthStatus | "";
  };
  onProjectGeneralDraftChange?: (patch: {
    name?: string;
    description?: string;
    color?: ProjectColor | "";
    icon?: string;
    visibility?: ProjectVisibility;
    projectStatus?: ProjectHealthStatus | "";
  }) => void;
  onUpdateProjectGeneral?: () => void;
  cloneIncludeTasks?: boolean;
  onCloneIncludeTasksChange?: (includeTasks: boolean) => void;
  onCloneProject?: () => void;
  onProjectCloned?: (res: CloneProjectResponse) => void;
  onProjectTemplateUpdated?: () => void;
  projectTemplateVisibilityDraft?: ProjectTemplateVisibility;
  onProjectTemplateVisibilityDraftChange?: (v: ProjectTemplateVisibility) => void;
  projectTemplateChangeNoteDraft?: string;
  onProjectTemplateChangeNoteDraftChange?: (v: string) => void;
  onArchiveProject?: () => void;
  onRestoreProject?: () => void;
  deleteConfirmArmed?: boolean;
  onArmDeleteProject?: () => void;
  onConfirmDeleteProject?: () => void;
  onCancelDeleteProject?: () => void;
  taskTemplates?: TaskTemplateDto[];
  projectTemplates?: ProjectTemplateDto[];
  templateNotice?: string;
  templateError?: string;
  savingTemplate?: boolean;
  taskTemplateNameDraft?: string;
  taskTemplateTitleDraft?: string;
  projectTemplateNameDraft?: string;
  onTaskTemplateNameDraftChange?: (value: string) => void;
  onTaskTemplateTitleDraftChange?: (value: string) => void;
  onCreateTaskTemplate?: () => void;
  onDeleteTaskTemplate?: (id: TaskTemplateId, expectedVersion: number) => void;
  onProjectTemplateNameDraftChange?: (value: string) => void;
  onCreateProjectTemplateFromActive?: () => void;
  onDeleteProjectTemplate?: (id: ProjectTemplateId, expectedVersion: number) => void;
  onCustomFieldsChanged?: (clearedFilters?: boolean) => void;
  onSelectLocale?: (locale: "en" | "ja") => void;
  onAiAvailabilityChanged?: (availability: WorkspaceAiPublicAvailabilityDto) => void;
}
