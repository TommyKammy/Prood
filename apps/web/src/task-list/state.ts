import type {
  CustomFieldDefinitionDto,
  ProjectDto,
  ProjectMemberDto,
  ProjectSectionDto,
  ProjectViewLayoutDto,
  ReorderTaskRequest,
  TaskDto,
  TaskPlacementDto,
  TaskTemplateDto,
} from "@prood/contracts";
import type {
  CustomFieldValue,
  SectionId,
  StatusId,
  TaskKind,
  TaskPublicId,
  TaskTemplateId,
} from "@prood/domain";
import type { TaskFilterState } from "../api.js";
import { el } from "../dom.js";
import type { I18nInstance, MessageKey } from "../i18n/messages.js";
import { canWriteProject } from "../project-permissions.js";

export interface TaskListViewOptions {
  currentUserId?: string | null;
  manageStatuses?: import("../status-editor.js").StatusManager;
  feedback?: import("../completion-feedback.js").CompletionFeedback;
  projectHeader?: HTMLElement | null;
  project: ProjectDto;
  tasks: TaskDto[];
  placements?: readonly TaskPlacementDto[];
  i18n: I18nInstance;
  draftTitle: string;
  draftStatusId: StatusId | "";
  draftTaskKind?: TaskKind;
  creating: boolean;
  createError: string;
  createNotice: string;
  loadError: string;
  highlightedTaskId: TaskPublicId | null;
  filters?: TaskFilterState;
  asOfDate?: string;
  workspaceTimezone?: string | null;
  selectedTaskId?: TaskPublicId | null;
  revealTaskId?: TaskPublicId;
  sections?: ProjectSectionDto[];
  unsectioned?: ProjectSectionDto;
  customFields?: CustomFieldDefinitionDto[];
  fieldLoad?: "loading" | "failed" | "ready";
  fieldViewKey?: string;
  canManageFields?: boolean;
  canShareFields?: boolean;
  hasPendingPaneField?: (fieldId: string) => boolean;
  sectionsLoadError?: string;
  layout?: ProjectViewLayoutDto;
  onLayoutChange?: (layout: ProjectViewLayoutDto, saved?: () => void) => void;
  onVisibleTaskIdsChange?: (ids: TaskPublicId[]) => void;
  onRefresh?: () => void | Promise<void>;
  onViewFiltersCleared?: () => void;
  onListTaskSaved?: (task: TaskDto) => void;
  onOpenShortcuts?: () => void;
  onDraftChange: (
    title: string,
    statusId: StatusId | "",
    taskKind?: TaskKind,
  ) => void;
  onSubmitCreate: (
    title: string,
    statusId: StatusId | null,
    taskKind?: TaskKind,
    customFields?: Record<string, CustomFieldValue>,
    sectionId?: SectionId | null,
  ) => void;
  onFiltersChange?: (filters: TaskFilterState) => void;
  onResetFilters?: () => void;
  onSelectTask?: (taskId: TaskPublicId) => void;
  taskTemplates?: TaskTemplateDto[];
  getTaskTemplates?: () => readonly TaskTemplateDto[];
  selectedTaskTemplateId?: TaskTemplateId | "";
  applyingTaskTemplate?: boolean;
  onTaskTemplateChange?: (templateId: TaskTemplateId | "") => void;
  onApplyTaskTemplate?: (templateId: TaskTemplateId) => void;
}

export interface ListInsertion {
  /** A null origin denotes a footer, scoped to parentId or to the whole section. */
  originId: TaskPublicId | null;
  groupKey: string;
  parentId: TaskPublicId | null;
  sectionId: SectionId | null;
  beforeId?: TaskPublicId;
  draft: string;
  fields?: Map<string, CustomFieldValue>;
}

export interface SectionSubmission {
  submission?: ReturnType<typeof import("../submission-key.js").submissionKey>;
  insertion: ListInsertion;
  customFields?: Record<string, CustomFieldValue>;
  key: string;
  groupKey: string;
  title: string;
  error: string;
  row?: HTMLTableRowElement;
  redraw?: () => void;
}

export interface ListMove {
  taskId: TaskPublicId;
  placement: ReorderTaskRequest;
  savedTask?: TaskDto;
}

export interface ReparentDraft {
  task: TaskDto;
  candidates: TaskDto[] | null;
  parentId: TaskPublicId | "";
  busy: boolean;
  error: string;
}

