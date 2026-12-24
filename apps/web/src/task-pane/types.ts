import type {
  CustomFieldValueDto,
  ProjectDto,
  ProjectSectionDto,
  TaskDto,
} from "@prood/contracts";
import type { NoteId, ProjectId, TaskPublicId, UserId, WorkspaceId } from "@prood/domain";
import type { I18nInstance, MessageKey } from "../i18n/messages.js";

/** Structural handle to the lazily loaded `@prood/feature-task-timeline/browser` view. */
export interface TaskTimelineHandle {
  readonly element: HTMLElement;
  refresh(): void;
  revealComment(id: string): Promise<void>;
  setCommentsOnly(value: boolean): void;
  setReadonly(readonly: boolean): void;
  setTheme(theme: "light" | "dark"): void;
  setLocale(locale: "en" | "ja"): void;
  setAuthContext(next: {
    currentUserId?: UserId | null;
    isWorkspaceAdmin?: boolean;
    readonly?: boolean;
  }): void;
  hasDraft(): boolean;
  hasPendingComment(): boolean;
  destroy(): void;
}

/** Pure draft/version state used by the SSE and conflict unit tests. */
export interface TaskPaneState {
  task: TaskDto;
  baseVersion: number;
  isDirty: boolean;
  remoteUpdate: boolean;
  deleted: boolean;
  conflictCurrentVersion: number | null;
}

export interface TaskVisit {
  taskId: TaskPublicId;
  projectId: ProjectId;
  version: number;
  scrollTop: number;
  groups: string[];
  commentsOnly: boolean;
  draft?: Partial<Record<keyof import("./state.js").PaneFields, string>>;
}

export interface TaskPaneOptions {
  visit?: TaskVisit;
  hasPreviousDraft?: () => boolean;
  onBack?: () => void;
  onOpenRelated?: (taskId: TaskPublicId) => void;
  today?: () => string;
  feedback?: import("../completion-feedback.js").CompletionFeedback;
  taskId: TaskPublicId;
  project: ProjectDto;
  projects: ProjectDto[];
  getProjects?: () => ProjectDto[];
  getTasks?: () => readonly TaskDto[];
  getAdjacentTask?: (direction: number) => TaskPublicId | undefined;
  getNavigationPosition?: () => { current: number; total: number } | null;
  canCompare?: () => boolean;
  isComparing?: () => boolean;
  onToggleCompare?: () => void;
  onExpandedChange?: (expanded: boolean) => void;
  initiallyExpanded?: boolean;
  getSections?: (projectId: ProjectId) => readonly ProjectSectionDto[];
  loadSections?: (
    projectId: ProjectId,
    force?: boolean,
  ) => Promise<readonly ProjectSectionDto[]>;
  i18n: I18nInstance;
  canWrite: boolean;
  currentUserId?: UserId | null;
  isWorkspaceAdmin?: boolean;
  onClose: () => void;
  onMembershipChanged?: (projectId: ProjectId) => void;
  onPrioritySaved?: () => void;
  onTaskSaved: (task: TaskDto, moved?: boolean) => void;
  onTaskDeleted: (taskId: TaskPublicId) => void;
  onOpenTask: (taskId: TaskPublicId) => void;
  onCopyCreated: (task: TaskDto) => void;
  onSubtaskCreated: (task: TaskDto) => void;
  onNextRecurringTaskCreated?: (task: TaskDto) => void;
  workspaceId?: WorkspaceId;
  aiTaskSummaryEnabled?: boolean;
  onOpenNote?: (noteId: NoteId, projectId: ProjectId | null) => void;
  takeCommentDraft?: (projectId: ProjectId) => string | undefined;
  keepCommentDraft?: (projectId: ProjectId, text: string) => boolean | void;
  forgetCommentDraft?: () => void;
}

export interface TaskPaneSectionHost {
  readonly element: HTMLElement;
  readonly opts: TaskPaneOptions;
  readonly t: (
    key: MessageKey,
    params?: Record<string, string | number>,
  ) => string;
  getProject(): ProjectDto;
  getState(): TaskPaneState | null;
  canWrite(): boolean;
  isDeleted(): boolean;
  isDestroyed(): boolean;
  isDraftDirty(): boolean;
  isSaving(): boolean;
  onMutationSettled?(): void;
  uploadAttachment?: typeof import("../task-api.js").uploadAttachment;
  setError(message: string): void;
  setNotice(message: string): void;
  renderBanners(): void;
  refreshTimeline(): void;
  syncFromServer(): Promise<void>;
  applyCustomFieldsSaved?(
    submittedTaskVersion: number,
    nextTaskVersion: number,
    customFields: Record<string, CustomFieldValueDto>,
  ): void;
  onSectionMetaChanged?(): void;
}

export function idempotencyKey(): string | undefined {
  return typeof globalThis.crypto?.randomUUID === "function"
    ? globalThis.crypto.randomUUID()
    : undefined;
}

export function formatPaneDateTime(
  i18n: I18nInstance,
  value: string,
): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  try {
    return i18n.formatDate(date, {
      dateStyle: "medium",
      timeStyle: "short",
    });
  } catch {
    return value;
  }
}
