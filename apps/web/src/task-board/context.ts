import { type BoardInitial } from "../workspace/board-columns.js";
import { boardFields, resolveBoardGrouping } from "../workspace/board-grouping.js";
import { statusChoices } from "../single-select.js";
import type { CustomFieldDefinitionDto, ProjectDto, ProjectSectionDto, ProjectViewLayoutDto, TaskDto, TaskPlacementDto } from "@prood/contracts";
import { isValidIsoDate, type CustomFieldId, type ProjectViewSubGroupBy, type SectionId, type StatusId, type TaskPublicId } from "@prood/domain";
import { type TaskFilterState } from "../api.js";
import { el } from "../dom.js";
import type { I18nInstance } from "../i18n/messages.js";
import { projectCompletion } from "../task-completion.js";
import { canWriteProject } from "../project-permissions.js";
import { resolveWorkspaceTodayIso } from "../workspace/task-view-model.js";
import { hasActiveTaskFilters } from "../workspace/routing.js";
import { compareSections, boardCards } from "./model.js";

export interface BoardViewOptions {
  manageStatuses?: import("../status-editor.js").StatusManager;
  viewKey?: string;
  feedback?: import("../completion-feedback.js").CompletionFeedback;
  projectHeader?: HTMLElement | null;
  project: ProjectDto;
  tasks: TaskDto[];
  placements?: TaskPlacementDto[];
  parents?: TaskDto[];
  hasUnsavedTask?: (id: TaskPublicId) => boolean;
  customFields?: CustomFieldDefinitionDto[];
  fieldsUnavailable?: boolean;
  layoutLocked?: boolean;
  filters?: TaskFilterState;
  onFiltersChange?: (filters: TaskFilterState) => void;
  onResetFilters?: () => void;
  i18n: I18nInstance;
  loadError?: string;
  createError?: string;
  asOfDate?: string;
  workspaceTimezone?: string | null;
  selectedTaskId: TaskPublicId | null;
  sections?: ProjectSectionDto[];
  unsectioned?: ProjectSectionDto;
  sectionsLoadError?: string;
  layout?: ProjectViewLayoutDto;
  onSaveAsView?: (layout: ProjectViewLayoutDto) => void;
  onLayoutChange?: (layout: ProjectViewLayoutDto) => void;
  onVisibleTaskIdsChange?: (ids: TaskPublicId[]) => void;
  onQuickAddTask?: (
    title: string,
    statusId: StatusId | null | undefined,
    sectionId: SectionId | null | undefined,
    initial?: BoardInitial,
  ) => Promise<boolean> | boolean | void;
  onOpenShortcuts?: () => void;
  onSelectTask: (taskId: TaskPublicId) => void;
  onRefresh: () => void;
}

const boardViewState = {
  projectId: "" as string,
  projectGeneration: 0,
  drafts: new Map<string, { value: string }>(),
  conflictView: null as string | null,
  renamingSectionId: null as SectionId | null,
  sectionRenameDrafts: new Map<SectionId, string>(),
  confirmingDeleteSectionId: null as SectionId | null,
  addSectionOpen: false,
  addSectionDraft: "",
  cardFieldsPanelOpen: false,
  busy: false,
  latestBoardElement: null as HTMLElement | null,
  rerenderLatest: null as (() => void) | null,
};

/** Resets module-scoped board UI drafts and in-flight state on authority/session shifts. */
export function resetBoardViewState(): void {
  boardViewState.projectId = "";
  boardViewState.projectGeneration += 1;
  boardViewState.drafts = new Map();
  boardViewState.conflictView = null;
  boardViewState.renamingSectionId = null;
  boardViewState.sectionRenameDrafts = new Map();
  boardViewState.confirmingDeleteSectionId = null;
  boardViewState.addSectionOpen = false;
  boardViewState.addSectionDraft = "";
  boardViewState.cardFieldsPanelOpen = false;
  boardViewState.busy = false;
  boardViewState.latestBoardElement = null;
  boardViewState.rerenderLatest = null;
}

function getBoardState(
  projectId: string,
  canWrite: boolean,
  sections: readonly ProjectSectionDto[],
) {
  if (!canWrite || boardViewState.projectId !== projectId) {
    boardViewState.projectId = projectId;
    boardViewState.projectGeneration += 1;
    boardViewState.drafts = new Map();
    boardViewState.conflictView = null;
    boardViewState.renamingSectionId = null;
    boardViewState.sectionRenameDrafts = new Map();
    boardViewState.confirmingDeleteSectionId = null;
    boardViewState.addSectionOpen = false;
    boardViewState.addSectionDraft = "";
    boardViewState.cardFieldsPanelOpen = false;
    boardViewState.busy = false;
  }
  const sectionIds = new Set(sections.map((s) => s.id));
  if (
    boardViewState.renamingSectionId &&
    !sectionIds.has(boardViewState.renamingSectionId)
  ) {
    boardViewState.renamingSectionId = null;
  }
  if (
    boardViewState.confirmingDeleteSectionId &&
    !sectionIds.has(boardViewState.confirmingDeleteSectionId)
  ) {
    boardViewState.confirmingDeleteSectionId = null;
  }
  for (const id of [...boardViewState.sectionRenameDrafts.keys()]) {
    if (!sectionIds.has(id)) {
      boardViewState.sectionRenameDrafts.delete(id);
    }
  }
  return boardViewState;
}