export interface ListViewLocalState {
  reparentDraft: ReparentDraft | null;
  generation: number;
  projectId: string;
  role: ProjectDto["myRole"];
  selectedTaskIds: Set<TaskPublicId>;
  selectionAnchor: TaskPublicId | null;
  pendingMoves: Set<ListMove>;
  collapsedGroups: Set<string>;
  collapsedParents: Set<TaskPublicId>;
  expandedParents: Set<TaskPublicId>;
  editingTitleTaskId: TaskPublicId | null;
  editingStatusTaskId: TaskPublicId | null;
  editingAssigneeTaskId: TaskPublicId | null;
  editingStartTaskId: TaskPublicId | null;
  editingDueTaskId: TaskPublicId | null;
  editingProgressTaskId: TaskPublicId | null;
  progressDraft?: string;
  insertion: ListInsertion | null;
  renamingSectionId: SectionId | null;
  deletingSectionId: SectionId | null;
  deleteFallbackSectionId: SectionId | "";
  addSectionOpen: boolean;
  toolbarPanel: "filter" | "sort" | "group" | "options" | "add" | null;
  searchOpen: boolean;
  workerFilter: string;
  searchText: string;
  createOpen: boolean;
  createSection: SectionId | null;
  toolbarCleanup: (() => void) | null;
  filterDraft: Map<string, string[]>;
  scheduleDialog?: HTMLDialogElement;
  fieldDialog?: HTMLDialogElement;
  fieldToast?: HTMLElement;
  removeField?: (field: CustomFieldDefinitionDto, undoCreation?: boolean) => void;
  hasPendingPaneField?: (fieldId: string) => boolean;
  columnViewKey?: string;
  columnsUnavailable?: boolean;
  columnError?: string;
  fieldManager?: HTMLDialogElement;
  fieldSort?: { view: string; id: string; dir: "asc" | "desc" };
  lastFieldSave: Map<TaskPublicId, { taskVersion: number; customFields: Record<string, CustomFieldValue> }>;
  customCellDrafts: Map<string, import("./custom-cell.js").CellDraft>;
  bulkConfirmDelete: boolean;
  errorText: string;
  mutationQueue: Promise<void>;
  pendingMutations: number;
  latestTaskVersions: Map<TaskPublicId, number>;
  latestSectionVersions: Map<SectionId, number>;
  sectionSubmissions: Set<SectionSubmission>;
  pendingTitles: Map<TaskPublicId, { title: string }>;
  insertionDrafts: Map<string, Pick<ListInsertion, "draft" | "fields">>;
  titleDrafts: Map<TaskPublicId, string>;
  sectionRenameDrafts: Map<SectionId, string>;
  addSectionDraft: string;
  createCustomFieldDrafts: Map<string, CustomFieldValue>;
  pendingCreateSubmit: boolean;
  csvBusy: boolean;
  csvNotice: string;
  csvError: string;
  rerenderLatest: ((focusSelector?: string) => void) | null;
  openLatestTitle?: (id: TaskPublicId, origin: TaskListViewOptions) => void;
  pendingOpenTimer: ReturnType<typeof setTimeout> | null;
  lastTitleClick: { taskId: TaskPublicId; at: number } | null;
}

export type RunListMutation = (
  action: () => Promise<{ ok: boolean; messageKey?: string; data?: unknown }>,
  refreshAfter?: boolean,
) => Promise<boolean>;

let activeListState: ListViewLocalState | null = null;
let listGenerationCounter = 0;

/** Check local changes invisible to the server's field usage preview. */
export function fieldEdits(field: CustomFieldDefinitionDto) {
  const state = activeListState;
  if (!state || state.projectId !== field.projectId) return {};
  const id = field.id;
  const cells = [...state.customCellDrafts].filter(([key, draft]) => key.endsWith(":" + id) && !draft.saved);
  if (cells.some(([, d]) => d.saving) || [...state.sectionSubmissions].some(s => s.customFields?.[id] !== undefined)) {
    return { blocked: "cf.pendingSave" as const };
  }
  if (cells.some(([, d]) => d.conflict || d.reviewing || d.definition !== field.version)) {
    return { blocked: "cf.pendingConflict" as const };
  }
  if (state.hasPendingPaneField?.(id) || state.createCustomFieldDrafts.has(id) ||
      state.insertion?.fields?.has(id) || [...state.insertionDrafts.values()].some(d => d.fields?.has(id))) {
    return { blocked: "cf.pendingTask" as const };
  }
  const changed = cells.filter(([, d]) => d.error || JSON.stringify(d.original) !== JSON.stringify(d.value));
  if (!changed.length) return {};
  return {
    async save() {
      for (const [key, draft] of changed) {
        if (!isListStateCurrent(state) || state.customCellDrafts.get(key) !== draft || !await draft.save?.()) return false;
      }
      return true;
    },
    discard() {
      for (const [key, draft] of changed) {
        if (state.customCellDrafts.get(key) === draft) state.customCellDrafts.delete(key);
      }
    },
  };
}

/**
 * Resets module-scoped task-list drafts, selection, and pending mutation generation.
 * Called on workspace/user/authority transitions to prevent stale callbacks from firing.
 */
export function resetTaskListState(): void {
  if (activeListState) {
    activeListState.scheduleDialog?.close();
    activeListState.fieldDialog?.close();
    activeListState.fieldManager?.close();
    activeListState.fieldToast?.remove();
    activeListState.toolbarCleanup?.();
    activeListState.toolbarCleanup = null;
    if (activeListState.pendingOpenTimer !== null) {
      clearTimeout(activeListState.pendingOpenTimer);
      activeListState.pendingOpenTimer = null;
    }
    activeListState.lastTitleClick = null;
    activeListState.openLatestTitle = undefined;
    activeListState.rerenderLatest = null;
  }
  listGenerationCounter += 1;
  activeListState = null;
}

/** Returns whether `state` still owns the active project/role generation. */
export function isListStateCurrent(state: ListViewLocalState): boolean {
  return (
    activeListState === state &&
    activeListState.generation === state.generation
  );
}

/** Retrieves or creates the module-scoped UI state for the current project & role. */
export function getListState(
  project: ProjectDto,
  tasks: readonly TaskDto[],
): ListViewLocalState {
  const canWrite = canWriteProject(project);
  const transitionedToReadOnly =
    activeListState !== null &&
    activeListState.role !== "viewer" &&
    !canWrite;
  if (
    !activeListState ||
    activeListState.projectId !== project.id ||
    transitionedToReadOnly
  ) {
    activeListState?.scheduleDialog?.close();
    activeListState?.fieldDialog?.close();
    activeListState?.fieldManager?.close();
    activeListState?.fieldToast?.remove();
    activeListState?.toolbarCleanup?.();
    listGenerationCounter += 1;
    activeListState = {
      generation: listGenerationCounter,
      reparentDraft: null,
      projectId: project.id,
      role: canWrite ? project.myRole : "viewer",
      selectedTaskIds: new Set(),
      selectionAnchor: null,
      pendingMoves: new Set(),
      collapsedGroups: new Set(),
      collapsedParents: new Set(),
      expandedParents: new Set(),
      editingTitleTaskId: null,
      editingStatusTaskId: null,
      editingAssigneeTaskId: null,
      editingStartTaskId: null,
      editingDueTaskId: null,
      editingProgressTaskId: null,
      insertion: null,
      renamingSectionId: null,
      deletingSectionId: null,
      deleteFallbackSectionId: "",
      addSectionOpen: false,
      toolbarPanel: null,
      searchOpen: false,
      workerFilter:"",
      searchText: "",
      createOpen: false,
      createSection: null,
      toolbarCleanup: null,
      filterDraft: new Map(),
      bulkConfirmDelete: false,
      errorText: "",
      mutationQueue: Promise.resolve(),
      pendingMutations: 0,
      latestTaskVersions: new Map(),
      latestSectionVersions: new Map(),
      sectionSubmissions: new Set(),
      pendingTitles: new Map(),
      insertionDrafts: new Map(),
      titleDrafts: new Map(),
      sectionRenameDrafts: new Map(),
      addSectionDraft: "",
      createCustomFieldDrafts: new Map(),
      lastFieldSave: new Map(),
      customCellDrafts: new Map(),
      pendingCreateSubmit: false,
      pendingOpenTimer: null,
      lastTitleClick: null,
      csvBusy: false,
      csvNotice: "",
      csvError: "",
      rerenderLatest: null,
    };
  } else {
    activeListState.role = canWrite ? project.myRole : "viewer";
  }

  const taskIdSet = new Set(tasks.map((task) => task.id));
  for (const id of [...activeListState.selectedTaskIds]) {
    if (!taskIdSet.has(id)) {
      activeListState.selectedTaskIds.delete(id);
      activeListState.bulkConfirmDelete = false;
    }
  }
  for (const [key, draft] of activeListState.customCellDrafts) {
    if (!draft.saving && !taskIdSet.has(key.split(":")[0] as TaskPublicId)) {
      activeListState.customCellDrafts.delete(key);
    }
  }
  for (const id of [...activeListState.titleDrafts.keys()]) {
    if (!taskIdSet.has(id)) {
      activeListState.titleDrafts.delete(id);
    }
  }
  for (const id of [...activeListState.latestTaskVersions.keys()]) {
    if (!taskIdSet.has(id)) {
      activeListState.latestTaskVersions.delete(id);
      activeListState.lastFieldSave.delete(id);
    }
  }
  for (const task of tasks) {
    const saved = activeListState.lastFieldSave.get(task.id);
    if (saved && task.version >= saved.taskVersion) activeListState.lastFieldSave.delete(task.id);
    activeListState.latestTaskVersions.set(
      task.id,
      Math.max(activeListState.latestTaskVersions.get(task.id) ?? 0, task.version),
    );
  }
  if (!canWrite) {
    activeListState.selectedTaskIds.clear();
    activeListState.editingTitleTaskId = null;
    activeListState.editingStatusTaskId = null;
    activeListState.editingAssigneeTaskId = null;
    activeListState.editingStartTaskId = null;
    activeListState.editingDueTaskId = null;
    activeListState.editingProgressTaskId = null;
    activeListState.progressDraft = undefined;
    activeListState.insertion = null;
    activeListState.renamingSectionId = null;
    activeListState.deletingSectionId = null;
    activeListState.deleteFallbackSectionId = "";
    activeListState.addSectionOpen = false;
    activeListState.createCustomFieldDrafts.clear();
    activeListState.pendingCreateSubmit = false;
    activeListState.bulkConfirmDelete = false;
    activeListState.errorText = "";
    activeListState.insertionDrafts.clear();
    activeListState.titleDrafts.clear();
    activeListState.sectionRenameDrafts.clear();
    activeListState.addSectionDraft = "";
  }
  return activeListState;
}