// One render owns the live layout and drag state. Project drafts survive redraws.
export function createBoardContext(opts: BoardViewOptions) {
  const { project, i18n } = opts;
  const { t, formatTaskCount } = i18n;
  const todayIso = opts.asOfDate && isValidIsoDate(opts.asOfDate)
    ? opts.asOfDate : resolveWorkspaceTodayIso(opts.workspaceTimezone);
  const canWrite = canWriteProject(project);
  const sectionsBlocked = Boolean(opts.sectionsLoadError);
  const sections = [...(opts.sections ?? [])].sort(compareSections);
  const stages = statusChoices(project.statuses);
  const activeCustomFields = (opts.customFields ?? []).filter(
    f => f.deletedAt === null && f.projectId === project.id && f.id !== project.statusFieldId,
  );
  const groupableCustomFields = boardFields(project, activeCustomFields);
  const grouping = resolveBoardGrouping(project, groupableCustomFields, sections.length > 0, opts.layout);
  const activeGroupBy = grouping.axis;
  const rowGroup = resolveBoardGrouping(project, groupableCustomFields, false, {
    groupBy: opts.layout?.subGroupBy ?? "none", groupByFieldId: opts.layout?.subGroupByFieldId ?? null,
  });
  const sameAxis = (axis: string, id: CustomFieldId | null) =>
    axis === view.grouping.axis && (axis !== "custom_field" || id === view.grouping.fieldId);
  const activeCardFields: CustomFieldId[] = (opts.layout?.boardCardFields ?? []).filter(
    (id) => activeCustomFields.some((f) => f.id === id),
  );
  const view = {
    sections, grouping, activeCardFields,
    activeSubGroupBy: "none" as ProjectViewSubGroupBy,
    rowFieldId: null as CustomFieldId | null,
    missingRow: false,
    activeShowEmptyGroups: opts.layout?.showEmptyGroups !== false,
    drag: null as { task: TaskDto; key: string; row: Element | null; tasks: TaskDto[] } | null,
    boardEl: null as HTMLElement | null,
  };
  if (activeGroupBy !== "none" && rowGroup.axis !== "section" && rowGroup.axis !== "sourceApp" &&
      rowGroup.axis !== "sourceType" && rowGroup.axis !== "sourcePurpose" && !sameAxis(rowGroup.axis, rowGroup.fieldId)) {
    view.activeSubGroupBy = rowGroup.axis;
    view.rowFieldId = rowGroup.axis === "none" ? null : rowGroup.fieldId;
    view.missingRow = rowGroup.unavailable && rowGroup.axis !== "none";
  }
  const displayAxis = () => {
    if (view.grouping.unavailable) return "none";
    switch (view.grouping.axis) {
      case "sourceApp": case "sourceType": case "sourcePurpose": case "assignee": case "due": case "completion": case "none": return view.grouping.axis;
      default: return null;
    }
  };
  const supportsSubgroups = () => !view.grouping.unavailable && view.grouping.axis !== "none";
  const fieldForColumn = () => groupableCustomFields.find(field => field.id === view.grouping.fieldId);
  const filtered = opts.filters !== undefined && hasActiveTaskFilters(opts.filters);
  const { boardTasks, children } = boardCards(
    opts.tasks, opts.parents, filtered && !!opts.filters?.includeSubtasks,
  );
  // Hidden siblings cannot be used as reliable reorder neighbors.
  const canMove = canWrite && !filtered && !activeGroupBy.startsWith("source");
  const conflictText = el("span", { text: t("board.conflict") });
  const conflict = el(
    "div",
    {
      cls: "prood-auth-feedback",
      attrs: { role: "alert", "data-board-conflict": true },
    },
    conflictText,
  );
  const error = el("p", {
    cls: "prood-auth-feedback",
    attrs: { role: "alert", "data-board-error": true },
    text: opts.createError ?? "",
  });
  error.hidden = !opts.createError;
  const boardState = getBoardState(project.id, canWrite, view.sections);
  const completion = projectCompletion(undefined, opts.feedback, opts.filters?.completion === "incomplete");
  const expectedProjectGen = boardState.projectGeneration;
  const isCurrentBoardProject = (): boolean =>
    boardViewState.projectId === project.id &&
    boardViewState.projectGeneration === expectedProjectGen;
  const quickDrafts = boardState.drafts;
  const viewKey = opts.viewKey ?? "";
  if (boardState.conflictView !== viewKey) boardState.conflictView = null;
  function setConflict(visible: boolean): void {
    const live = boardState.latestBoardElement;
    if (live && live !== view.boardEl && live.dataset.boardView !== viewKey) return;
    boardState.conflictView = visible ? viewKey : null;
    const banner = live?.querySelector<HTMLElement>("[data-board-conflict]") ?? conflict;
    banner.hidden = !visible;
  }
  conflict.hidden = boardState.conflictView === null;

  const columnsWrap = el("div", { cls: "prood-board-columns" });

  const destinations = new Map<string, string>();
  const moveMenus = new WeakMap<HTMLElement, () => void>();
  const links = opts.placements ?? [];
  // A cold member cache must not leave IDs on a saved board. Patch only the
  // label nodes so a response cannot replace an editor or move keyboard focus.
  const memberLabels = new Map<HTMLElement, { id: string; prefix: string; suffix?: string }>();
  const groupSelect = el("select", {
    disabled: !!opts.layoutLocked,
    cls: "prood-select prood-select-compact",
    attrs: { "data-board-group-by": true, "aria-label": t("board.groupByLabel") },
  });

  return {
    opts, project, i18n, t, formatTaskCount, todayIso, canWrite, sectionsBlocked, stages,
    activeCustomFields, groupableCustomFields, view, displayAxis, supportsSubgroups, fieldForColumn,
    sameAxis, filtered, boardTasks, children, canMove, conflict, error, boardState, completion,
    isCurrentBoardProject, quickDrafts, viewKey, setConflict, columnsWrap, destinations, moveMenus,
    links, memberLabels, groupSelect,
  };
}

export type BoardContext = ReturnType<typeof createBoardContext>;