export function clearEditModes(state: ListViewLocalState): void {
  if (state.pendingOpenTimer !== null) {
    clearTimeout(state.pendingOpenTimer);
    state.pendingOpenTimer = null;
  }
  if (state.editingTitleTaskId) {
    state.titleDrafts.delete(state.editingTitleTaskId);
  }
  state.editingTitleTaskId = null;
  state.editingStatusTaskId = null;
  state.editingAssigneeTaskId = null;
  state.editingStartTaskId = null;
  state.editingDueTaskId = null;
  state.editingProgressTaskId = null;
  state.progressDraft = undefined;
}

export function advanceMutationVersions(
  state: ListViewLocalState,
  data: unknown,
): void {
  if (!data || typeof data !== "object") return;
  const payload = data as {
    task?: { id?: TaskPublicId; version?: number };
    tasks?: Array<{ id?: TaskPublicId; version?: number }>;
    section?: { id?: SectionId; version?: number };
  };
  if (payload.task?.id && typeof payload.task.version === "number") {
    state.latestTaskVersions.set(
      payload.task.id,
      Math.max(
        state.latestTaskVersions.get(payload.task.id) ?? 0,
        payload.task.version,
      ),
    );
  }
  if (Array.isArray(payload.tasks)) {
    for (const item of payload.tasks) {
      if (item?.id && typeof item.version === "number") {
        state.latestTaskVersions.set(
          item.id,
          Math.max(state.latestTaskVersions.get(item.id) ?? 0, item.version),
        );
      }
    }
  }
  if (payload.section?.id && typeof payload.section.version === "number") {
    state.latestSectionVersions.set(
      payload.section.id,
      Math.max(
        state.latestSectionVersions.get(payload.section.id) ?? 0,
        payload.section.version,
      ),
    );
  }
}

export function makeSvgIcon(pathD: string): SVGElement | null {
  if (typeof document === "undefined") return null;
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", pathD);
  svg.appendChild(path);
  return svg;
}

/** Renders the shared diamond badge shown beside milestone tasks in List and Board views. */
export function milestoneBadge(
  task: Pick<TaskDto, "taskKind">,
  t: I18nInstance["t"],
): HTMLElement | null {
  if (task.taskKind !== "milestone") return null;
  return el("span", {
    cls: "prood-milestone-badge",
    attrs: {
      role: "img",
      "aria-label": t("task.kind.milestone"),
      "data-task-kind-badge": "milestone",
      title: t("task.kind.milestone"),
    },
    text: "◆",
  });
}

/** Renders the shared CSP-safe progress bar using CSSOM `style.width` (never an inline `style` attr). */
export function renderTaskProgressBar(
  progress: number,
  extraCls?: string,
): HTMLElement {
  const clamped = Math.min(100, Math.max(0, Math.round(progress)));
  const fill = el("span", { cls: "prood-progress-fill" });
  fill.style.width = `${clamped}%`;
  return el(
    "span",
    {
      cls: extraCls ? `prood-progress-wrap ${extraCls}` : "prood-progress-wrap",
      attrs: {
        role: "progressbar",
        "aria-valuenow": String(clamped),
        "aria-valuemin": "0",
        "aria-valuemax": "100",
        "data-task-progress": String(clamped),
      },
    },
    el("span", { cls: "prood-progress-track" }, fill),
    el("span", { cls: "prood-progress-label", text: `${clamped}%` }),
  );
}

export function appendAssigneeOptions(
  select: HTMLSelectElement,
  members: ProjectMemberDto[],
  selected: string,
  t: I18nInstance["t"],
): void {
  const options: HTMLOptionElement[] = [
    el("option", {
      val: "",
      text: t("filter.assigneeAll"),
      selected: selected === "",
    }),
    el("option", {
      val: "me",
      text: t("filter.assigneeMe"),
      selected: selected === "me",
    }),
    el("option", {
      val: "unassigned",
      text: t("filter.assigneeUnassigned"),
      selected: selected === "unassigned",
    }),
  ];
  for (const member of members) {
    options.push(
      el("option", {
        val: member.userId,
        text: `${member.displayName} (${member.email})`,
        selected: selected === member.userId,
      }),
    );
  }
  if (
    selected !== "" &&
    selected !== "me" &&
    selected !== "unassigned" &&
    !members.some((member) => member.userId === selected)
  ) {
    const label = selected.includes(",")
      ? selected
          .split(",")
          .map((token) => {
            if (token === "me") return t("filter.assigneeMe");
            if (token === "unassigned") return t("filter.assigneeUnassigned");
            const member = members.find((item) => item.userId === token);
            return member ? `${member.displayName} (${member.email})` : token;
          })
          .join(", ")
      : selected;
    options.push(el("option", { val: selected, text: label, selected: true }));
  }
  select.replaceChildren(...options);
  select.value = selected;
}

export function appendCreatedByOptions(
  select: HTMLSelectElement,
  members: ProjectMemberDto[],
  selected: string,
  t: I18nInstance["t"],
): void {
  const options: HTMLOptionElement[] = [
    el("option", {
      val: "",
      text: t("filter.createdByAll"),
      selected: selected === "",
    }),
    el("option", {
      val: "me",
      text: t("filter.assigneeMe"),
      selected: selected === "me",
    }),
  ];
  for (const member of members) {
    options.push(
      el("option", {
        val: member.userId,
        text: `${member.displayName} (${member.email})`,
        selected: selected === member.userId,
      }),
    );
  }
  if (
    selected !== "" &&
    selected !== "me" &&
    !members.some((member) => member.userId === selected)
  ) {
    const label = selected.includes(",")
      ? selected
          .split(",")
          .map((token) => {
            if (token === "me") return t("filter.assigneeMe");
            const member = members.find((item) => item.userId === token);
            return member ? `${member.displayName} (${member.email})` : token;
          })
          .join(", ")
      : selected;
    options.push(el("option", { val: selected, text: label, selected: true }));
  }
  select.replaceChildren(...options);
  select.value = selected;
}

export function approvalBadge(
  task: TaskDto,
  t: I18nInstance["t"],
): HTMLElement | null {
  const status = task.approvalStatus;
  if (!status || status === "cancelled") return null;
  const key: MessageKey =
    status === "pending"
      ? "approval.badge.pending"
      : status === "approved"
        ? "approval.badge.approved"
        : status === "expired"
          ? "approval.badge.expired"
          : "approval.badge.rejected";
  return el("span", {
    cls: `prood-approval-badge is-${status}`,
    attrs: { "data-approval-badge": status },
    text: t(key),
  });
}

/** Schedules focus on a freshly rendered inline input or select once mounted. */
export function scheduleFocus(target: HTMLElement): void {
  if (typeof queueMicrotask === "function") {
    queueMicrotask(() => {
      if (target.isConnected) {
        target.focus();
      }
    });
  } else if (target.isConnected) {
    target.focus();
  }
}
