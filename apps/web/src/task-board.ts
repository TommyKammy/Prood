import { columnInitial, columnMove, type BoardInitial } from "./workspace/board-columns.js";
import { boardFields, boardLayoutGroup, resolveBoardGrouping } from "./workspace/board-grouping.js";
import { singleSelect, statusChoices } from "./single-select.js";
import type {
  CustomFieldDefinitionDto,
  ProjectDto,
  ProjectSectionDto,
  ProjectViewLayoutDto,
  TaskDto,
  TaskPlacementDto,
} from "@prood/contracts";
import {
  formatCustomFieldNumber,
  isValidIsoDate,
  type CustomFieldId,
  type ProjectViewSubGroupBy,
  type SectionId,
  type StatusId,
  type TaskPublicId,
} from "@prood/domain";
import { createTask, type TaskFilterState } from "./api.js";
import { createCopyControl } from "./clipboard.js";
import { el } from "./dom.js";
import { appendInlineAssigneeSelectOptions } from "./assignee-options.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import { completionControl, completionMark, completionSummary, projectCompletion } from "./task-completion.js";
import { canWriteProject } from "./project-permissions.js";
import { holdRender } from "./render-session.js";
import { isImeComposing } from "./ime.js";
import {
  createProjectSection,
  deleteProjectSection,
  loadProjectMembersCached,
  peekProjectMembersCached,
  reorderTask,
  updateProjectSection,
  updateTask,
} from "./task-api.js";
import {
  groupDisplayItems,
  groupTasksForView,
  normalizeViewLayout,
  resolveWorkspaceTodayIso,
  subGroupTasksForView,
} from "./workspace/task-view-model.js";
import { makeSvgIcon, milestoneBadge, renderTaskProgressBar } from "./task-list/state.js";
import {
  renderActiveFilterChips,
  renderFilterBar,
  renderQuickFilterPills,
} from "./task-list/filters.js";
import { hasActiveTaskFilters } from "./workspace/routing.js";

export interface BoardViewOptions {
  manageStatuses?: import("./status-editor.js").StatusManager;
  viewKey?: string;
  feedback?: import("./completion-feedback.js").CompletionFeedback;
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

export interface BoardColumn {
  statusId: StatusId | null;
  tasks: TaskDto[];
}

export interface BoardNeighbors {
  beforeTaskId: TaskPublicId | null;
  afterTaskId: TaskPublicId | null;
}

function compareBoardTasks(a: TaskDto, b: TaskDto): number {
  if (a.sortOrder !== b.sortOrder) {
    return a.sortOrder < b.sortOrder ? -1 : 1;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Groups tasks into position-ordered status columns plus an optional no-status column. */
export function groupBoardColumns(
  project: ProjectDto,
  tasks: readonly TaskDto[],
): BoardColumn[] {
  const statusIds = new Set<string>(project.statuses.map((status) => status.id));
  const sorted = [...tasks].sort(compareBoardTasks);
  const columns: BoardColumn[] = [...project.statuses]
    .sort((a, b) => a.position - b.position)
    .map((status) => ({
      statusId: status.id,
      tasks: sorted.filter((task) => task.statusId === status.id),
    }));
  const orphaned = sorted.filter(
    (task) => task.statusId === null || !statusIds.has(task.statusId),
  );
  if (orphaned.length > 0) {
    columns.push({ statusId: null, tasks: orphaned });
  }
  return columns;
}

/**
 * Computes the reorder neighbors for an accessible up/down move inside one
 * column. `beforeTaskId` is the preceding sibling and `afterTaskId` the
 * following sibling in shared `sort_order` space.
 */
export function computeBoardReorder(
  columnTasks: readonly TaskDto[],
  taskId: TaskPublicId,
  direction: "up" | "down",
): BoardNeighbors | null {
  const index = columnTasks.findIndex((task) => task.id === taskId);
  if (index < 0) return null;
  if (direction === "up") {
    if (index === 0) return null;
    return {
      beforeTaskId: index > 1 ? columnTasks[index - 2]!.id : null,
      afterTaskId: columnTasks[index - 1]!.id,
    };
  }
  if (index >= columnTasks.length - 1) return null;
  return {
    beforeTaskId: columnTasks[index + 1]!.id,
    afterTaskId:
      index + 2 < columnTasks.length ? columnTasks[index + 2]!.id : null,
  };
}

/**
 * Computes insertion neighbors for a drop onto a target card (before/after) or
 * the end of a column. The dragged task is removed from the sibling list first
 * so same-column moves use the post-removal index.
 */
export function computeBoardDropNeighbors(
  columnTasks: readonly TaskDto[],
  draggedTaskId: TaskPublicId,
  targetTaskId: TaskPublicId | null,
  position: "before" | "after" | "end",
): BoardNeighbors | null {
  const siblings = columnTasks.filter((task) => task.id !== draggedTaskId);
  let insertAt = siblings.length;
  if (position !== "end") {
    const targetIndex = siblings.findIndex((task) => task.id === targetTaskId);
    if (targetIndex < 0) return null;
    insertAt = position === "before" ? targetIndex : targetIndex + 1;
  }
  return {
    beforeTaskId: insertAt > 0 ? siblings[insertAt - 1]!.id : null,
    afterTaskId: insertAt < siblings.length ? siblings[insertAt]!.id : null,
  };
}

function approvalBadge(
  task: TaskDto,
  t: I18nInstance["t"],
): HTMLElement | null {
  const status = task.approvalStatus;
  if (!status || status === "cancelled") return null;
  const key =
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

/** Keep the project hierarchy while exposing only the children that matched. */
function boardCards(opts: BoardViewOptions, filtered: boolean) {
  const roots = new Map<TaskPublicId, TaskDto>();
  const children = new Map<TaskPublicId, TaskDto[]>();
  for (const task of opts.tasks) {
    if (!task.parentTaskId) roots.set(task.id, task);
  }
  if (filtered && opts.filters?.includeSubtasks) {
    const byId = new Map((opts.parents ?? []).map((task) => [task.id, task]));
    for (const task of opts.tasks) byId.set(task.id, task);
    for (const task of opts.tasks) {
      if (!task.parentTaskId) continue;
      let root = task;
      const seen = new Set<TaskPublicId>();
      while (root.parentTaskId && !seen.has(root.id)) {
        seen.add(root.id);
        const parent = byId.get(root.parentTaskId);
        if (!parent) break;
        root = parent;
      }
      // The parent may no longer be readable. Never drop the original match.
      if (root.parentTaskId) {
        roots.set(task.id, task);
        continue;
      }
      roots.set(root.id, root);
      const matches = children.get(root.id) ?? [];
      matches.push(task);
      children.set(root.id, matches);
    }
  }
  return { boardTasks: [...roots.values()].sort(compareBoardTasks), children };
}

function compareSections(a: ProjectSectionDto, b: ProjectSectionDto): number {
  if (a.sortOrder !== b.sortOrder) {
    return a.sortOrder < b.sortOrder ? -1 : 1;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export function renderBoardView(opts: BoardViewOptions): HTMLElement {
  const { project, i18n } = opts;
  const { t, formatTaskCount } = i18n;
  const todayIso = opts.asOfDate && isValidIsoDate(opts.asOfDate)
    ? opts.asOfDate : resolveWorkspaceTodayIso(opts.workspaceTimezone);
  const canWrite = canWriteProject(project);
  const sectionsBlocked = Boolean(opts.sectionsLoadError);
  let sections = [...(opts.sections ?? [])].sort(compareSections);
  const stages = statusChoices(project.statuses);
  const activeCustomFields = (opts.customFields ?? []).filter(
    f => f.deletedAt === null && f.projectId === project.id && f.id !== project.statusFieldId,
  );
  const groupableCustomFields = boardFields(project, activeCustomFields);
  let grouping = resolveBoardGrouping(project, groupableCustomFields, sections.length > 0, opts.layout);
  let activeGroupBy = grouping.axis;
  const displayAxis = () => {
    if (grouping.unavailable) return "none";
    switch (activeGroupBy) {
      case "assignee": case "due": case "completion": case "none": return activeGroupBy;
      default: return null;
    }
  };
  const supportsSubgroups = () => !grouping.unavailable && activeGroupBy !== "none";
  const fieldForColumn = () => groupableCustomFields.find(field => field.id === grouping.fieldId);
  const rowGroup = resolveBoardGrouping(project, groupableCustomFields, false, {
    groupBy: opts.layout?.subGroupBy ?? "none", groupByFieldId: opts.layout?.subGroupByFieldId ?? null,
  });
  const sameAxis = (axis: string, id: CustomFieldId | null) =>
    axis === activeGroupBy && (axis !== "custom_field" || id === grouping.fieldId);
  let cardFieldsEdited = false;
  let activeCardFields: CustomFieldId[] = (opts.layout?.boardCardFields ?? []).filter(
    (id) => activeCustomFields.some((f) => f.id === id),
  );
  // A missing column suspends the row display, but does not erase its configuration.
  let activeSubGroupBy: ProjectViewSubGroupBy = activeGroupBy !== "none" && rowGroup.axis !== "section" &&
    !sameAxis(rowGroup.axis, rowGroup.fieldId) ? rowGroup.axis : "none";
  let rowFieldId = activeSubGroupBy === "none" ? null : rowGroup.fieldId;
  let missingRow = rowGroup.unavailable && activeSubGroupBy !== "none";
  let activeShowEmptyGroups = opts.layout?.showEmptyGroups !== false;

  const filtered = opts.filters !== undefined && hasActiveTaskFilters(opts.filters);
  const { boardTasks, children } = boardCards(opts, filtered);
  // Hidden siblings cannot be used as reliable reorder neighbors.
  const canMove = canWrite && !filtered;
  // A task can occur in several rows of a multi-select field.
  let drag: { task: TaskDto; key: string; row: Element | null; tasks: TaskDto[] } | null = null;
  let boardEl: HTMLElement | null = null;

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
  const boardState = getBoardState(project.id, canWrite, sections);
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
    if (live && live !== boardEl && live.dataset.boardView !== viewKey) return;
    boardState.conflictView = visible ? viewKey : null;
    const banner = live?.querySelector<HTMLElement>("[data-board-conflict]") ?? conflict;
    banner.hidden = !visible;
  }
  conflict.hidden = boardState.conflictView === null;

  const columnsWrap = el("div", { cls: "prood-board-columns" });

  const applyTask = (task: TaskDto) => {
    if (task.parentTaskId !== null) return;
    const index = boardTasks.findIndex((item) => item.id === task.id);
    if (index >= 0) boardTasks[index] = task;
    else boardTasks.push(task);
    boardTasks.sort(compareBoardTasks);
  };

  const showError = (message: string) => {
    error.textContent = message;
    error.hidden = false;
    if (!isCurrentBoardProject()) return;
    const liveBoard = boardState.latestBoardElement;
    if (liveBoard && liveBoard !== boardEl) {
      const liveError = liveBoard.querySelector<HTMLElement>("[data-board-error]");
      if (liveError) {
        liveError.textContent = message;
        liveError.hidden = false;
      }
    }
  };

  async function runMutation(
    action: () => Promise<
      | { ok: true; data: { task: TaskDto } }
      | { ok: false; code: string; messageKey: string; currentVersion?: number }
    >,
    independent = false,
  ): Promise<void> {
    if (boardState.busy || !canWrite) return;
    if (!independent) boardState.busy = true;
    try {
      const res = await action();
      if (!isCurrentBoardProject()) return;
      if (res.ok) {
        error.hidden = true;
        setConflict(false);
        applyTask(res.data.task);
        renderColumns();
        opts.onRefresh();
      } else if (res.code === "VERSION_CONFLICT") {
        // A concurrent change can remove the card from this filter or change
        // its parent. Only the filtered project snapshot can rebuild the board.
        setConflict(true);
        opts.onRefresh();
      } else {
        showError(t("error.generic"));
      }
    } finally {
      if (!independent && isCurrentBoardProject()) {
        boardState.busy = false;
      }
    }
  }

  async function runSectionAction<T>(
    action: () => Promise<
      | { ok: true; data: T }
      | { ok: false; code: string; messageKey: string }
    >,
    onSuccess: (data: T) => void,
  ): Promise<void> {
    if (boardState.busy || !canWrite) return;
    boardState.busy = true;
    try {
      const res = await action();
      if (!isCurrentBoardProject()) return;
      if (res.ok) {
        error.hidden = true;
        setConflict(false);
        onSuccess(res.data);
        renderColumns();
        if (boardState.rerenderLatest && boardState.rerenderLatest !== renderColumns) {
          boardState.rerenderLatest();
        }
        opts.onRefresh();
      } else if (res.code === "VERSION_CONFLICT") {
        setConflict(true);
      } else {
        const msg = t((res.messageKey as MessageKey | undefined) ?? "error.generic");
        showError(msg === res.messageKey ? t("error.generic") : msg);
      }
    } finally {
      if (isCurrentBoardProject()) {
        boardState.busy = false;
      }
    }
  }

  function statusColumnTasksFor(statusId: StatusId | null): TaskDto[] {
    const statusIds = new Set<string>(project.statuses.map((s) => s.id));
    return boardTasks
      .filter((task) =>
        statusId === null
          ? task.statusId === null || !statusIds.has(task.statusId)
          : task.statusId === statusId,
      )
      .sort(compareBoardTasks);
  }

  function sectionColumnTasksFor(sectionId: SectionId | null): TaskDto[] {
    const sectionIds = new Set<string>(sections.map((s) => s.id));
    return boardTasks
      .filter((task) =>
        sectionId === null
          ? task.sectionId === null || !sectionIds.has(task.sectionId)
          : task.sectionId === sectionId,
      )
      .sort(compareBoardTasks);
  }

  function moveWithinColumn(
    task: TaskDto,
    direction: "up" | "down",
    groupSectionId: SectionId | null,
    scopeTasks?: readonly TaskDto[],
  ): void {
    if (!canMove || (activeGroupBy === "section" && sectionsBlocked)) return;
    const colTasks =
      scopeTasks ??
      (activeGroupBy === "section"
        ? sectionColumnTasksFor(groupSectionId)
        : statusColumnTasksFor(task.statusId));
    const neighbors = computeBoardReorder(colTasks, task.id, direction);
    if (!neighbors) return;
    void runMutation(() =>
      reorderTask(task.id, {
        beforeTaskId: neighbors.beforeTaskId,
        afterTaskId: neighbors.afterTaskId,
        ...(activeGroupBy === "section"
          ? { sectionId: groupSectionId }
          : {}),
      }),
    );
  }

  function moveToStatus(
    task: TaskDto,
    statusId: StatusId | null,
    dropIndex: BoardNeighbors | null,
  ): void {
    void runMutation(async () => {
      const patched = await updateTask(task.id, {
        statusId,
        expectedVersion: task.version,
      });
      if (!patched.ok) return patched;
      applyTask(patched.data.task);
      if (
        !dropIndex ||
        (dropIndex.beforeTaskId === null && dropIndex.afterTaskId === null)
      ) {
        return patched;
      }
      const reordered = await reorderTask(task.id, dropIndex);
      if (!reordered.ok && isCurrentBoardProject()) {
        renderColumns();
        opts.onRefresh();
      }
      return reordered;
    });
  }

  function moveToSection(
    task: TaskDto,
    sectionId: SectionId | null,
    dropIndex: BoardNeighbors | null,
  ): void {
    void runMutation(() =>
      reorderTask(task.id, {
        beforeTaskId: dropIndex?.beforeTaskId ?? null,
        afterTaskId: dropIndex?.afterTaskId ?? null,
        sectionId,
      }),
    );
  }

  function quickAddForm(
    columnKey: string,
    statusId: StatusId | null | undefined,
    sectionId: SectionId | null | undefined,
    initial?: BoardInitial,
  ): HTMLElement {
    const draftKey = JSON.stringify([viewKey, columnKey]);
    const input = el("input", {
      type: "text",
      val: quickDrafts.get(draftKey)?.value ?? "",
      cls: "prood-input prood-input-compact",
      attrs: {
        placeholder: t("sections.quickAddPlaceholder"),
        "aria-label": t("sections.quickAddPlaceholder"),
        "data-board-quick-add-input": columnKey,
      },
      on: {
        input: () => quickDrafts.set(draftKey, { value: input.value }),
      },
    });
    return el(
      "form",
      {
        cls: "prood-board-quick-add",
        attrs: { "data-board-quick-add": columnKey },
        on: {
          submit: (event) => {
            event.preventDefault();
            const title = input.value.trim();
            if (!title || boardState.busy) return;
            // Identity distinguishes a fresh draft even when its text is identical.
            const submitted = { value: input.value };
            quickDrafts.set(draftKey, submitted);
            const clearSubmitted = () => {
              if (!isCurrentBoardProject() || quickDrafts.get(draftKey) !== submitted) return;
              quickDrafts.delete(draftKey);
              const live = boardState.latestBoardElement;
              if (live?.dataset.boardView !== viewKey) return;
              for (const mounted of live.querySelectorAll<HTMLInputElement>("[data-board-quick-add-input]")) {
                if (mounted.dataset.boardQuickAddInput === columnKey) mounted.value = "";
              }
            };
            if (opts.onQuickAddTask) {
              boardState.busy = true;
              void Promise.resolve(opts.onQuickAddTask(title, statusId, sectionId, initial))
                .then((created) => {
                  if (created !== false) clearSubmitted();
                })
                .finally(() => {
                  if (isCurrentBoardProject()) {
                    boardState.busy = false;
                  }
                });
              return;
            }
            void runMutation(
              async () => {
                const res = await createTask(project.id, {
                  title,
                  ...initial,
                  ...(statusId !== undefined ? { statusId } : {}),
                  ...(sectionId !== undefined ? { sectionId } : {}),
                });
                if (res.ok) clearSubmitted();
                return res;
              },
            );
          },
        },
      },
      input,
      el("button", {
        type: "submit",
        cls: "prood-btn-secondary prood-btn-compact",
        text: t("sections.quickAddSubmit"),
      }),
    );
  }

  const openPopovers = new Set<HTMLElement>();
  let releasePopoverHold: (() => void) | null = null;
  function bindBoardPopover(
    trigger: HTMLButtonElement,
    menu: HTMLElement,
  ): () => void {
    const startHolding = () => {
      openPopovers.add(menu);
      const holdTarget = menu.closest<HTMLElement>("[data-board-project]") ?? boardEl ?? menu;
      const release = holdRender(holdTarget, "menu");
      if (release) releasePopoverHold = release;
    };
    const stopHolding = () => {
      openPopovers.delete(menu);
      if (openPopovers.size === 0) {
        releasePopoverHold?.();
        releasePopoverHold = null;
      }
    };
    const close = () => {
      if (typeof menu.hidePopover === "function" && menu.matches(":popover-open")) {
        menu.hidePopover();
      }
      stopHolding();
    };
    const isMenuRole = menu.getAttribute("role") === "menu";
    const menuItems = () =>
      Array.from(
        menu.querySelectorAll<HTMLElement>(
          isMenuRole ? '[role="menuitem"]:not(:disabled)' : "button:not(:disabled), select:not(:disabled)",
        ),
      );
    const open = () => {
      if (typeof menu.showPopover !== "function") return;
      if (menu.matches(":popover-open")) {
        close();
        return;
      }
      const rect = trigger.getBoundingClientRect();
      menu.showPopover();
      const vw = typeof innerWidth === "number" ? innerWidth : 1024;
      const vh = typeof innerHeight === "number" ? innerHeight : 768;
      menu.style.left =
        Math.max(8, Math.min(rect.left, vw - menu.offsetWidth - 8)) + "px";
      menu.style.top =
        Math.max(8, Math.min(rect.bottom + 4, vh - menu.offsetHeight - 8)) + "px";
      trigger.setAttribute("aria-expanded", "true");
      menuItems()[0]?.focus({ preventScroll: true });
    };
    let dismissing = false;
    trigger.addEventListener("pointerdown", () => {
      dismissing = typeof menu.matches === "function" && menu.matches(":popover-open");
    });
    trigger.addEventListener("click", (event) => {
      event.stopPropagation();
      if (dismissing && event.detail) close();
      else open();
      dismissing = false;
    });
    menu.addEventListener("beforetoggle", (event) => {
      const state = (event as ToggleEvent).newState;
      const isOpen = state === "open";
      trigger.setAttribute("aria-expanded", String(isOpen));
      if (isOpen) {
        startHolding();
      } else {
        stopHolding();
      }
    });
    menu.addEventListener("click", (event) => event.stopPropagation());
    menu.addEventListener("focusout", (event) => {
      const next = (event as FocusEvent).relatedTarget;
      if (next instanceof Node && (menu.contains(next) || trigger.contains(next))) return;
      if (next && typeof menu.matches === "function" && menu.matches(":popover-open")) {
        close();
      }
    });
    menu.addEventListener("keydown", (event) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
        trigger.focus();
        return;
      }
      if (!isMenuRole) return;
      const items = menuItems();
      if (items.length === 0) return;
      const idx = items.indexOf(document.activeElement as HTMLElement);
      if (event.key === "ArrowDown") {
        event.preventDefault();
        items[(idx + 1 + items.length) % items.length]?.focus({ preventScroll: true });
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        items[(idx - 1 + items.length) % items.length]?.focus({ preventScroll: true });
      } else if (event.key === "Home") {
        event.preventDefault();
        items[0]?.focus({ preventScroll: true });
      } else if (event.key === "End") {
        event.preventDefault();
        items[items.length - 1]?.focus({ preventScroll: true });
      }
    });
    return close;
  }

  // A filtered board can contain parents displayed solely for matching children.
  // Never treat those parents as draggable search results.
  const matches = new Set(opts.tasks.map(task => task.id));
  const destinations = new Map<string, string>();
  const moveMenus = new WeakMap<HTMLElement, () => void>();
  const canChangeColumn = (task: TaskDto) => canWrite && !grouping.unavailable &&
    activeGroupBy !== "due" && activeGroupBy !== "none" &&
    !(activeGroupBy === "section" && sectionsBlocked) &&
    !(activeGroupBy === "completion" && task.approvalStatus === "pending") &&
    (!filtered || matches.has(task.id));
  const valueColumns = () => activeGroupBy === "completion" || activeGroupBy === "assignee" ||
    activeGroupBy === "custom_field" || activeSubGroupBy !== "none" || filtered;
  const draggableCard = (task: TaskDto) => canChangeColumn(task) &&
    !(filtered && (activeGroupBy === "status" || activeGroupBy === "section"));

  function changeColumn(task: TaskDto, from: string, to: string, returnFocus?: HTMLElement): void {
    if (boardState.latestBoardElement !== boardEl || !canChangeColumn(task) || !destinations.has(to) || from === to || boardState.busy) return;
    if (opts.hasUnsavedTask?.(task.id)) return showError(t("taskPane.unsavedBlocked"));
    const move = columnMove(task, activeGroupBy, from, to, fieldForColumn());
    if (move === "required") return showError(t("board.cf.requiredDropBlocked"));
    const save = move
      ? () => opts.feedback
        ? opts.feedback.move(task, move.patch, move.undo)
        : updateTask(task.id, { ...move.patch, expectedVersion: task.version })
      : activeGroupBy === "completion" && completion(task).completed !== (to === "completed")
        ? completion(task).toggle : null;
    if (!save) return;
    const sourceAxis = groupSelect.value;
    const previousAction = filtered && returnFocus ? document.querySelector("[data-completion-action]") : null;
    void runMutation(save).then(() => {
      if (!returnFocus || !isCurrentBoardProject()) return;
      // Do not steal focus if the user continued working while the save ran.
      const live = boardState.latestBoardElement;
      if (!live?.isConnected || live.dataset.boardView !== viewKey ||
          live.querySelector<HTMLSelectElement>("[data-board-group-by]")?.value !== sourceAxis ||
          (document.activeElement !== document.body && document.activeElement !== returnFocus)) return;
      const destination = live.querySelector<HTMLElement>(
        `[data-board-column="${to}"] [data-board-card-menu="${task.id}"]`);
      const undo = filtered ? document.querySelector<HTMLElement>("[data-completion-action]") : null;
      const nextAction = undo !== previousAction ? undo : null;
      (nextAction ?? destination ?? live.querySelector<HTMLElement>("[data-board-group-by]"))?.focus();
    });
  }

  function bindValueDrop(column: HTMLElement, key: string): void {
    if (!canWrite || grouping.unavailable || activeGroupBy === "due" || activeGroupBy === "none") return;
    column.addEventListener("dragover", event => {
      if (!drag || key === drag.key) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      column.classList.add("is-drop-target");
    });
    column.addEventListener("dragleave", event => {
      if (!(event.relatedTarget instanceof Node && column.contains(event.relatedTarget))) {
        column.classList.remove("is-drop-target");
      }
    });
    column.addEventListener("drop", event => {
      column.classList.remove("is-drop-target");
      if (!drag) return;
      const { task, key: from } = drag;
      drag = null;
      event.preventDefault();
      changeColumn(task, from, key);
    });
  }

  function card(
    task: TaskDto,
    columnTasks: TaskDto[],
    groupSectionId: SectionId | null,
    columnKey: string,
    rowKey?: string,
  ): HTMLElement {
    const index = columnTasks.findIndex((item) => item.id === task.id);
    const control = completion(task);
    const check = completionControl(task, control, t, "data-board-complete", canWrite ? () => {
      if (task.approvalStatus === "pending") return opts.onSelectTask(task.id);
      if (opts.hasUnsavedTask?.(task.id)) return showError(t("taskPane.unsavedBlocked"));
      void runMutation(control.toggle, true);
    } : undefined);
    const childMatches = children.get(task.id) ?? [];
    // One task can occur in multiple option columns on a multi-select board.
    const copyTarget = `prood-board-id-${task.id}` + "-" + columnKey + (rowKey ? "-" + rowKey : "");
    const isOverdueDue = !control.completed && Boolean(task.dueOn && task.dueOn < todayIso);
    const cardMenuTrigger = el("button", {
      type: "button",
      cls: "prood-icon-btn prood-board-card-menu-btn",
      attrs: {
        "data-board-card-menu": task.id,
        "aria-label": `${t("board.card.actionsMenu")} · ${task.title}`,
        title: t("board.card.actionsMenu"),
        "aria-haspopup": "true",
        "aria-expanded": "false",
      },
      text: "⋯",
    });
    const cardMenuPanel = el(
      "div",
      {
        cls: "prood-board-menu",
        attrs: {
          popover: "auto",
          role: "group",
          "data-board-card-menu-panel": task.id,
          "aria-label": t("board.card.actionsMenu"),
        },
      },
      el("span", { id: copyTarget, attrs: { hidden: true }, text: task.id }),
      createCopyControl({
        targetId: copyTarget,
        buttonText: t("action.copyId"),
        screenReaderSuffix: task.title,
        copyKind: "id",
      }),
      canMove && !displayAxis() && activeGroupBy !== "custom_field"
        ? el(
            "div",
            { cls: "prood-board-menu-actions" },
            el("div", { cls: "prood-board-menu-row" },
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                attrs: {
                  "data-board-move-up": task.id,
                  "aria-label": t("board.card.moveUp"),
                },
                disabled: index <= 0 || (activeGroupBy === "section" && sectionsBlocked),
                text: `↑ ${t("board.card.moveUp")}`,
                on: {
                  click: () => {
                    closeCardMenu();
                    moveWithinColumn(task, "up", groupSectionId, columnTasks);
                  },
                },
              }),
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                attrs: {
                  "data-board-move-down": task.id,
                  "aria-label": t("board.card.moveDown"),
                },
                disabled:
                  index < 0 ||
                  index >= columnTasks.length - 1 ||
                  (activeGroupBy === "section" && sectionsBlocked),
                text: `↓ ${t("board.card.moveDown")}`,
                on: {
                  click: () => {
                    closeCardMenu();
                    moveWithinColumn(task, "down", groupSectionId, columnTasks);
                  },
                },
              }),
            ),
            !valueColumns() && stages.length > 0 && el(
              "label",
              { cls: "prood-board-menu-field" },
              el("span", { cls: "prood-label", text: t("board.card.moveStatus") }),
              singleSelect(stages, task.statusId, {
                cls: "prood-select prood-select-compact", unset: t("taskPane.statusNone"), emptyValue: "none",
                addStatus: opts.manageStatuses && { label: t("cf.addOption"), open: () => { closeCardMenu(); opts.manageStatuses!("add"); } },
                attrs: {
                  "data-board-move-status": task.id,
                  "aria-label": t("board.card.moveStatus"),
                },
                on: {
                  change: (event) => {
                    const value = (event.target as HTMLSelectElement).value;
                    closeCardMenu();
                    moveToStatus(task, value === "none" ? null : (value as StatusId), null);
                  },
                },
              }),
            ),
            !valueColumns() && sections.length > 0
              ? el(
                  "label",
                  { cls: "prood-board-menu-field" },
                  el("span", { cls: "prood-label", text: t("board.card.moveSection") }),
                  el(
                    "select",
                    {
                      cls: "prood-select prood-select-compact",
                      disabled: sectionsBlocked,
                      attrs: {
                        "data-board-move-section": task.id,
                        "aria-label": t("board.card.moveSection"),
                      },
                      on: {
                        change: (event) => {
                          const value = (event.target as HTMLSelectElement).value;
                          closeCardMenu();
                          moveToSection(
                            task,
                            value === "none" ? null : (value as SectionId),
                            null,
                          );
                        },
                      },
                    },
                    el("option", {
                      val: "none",
                      text: opts.unsectioned?.name || t("sections.noSection"),
                      selected: task.sectionId === null,
                    }),
                    ...sections.map((sec) =>
                      el("option", {
                        val: sec.id,
                        text: sec.name,
                        selected: task.sectionId === sec.id,
                      }),
                    ),
                  ),
                )
              : null,
          )
        : null,
    );
    const closeCardMenu = bindBoardPopover(cardMenuTrigger, cardMenuPanel);
    if (valueColumns() && canChangeColumn(task)) {
      const source = activeGroupBy === "section" || activeGroupBy === "status"
        ? columnKey.slice(columnKey.indexOf(":") + 1) : columnKey;
      const move = el("select", {
        cls: "prood-select prood-select-compact",
        attrs: { "data-board-move-column": task.id, "aria-label": t("board.moveColumn") },
        on: { change: () => {
          const target = move.value;
          const keyboard = move.matches(":focus-visible");
          closeCardMenu();
          changeColumn(task, source, target, keyboard ? cardMenuTrigger : undefined);
        } },
      });
      cardMenuPanel.append(el("label", { cls: "prood-board-menu-field" }, t("board.moveColumn"), move));
      // Build choices on demand, not once per card per member.
      const fillDestinations = () => {
        move.replaceChildren(...Array.from(destinations, ([key, label]) =>
          el("option", { val: key, text: label, selected: key === source,
            disabled: columnMove(task, activeGroupBy, source, key, fieldForColumn()) === "required" })));
        move.value = source;
      };
      moveMenus.set(cardMenuPanel, fillDestinations);
      cardMenuPanel.addEventListener("beforetoggle", event => {
        if ((event as ToggleEvent).newState === "open") fillDestinations();
      });
    }

    const cardEl = el(
      "article",
      {
        cls:
          opts.selectedTaskId === task.id || childMatches.some((child) => child.id === opts.selectedTaskId)
            ? "prood-board-card is-selected"
            : "prood-board-card",
        attrs: {
          "data-board-card": task.id,
          "data-completed": String(control.completed),
          "data-task-kind": task.taskKind,
          draggable:
            draggableCard(task)
              ? "true"
              : null,
        },
      },
      el(
        "div",
        { cls: "prood-board-card-head" },
        milestoneBadge(task, t),
        task.issueKey
          ? el("code", { cls: "prood-key-badge", text: task.issueKey })
          : null,
      ),
      el(
        "div",
        { cls: "prood-card-title-line" },
        check,
        el("button", {
          cls: "prood-board-card-title",
          text: task.title,
          attrs: { "data-board-open": task.id, "aria-label": t("board.card.open", { title: task.title }) },
          on: { click: () => opts.onSelectTask(task.id) },
        }),
        cardMenuTrigger,
      ),
      !control.completed && task.progress > 0
        ? renderTaskProgressBar(task.progress, "prood-board-progress")
        : null,
      approvalBadge(task, t),
      el(
        "div",
        { cls: "prood-board-card-meta" },
        el("span", {
          text: task.assigneeDisplayName ?? task.assigneeId ?? t("taskPane.unassigned"),
        }),
        task.dueOn
          ? el("span", {
              cls: isOverdueDue
                ? "prood-board-card-due prood-due-overdue"
                : "prood-board-card-due",
              text: task.dueOn,
            })
          : null,
      ),
      childMatches.length > 0
        ? el("div", { cls: "prood-board-matches" },
            el("span", { text: t("board.matchingChildren", { count: childMatches.length }) }),
            ...childMatches.map((child) => el("button", {
              cls: "prood-board-match",
              attrs: {
                "data-board-open": child.id,
                "aria-label": t("board.card.open", { title: child.title }),
                "aria-current": child.id === opts.selectedTaskId ? "true" : null,
              },
              on: { click: () => opts.onSelectTask(child.id) },
            }, completionMark(completion(child).completed, t), child.title)),
          )
        : null,
      cardMenuPanel,
    );

    if (activeCardFields.length > 0) {
      const members = peekProjectMembersCached(project.id)?.members;
      const cfList = el("div", {
        cls: "prood-board-card-cf-list",
        attrs: { "data-testid": "board-card-cf-list" },
      });
      for (const fid of activeCardFields) {
        const def = activeCustomFields.find((f) => f.id === fid);
        if (!def) continue;
        const raw = task.customFields?.[def.id];
        let display = t("board.cf.unset");
        let isUnset = false;
        if (raw === null || raw === undefined || raw === "" || (Array.isArray(raw) && raw.length === 0)) {
          isUnset = true;
        } else if (def.fieldType === "number" && typeof raw === "number") {
          display = formatCustomFieldNumber(raw, def.unit);
        } else if (def.fieldType === "boolean" && typeof raw === "boolean") {
          display = raw ? t("board.cf.boolTrue") : t("board.cf.boolFalse");
        } else if (def.fieldType === "single_select" && typeof raw === "string") {
          display = def.options.find((o) => o.id === raw)?.label ?? raw;
        } else if (def.fieldType === "multi_select" && Array.isArray(raw)) {
          display = raw
            .map((oid) => def.options.find((o) => o.id === oid)?.label ?? oid)
            .join(", ");
        } else if (def.fieldType === "user" && typeof raw === "string") {
          display = members?.find((m) => m.userId === raw)?.displayName ?? raw;
        } else {
          display = String(raw);
        }
        const badgeText = `${def.name}: ${display}`;
        const badge = el("span", {
          cls: isUnset ? "prood-board-card-cf-badge is-unset" : "prood-board-card-cf-badge",
          attrs: { title: badgeText, "data-board-cf-badge": def.id },
          text: badgeText,
        });
        if (def.fieldType === "user" && typeof raw === "string" && raw) {
          memberLabels.set(badge, { id: raw, prefix: def.name + ": " });
        }
        cfList.append(badge);
      }
      cardEl.append(cfList);
    }

    if (canWrite) {
      const meta = cardEl.querySelector<HTMLElement>(".prood-board-card-meta")!;
      const label = t("board.editMeta");
      const edit = el("button", { cls: "prood-board-edit",
        attrs: { "data-board-edit": task.id, title: label, "aria-label": label + " · " + task.title },
      }, makeSvgIcon("M3 10 11.5 1.5l3 3L6 13l-4 1zM10 3l3 3"));
      meta.prepend(edit);
      edit.onclick = () => {
        if (boardState.busy) return;
        if (opts.hasUnsavedTask?.(task.id)) return showError(t("taskPane.unsavedBlocked"));
        const assignee = el("select", { cls: "prood-select", disabled: true,
          attrs: { "aria-label": t("filter.assignee"), "data-board-assignee": task.id } });
        appendInlineAssigneeSelectOptions(assignee, [], task.assigneeId ?? "", t);
        const due = el("input", { type: "date", cls: "prood-input", val: task.dueOn ?? "",
          attrs: { "aria-label": t("taskPane.dueOn"), "data-board-due": task.id, min: task.startOn } });
        const save = el("button", { type: "submit", cls: "prood-btn-primary prood-btn-compact",
          text: t("action.save"), attrs: { "data-board-save": true } });
        const cancel = el("button", { cls: "prood-btn-secondary prood-btn-compact", text: t("action.cancel") });
        const form = el("form", { cls: "prood-board-editor" },
          el("label", {}, t("filter.assignee"), assignee), el("label", {}, t("taskPane.dueOn"), due),
          el("div", { cls: "prood-actions" }, cancel, save));
        const draggable = cardEl.draggable;
        cardEl.draggable = false;
        meta.hidden = true;
        meta.after(form);
        const close = () => {
          form.remove();
          meta.hidden = false;
          cardEl.draggable = draggable;
          edit.focus();
        };
        cancel.onclick = close;
        form.onclick = e => e.stopPropagation();
        form.onkeydown = e => {
          e.stopPropagation();
          if (e.key === "Escape" && !save.disabled && !isImeComposing(e)) { e.preventDefault(); close(); }
        };
        due.focus();
        void loadProjectMembersCached(project.id).then(members => {
          if (!form.isConnected || save.disabled) return;
          appendInlineAssigneeSelectOptions(assignee, members, task.assigneeId ?? "", t);
          assignee.disabled = false;
        });
        form.onsubmit = event => {
          event.preventDefault();
          if (boardState.busy || save.disabled) return;
          if (opts.hasUnsavedTask?.(task.id)) return showError(t("taskPane.unsavedBlocked"));
          const assigneeId = (assignee.value || null) as TaskDto["assigneeId"];
          const dueOn = due.value || null;
          if (dueOn === task.dueOn && assigneeId === task.assigneeId) return close();
          save.disabled = cancel.disabled = due.disabled = assignee.disabled = true;
          void runMutation(() => updateTask(task.id, {
            expectedVersion: task.version,
            ...(dueOn !== task.dueOn && { dueOn }),
            ...(assigneeId !== task.assigneeId && { assigneeId }),
          })).finally(() => { save.disabled = cancel.disabled = due.disabled = assignee.disabled = false; });
        };
      };
    }
    cardEl.addEventListener("click", (event) => {
      const target = event.target as Element | null;
      if (target?.closest("button, select, input, a, [data-board-card-menu-panel]")) return;
      opts.onSelectTask(task.id);
    });
    if (draggableCard(task)) {
      // A late workspace refresh can detach the source even before dragstart.
      // Keep the same board through the native drop or cancellation.
      cardEl.addEventListener("mousedown", event => {
        if (event.button === 0 && cardEl.draggable && boardEl) holdRender(boardEl, "drag");
      });
      cardEl.addEventListener("dragstart", (event) => {
        if (boardState.busy || opts.hasUnsavedTask?.(task.id)) {
          event.preventDefault();
          if (!boardState.busy) showError(t("taskPane.unsavedBlocked"));
          return;
        }
        const key = cardEl.closest<HTMLElement>("[data-board-column]")?.dataset.boardColumn;
        if (!key) return event.preventDefault();
        if (boardEl) holdRender(boardEl, "drag");
        drag = { task, key, row: cardEl.closest("[data-board-subgroup]"), tasks: columnTasks };
        event.dataTransfer?.setData("text/plain", task.id);
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
        cardEl.classList.add("is-dragging");
      });
      cardEl.addEventListener("dragend", () => {
        drag = null;
        cardEl.classList.remove("is-dragging");
        columnsWrap.querySelectorAll(".is-drop-target").forEach(col => col.classList.remove("is-drop-target"));
      });
    }
    return cardEl;
  }

  function bindColumnDrop(
    columnEl: HTMLElement,
    columnTasks: TaskDto[],
    targetStatusId: StatusId | null,
    targetSectionId: SectionId | null,
  ): void {
    if (!canMove) return;
    columnEl.addEventListener("dragover", (event) => {
      if (!drag || (drag.key === columnEl.dataset.boardColumn && drag.row &&
          (event.target as Element).closest("[data-board-subgroup]") !== drag.row)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      columnEl.classList.add("is-drop-target");
    });
    columnEl.addEventListener("dragleave", (event) => {
      if (event.target === columnEl) {
        columnEl.classList.remove("is-drop-target");
      }
    });
    columnEl.addEventListener("drop", (event) => {
      event.preventDefault();
      columnEl.classList.remove("is-drop-target");
      if (!drag) return;
      const { task: dragged, key: from, row, tasks } = drag;
      drag = null;
      const targetCard = (event.target as Element | null)?.closest(
        "[data-board-card]",
      );
      const targetId =
        targetCard instanceof HTMLElement
          ? (targetCard.getAttribute("data-board-card") as TaskPublicId)
          : null;
      const rect = targetCard?.getBoundingClientRect();
      const position =
        targetId === null || !rect
          ? "end"
          : event.clientY < rect.top + rect.height / 2
            ? "before"
            : "after";
      const sameColumn = from === columnEl.dataset.boardColumn;
      if (opts.hasUnsavedTask?.(dragged.id)) return showError(t("taskPane.unsavedBlocked"));
      if (!sameColumn && activeSubGroupBy !== "none") {
        changeColumn(dragged, from, targetSectionId ?? targetStatusId ?? "none");
        return;
      }
      if (sameColumn && row && (event.target as Element).closest("[data-board-subgroup]") !== row) return;
      if (targetId === dragged.id) return;
      const neighbors = computeBoardDropNeighbors(
        sameColumn ? tasks : columnTasks,
        dragged.id,
        targetId,
        position,
      );
      if (!neighbors) return;

      if (activeGroupBy === "section") {
        if (
          dragged.sectionId === targetSectionId &&
          neighbors.beforeTaskId === null &&
          neighbors.afterTaskId === null
        ) {
          return;
        }
        moveToSection(dragged, targetSectionId, neighbors);
      } else if (dragged.statusId === targetStatusId) {
        if (
          neighbors.beforeTaskId === null &&
          neighbors.afterTaskId === null
        ) {
          return;
        }
        void runMutation(() => reorderTask(dragged.id, neighbors));
      } else {
        moveToStatus(dragged, targetStatusId, neighbors);
      }
    });
  }

  function populateColumnCards(
    cardsWrap: HTMLElement,
    columnKey: string,
    columnTasks: TaskDto[],
    sectionIdForCards: SectionId | null,
    visibleTaskIds: TaskPublicId[],
    linked: TaskPlacementDto[] = [],
  ): void {
    if (columnTasks.length === 0 && linked.length === 0) {
      cardsWrap.appendChild(
        el("p", { cls: "prood-count", text: t("board.empty") }),
      );
      return;
    }
    // Linked cards share dates, completion and assignees, but cannot inherit
    // a status or custom field from the project displaying the link.
    const sharedRows = activeSubGroupBy === "completion" || activeSubGroupBy === "assignee" ||
      activeSubGroupBy === "due" ? activeSubGroupBy : null;
    const subGroups = !supportsSubgroups() || missingRow ? null : sharedRows
      ? groupDisplayItems<TaskDto | TaskPlacementDto>(
          [...columnTasks, ...linked], sharedRows, project.name, i18n, false, todayIso,
          task => "taskId" in task ? task.completed : completion(task).completed,
        )
      : subGroupTasksForView(
          columnTasks,
          project,
          {
            groupBy: activeGroupBy,
            groupByFieldId: grouping.fieldId,
            subGroupBy: activeSubGroupBy,
            subGroupByFieldId: rowFieldId,
            sortBy: "manual",
            sortDir: "asc",
          },
          i18n,
          opts.asOfDate,
          opts.workspaceTimezone,
          { customFields: activeCustomFields, members: peekProjectMembersCached(project.id)?.members },
        );
    if (!subGroups) {
      for (const task of columnTasks) {
        visibleTaskIds.push(task.id, ...(children.get(task.id) ?? []).map((child) => child.id));
        cardsWrap.appendChild(card(task, columnTasks, sectionIdForCards, columnKey));
      }
      cardsWrap.append(...linked.map(linkedCard));
      return;
    }
    for (const sub of subGroups) {
      const subWrap = el(
        "div",
        {
          cls: "prood-board-subgroup",
          attrs: { "data-board-subgroup": `${columnKey}:${sub.key}` },
        },
        el("h3", {
          cls: "prood-board-subgroup-title",
          attrs: { "data-choice-color": activeSubGroupBy === "status" ? stages.find(s => s.id === sub.key)?.color : undefined },
          text: `${sub.label} (${formatTaskCount(sub.tasks.length)})`,
        }),
      );
      const rowField = groupableCustomFields.find(field => field.id === rowFieldId);
      if (rowField?.fieldType === "user" && sub.key !== "cf:__unset__") {
        memberLabels.set(subWrap.querySelector("h3")!, {
          id: sub.key.slice(3), prefix: "", suffix: " (" + formatTaskCount(sub.tasks.length) + ")",
        });
      }
      const rowTasks = sub.tasks.filter((task): task is TaskDto => !("taskId" in task));
      for (const task of rowTasks) {
        visibleTaskIds.push(task.id, ...(children.get(task.id) ?? []).map((child) => child.id));
        subWrap.appendChild(card(task, rowTasks, sectionIdForCards, columnKey, sub.key));
      }
      for (const item of sub.tasks) if ("taskId" in item) subWrap.append(linkedCard(item));
      cardsWrap.appendChild(subWrap);
    }
    if (!sharedRows) cardsWrap.append(...linked.map(linkedCard));
  }

  const links = opts.placements ?? [];
  // A cold member cache must not leave IDs on a saved board. Patch only the
  // label nodes so a response cannot replace an editor or move keyboard focus.
  const memberLabels = new Map<HTMLElement, { id: string; prefix: string; suffix?: string }>();
  let columnsGeneration = 0;
  function resolveMemberLabels(): void {
    const generation = ++columnsGeneration;
    const field = fieldForColumn();
    const people = !grouping.unavailable && (activeGroupBy === "assignee" || field?.fieldType === "user");
    if (!people && !memberLabels.size) return;
    const labels = [...memberLabels];
    void loadProjectMembersCached(project.id).then(members => {
      if (!isCurrentBoardProject() || !boardEl?.isConnected || generation !== columnsGeneration) return;
      // Add empty destinations without replacing an active input or its draft.
      if (people && canWrite) {
        for (const member of members) {
          const key = field ? "cf:" + member.userId : member.userId;
          const present = destinations.has(key);
          destinations.set(key, member.displayName);
          if (present || !activeShowEmptyGroups) continue;
          const initial = columnInitial(activeGroupBy, key, field);
          if (!initial) continue;
          const column = el("section", { cls: "prood-board-column", attrs: { "data-board-column": key } },
            el("header", { cls: "prood-board-column-head" },
              el("h2", { cls: "prood-view-subtitle", text: member.displayName }),
              el("span", { cls: "prood-badge", text: formatTaskCount(0) })),
            el("div", { cls: "prood-board-cards" }, el("p", { cls: "prood-count", text: t("board.empty") })),
            quickAddForm((field?.id ?? activeGroupBy) + ":" + key, undefined, undefined, initial));
          bindValueDrop(column, key);
          columnsWrap.append(column);
        }
        // The menu may already be open when a cold member lookup finishes.
        for (const menu of openPopovers) moveMenus.get(menu)?.();
      }
      const names = new Map<string, string>(members.map(m => [m.userId, m.displayName]));
      for (const [node, { id, prefix, suffix }] of labels) {
        const name = names.get(id);
        if (!name || !node.isConnected) continue;
        node.textContent = prefix + name + (suffix ?? "");
        if (prefix) node.title = node.textContent;
      }
    });
  }
  function linkedCard(item: TaskPlacementDto) {
    return el("button", { type: "button", cls: "prood-board-card prood-linked-card",
      attrs: { "data-placement": item.taskId }, on: { click: () => opts.onSelectTask?.(item.taskId) } },
      el("strong", {}, completionMark(item.completed, t), item.title),
      el("small", { text: [item.sourceProjectName, item.assigneeDisplayName, item.dueOn,
        t(item.completed ? "dashboard.completion.completed" : "dashboard.completion.open")].filter(Boolean).join(" · ") }));
  }

  function renderColumns(): void {
    drag = null;
    memberLabels.clear();
    destinations.clear();
    const next: HTMLElement[] = [];
    const visibleTaskIds: TaskPublicId[] = [];

    const axis = displayAxis();
    if (axis) {
      const groups = groupDisplayItems<TaskDto | TaskPlacementDto>(
        [...boardTasks, ...links], axis, project.name, i18n, activeShowEmptyGroups, todayIso,
        task => "taskId" in task ? task.completed : completion(task).completed,
      );
      if (axis === "completion") {
        destinations.set("incomplete", t("filter.completionIncomplete"));
        destinations.set("completed", t("filter.completionCompleted"));
      }
      if (axis === "assignee" && !groups.some(g => g.key === "unassigned")) {
        groups.push({ key: "unassigned", label: t("taskPane.unassigned"), tasks: [] });
      }
      for (const group of groups) {
        destinations.set(group.key, group.label);
        if (!activeShowEmptyGroups && !group.tasks.length) continue;
        const cards = el("div", { cls: "prood-board-cards" });
        const tasks = group.tasks.filter((item): item is TaskDto => !("taskId" in item));
        const linked = group.tasks.filter((item): item is TaskPlacementDto => "taskId" in item);
        populateColumnCards(cards, group.key, tasks, null, visibleTaskIds, linked);
        const initial = columnInitial(axis, group.key);
        const column = el("section", { cls: "prood-board-column", attrs: { "data-board-column": group.key } },
          el("header", { cls: "prood-board-column-head" },
            el("h2", { cls: "prood-view-subtitle", text: group.label }),
            el("span", { cls: "prood-badge", text: formatTaskCount(group.tasks.length) })), cards,
          canWrite && initial ? quickAddForm(axis + ":" + group.key, undefined, undefined, initial) : null);
        bindValueDrop(column, group.key);
        next.push(column);
      }
    } else if (activeGroupBy === "custom_field" && grouping.fieldId) {
      const def = groupableCustomFields.find((f) => f.id === grouping.fieldId);
      const members = peekProjectMembersCached(project.id)?.members;
      if (def) {
        const groups = groupTasksForView(
          boardTasks,
          project,
          sections,
          normalizeViewLayout(
            {
              ...(opts.layout ?? {}),
              groupBy: "custom_field",
              groupByFieldId: def.id,
              sortBy: "manual",
              sortDir: "asc",
              showEmptyGroups: true,
            },
            "section",
          ),
          i18n,
          opts.asOfDate,
          opts.workspaceTimezone,
          opts.unsectioned,
          { customFields: activeCustomFields, members },
        );
        for (const group of groups) {
          destinations.set(group.key, group.label);
          const isFallbackCol = group.key === "cf:__unset__";
          if (!activeShowEmptyGroups && !group.tasks.length && !(isFallbackCol && links.length)) continue;
          const cardsWrap = el("div", { cls: "prood-board-cards" });
          const linkedCount = isFallbackCol ? links.length : 0;
          populateColumnCards(cardsWrap, group.key, group.tasks, null, visibleTaskIds, isFallbackCol ? links : []);
          const initial = columnInitial(activeGroupBy, group.key, def);
          const heading = el("h2", { cls: "prood-view-subtitle", text: group.label });
          if (def.fieldType === "user" && !isFallbackCol) {
            memberLabels.set(heading, { id: group.key.slice(3), prefix: "" });
          }
          const colEl = el(
            "section",
            {
              cls: "prood-board-column",
              attrs: {
                "data-board-column": group.key,
                ...(group.optionColor ? { "data-cf-tone": group.optionColor } : {}),
              },
            },
            el(
              "header",
              { cls: "prood-board-column-head" },
              heading,
              el("span", { cls: "prood-badge", text: formatTaskCount(group.tasks.length + linkedCount) }),
            ),
            cardsWrap,
            canWrite && initial ? quickAddForm(def.id + ":" + group.key, undefined, undefined, initial) : null,
          );
          bindValueDrop(colEl, group.key);
          next.push(colEl);
        }
      }
    } else if (activeGroupBy === "section") {
      const groups = groupTasksForView(
        boardTasks,
        project,
        sections,
        normalizeViewLayout(
          {
            ...(opts.layout ?? {}),
            groupBy: "section",
            sortBy: "manual",
            sortDir: "asc",
            showEmptyGroups: activeShowEmptyGroups || links.length > 0,
          },
          "section",
        ),
        i18n,
        opts.asOfDate,
        opts.workspaceTimezone,
        opts.unsectioned,
      );
      for (const section of sections) destinations.set(section.id, section.name);
      destinations.set("none", opts.unsectioned?.name || t("sections.noSection"));
      for (const group of groups) {
        const linked = links.filter(item => (sections.some(s => s.id === item.sectionId) ? item.sectionId : null) === group.sectionId);
        if (!activeShowEmptyGroups && !group.tasks.length && !linked.length) continue;
        const sec = group.section;
        const columnTasks = group.tasks;
        const cardsWrap = el("div", { cls: "prood-board-cards" });
        populateColumnCards(
          cardsWrap,
          `section:${group.key}`,
          columnTasks,
          group.sectionId,
          visibleTaskIds,
          linked,
        );
        let headTitle: HTMLElement;
        if (canWrite && sec && boardState.renamingSectionId === sec.id) {
          const renameInput = el("input", {
            type: "text",
            val: boardState.sectionRenameDrafts.get(sec.id) ?? sec.name,
            cls: "prood-input prood-input-compact",
            attrs: {
              maxlength: "80",
              "aria-label": t("board.column.rename"),
              "data-board-rename-input": sec.id,
            },
            on: {
              input: () => {
                boardState.sectionRenameDrafts.set(sec.id, renameInput.value);
              },
              keydown: (event) => {
                const kb = event as KeyboardEvent;
                if (kb.key === "Escape" && !isImeComposing(kb)) {
                  kb.preventDefault();
                  boardState.sectionRenameDrafts.delete(sec.id);
                  boardState.renamingSectionId = null;
                  renderColumns();
                }
              },
            },
          });
          headTitle = el(
            "form",
            {
              cls: "prood-inline-form",
              attrs: { "data-board-rename-form": sec.id },
              on: {
                submit: (event) => {
                  event.preventDefault();
                  const name = renameInput.value.trim();
                  if (!name) return;
                  if (name === sec.name) {
                    boardState.sectionRenameDrafts.delete(sec.id);
                    boardState.renamingSectionId = null;
                    renderColumns();
                    return;
                  }
                  void runSectionAction(
                    () =>
                      updateProjectSection(project.id, sec.id, {
                        name,
                        expectedVersion: sec.version,
                      }),
                    (data) => {
                      boardState.sectionRenameDrafts.delete(sec.id);
                      if (boardState.renamingSectionId === sec.id) {
                        boardState.renamingSectionId = null;
                      }
                      sections = sections.map((item) =>
                        item.id === sec.id ? data.section : item,
                      );
                    },
                  );
                },
              },
            },
            renameInput,
            el("button", {
              type: "submit",
              cls: "prood-btn-primary prood-btn-compact",
              text: t("viewTabs.renameSave"),
            }),
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              text: t("action.cancel"),
              on: {
                click: () => {
                  boardState.sectionRenameDrafts.delete(sec.id);
                  boardState.renamingSectionId = null;
                  renderColumns();
                },
              },
            }),
          );
        } else {
          headTitle = el("h2", { cls: "prood-view-subtitle", text: group.label });
        }

        let secControls: HTMLElement | null = null;
        if (canWrite && !sectionsBlocked && sec && boardState.renamingSectionId !== sec.id) {
          const secMenuTrigger = el("button", {
            type: "button",
            cls: "prood-icon-btn prood-board-section-menu-btn",
            attrs: {
              "data-board-section-menu": sec.id,
              "aria-label": `${t("board.column.actionsMenu")}: ${sec.name}`,
              title: t("board.column.actionsMenu"),
              "aria-haspopup": "menu",
              "aria-expanded": "false",
            },
            text: "⋯",
          });
          const secMenuPanel = el(
            "div",
            {
              cls: "prood-board-menu",
              attrs: {
                popover: "auto",
                role: "menu",
                "data-board-section-menu-panel": sec.id,
                "aria-label": `${t("board.column.actionsMenu")}: ${sec.name}`,
              },
            },
            el("button", {
              type: "button",
              cls: "prood-popover-item",
              attrs: {
                role: "menuitem",
                "data-board-rename-section": sec.id,
                "aria-label": `${t("board.column.rename")}: ${sec.name}`,
              },
              text: t("board.column.rename"),
              on: {
                click: () => {
                  closeSecMenu();
                  boardState.renamingSectionId = sec.id;
                  boardState.confirmingDeleteSectionId = null;
                  renderColumns();
                },
              },
            }),
            el("hr"),
            el("button", {
              type: "button",
              cls: "prood-popover-item is-danger",
              attrs: {
                role: "menuitem",
                "data-board-delete-section": sec.id,
                "aria-label": `${t("board.column.delete")}: ${sec.name}`,
              },
              text: t("board.column.delete"),
              on: {
                click: () => {
                  closeSecMenu();
                  boardState.confirmingDeleteSectionId = sec.id;
                  renderColumns();
                  boardEl?.querySelector<HTMLButtonElement>(
                    `[data-board-cancel-delete-section="${sec.id}"]`,
                  )?.focus({ preventScroll: true });
                },
              },
            }),
          );
          const closeSecMenu = bindBoardPopover(secMenuTrigger, secMenuPanel);
          secControls = el(
            "div",
            { cls: "prood-board-section-actions" },
            secMenuTrigger,
            secMenuPanel,
          );
        }

        const deleteConfirmBox =
          canWrite && !sectionsBlocked && sec && boardState.confirmingDeleteSectionId === sec.id
            ? el(
                "div",
                {
                  cls: "prood-board-delete-confirm",
                  attrs: {
                    role: "alertdialog",
                    "aria-labelledby": `prood-board-del-${sec.id}`,
                    "data-board-delete-confirm-box": sec.id,
                  },
                },
                el("p", {
                  id: `prood-board-del-${sec.id}`,
                  cls: "prood-board-delete-confirm-text",
                  text: filtered
                    ? t("board.column.deleteImpactFiltered", { name: sec.name })
                    : t("board.column.deleteImpact", {
                        name: sec.name,
                        count: (() => {
                          const byId = new Map(opts.tasks.map((item) => [item.id, item]));
                          for (const item of boardTasks) byId.set(item.id, item);
                          let count = 0;
                          for (const item of byId.values()) {
                            if (
                              item.sectionId === sec.id &&
                              (item.projectId === project.id || item.projectId === null)
                            ) {
                              count += 1;
                            }
                          }
                          return count;
                        })(),
                      }),
                }),
                el(
                  "div",
                  { cls: "prood-board-delete-confirm-actions" },
                  el("button", {
                    type: "button",
                    cls: "prood-btn-danger prood-btn-compact",
                    attrs: { "data-board-confirm-delete-section": sec.id },
                    text: t("sections.confirmDelete"),
                    on: {
                      click: () => {
                        boardState.confirmingDeleteSectionId = null;
                        void runSectionAction(
                          () =>
                            deleteProjectSection(project.id, sec.id, {
                              expectedVersion: sec.version,
                            }),
                          () => {
                            sections = sections.filter(
                              (item) => item.id !== sec.id,
                            );
                          },
                        );
                      },
                    },
                  }),
                  el("button", {
                    type: "button",
                    cls: "prood-btn-secondary prood-btn-compact",
                    attrs: { "data-board-cancel-delete-section": sec.id },
                    text: t("action.cancel"),
                    on: {
                      click: () => {
                        boardState.confirmingDeleteSectionId = null;
                        renderColumns();
                        boardEl?.querySelector<HTMLButtonElement>(
                          `[data-board-section-menu="${sec.id}"]`,
                        )?.focus({ preventScroll: true });
                      },
                    },
                  }),
                ),
              )
            : null;

        const columnEl = el(
          "section",
          {
            cls: "prood-board-column",
            attrs: { "data-board-column": group.sectionId ?? "none" },
          },
          el(
            "header",
            { cls: "prood-board-column-head" },
            headTitle,
            el("span", {
              cls: "prood-badge",
              text: formatTaskCount(columnTasks.length + linked.length),
            }),
            secControls,
          ),
          deleteConfirmBox,
          cardsWrap,
          canWrite && !sectionsBlocked
            ? quickAddForm(group.key, undefined, group.sectionId)
            : null,
        );
        if (!sectionsBlocked) {
          bindColumnDrop(columnEl, columnTasks, null, group.sectionId);
        }
        next.push(columnEl);
      }

      if (canWrite && !sectionsBlocked) {
        const addCol = el("div", { cls: "prood-board-add-section" });
        if (!boardState.addSectionOpen) {
          addCol.appendChild(
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              attrs: { "data-board-add-section": true },
              text: t("board.column.add"),
              on: {
                click: () => {
                  boardState.addSectionOpen = true;
                  renderColumns();
                },
              },
            }),
          );
        } else {
          const addInput = el("input", {
            type: "text",
            val: boardState.addSectionDraft,
            cls: "prood-input prood-input-compact",
            attrs: {
              maxlength: "80",
              placeholder: t("sections.namePlaceholder"),
              "aria-label": t("sections.namePlaceholder"),
              "data-board-add-section-input": true,
            },
            on: {
              input: () => {
                boardState.addSectionDraft = addInput.value;
              },
              keydown: (event) => {
                const kb = event as KeyboardEvent;
                if (kb.key === "Escape" && !isImeComposing(kb)) {
                  kb.preventDefault();
                  boardState.addSectionDraft = "";
                  boardState.addSectionOpen = false;
                  renderColumns();
                }
              },
            },
          });
          addCol.appendChild(
            el(
              "form",
              {
                cls: "prood-inline-form",
                attrs: { "data-board-add-section-form": true },
                on: {
                  submit: (event) => {
                    event.preventDefault();
                    const name = addInput.value.trim();
                    if (!name) return;
                    void runSectionAction(
                      () => createProjectSection(project.id, { name }),
                      (data) => {
                        boardState.addSectionDraft = "";
                        boardState.addSectionOpen = false;
                        sections = [...sections, data.section].sort(
                          compareSections,
                        );
                      },
                    );
                  },
                },
              },
              addInput,
              el("button", {
                type: "submit",
                cls: "prood-btn-primary prood-btn-compact",
                text: t("sections.create"),
              }),
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                text: t("action.cancel"),
                on: {
                  click: () => {
                    boardState.addSectionDraft = "";
                    boardState.addSectionOpen = false;
                    renderColumns();
                  },
                },
              }),
            ),
          );
        }
        next.push(addCol);
      }
    } else {
      for (const status of project.statuses) destinations.set(status.id, status.name);
      destinations.set("none", t("board.column.noStatus"));
      const columns = groupBoardColumns(project, boardTasks);
      const filteredColumns = activeShowEmptyGroups
        ? columns
        : columns.filter((col) => col.tasks.length > 0);
      for (const column of filteredColumns) {
        const columnTasks = column.tasks;
        const stage = stages.find(item => item.id === column.statusId);
        const statusName = stage?.label ?? t("board.column.noStatus");
        const cardsWrap = el("div", { cls: "prood-board-cards" });
        const columnKey = `status:${column.statusId ?? "none"}`;
        populateColumnCards(
          cardsWrap,
          columnKey,
          columnTasks,
          null,
          visibleTaskIds,
        );
        const columnEl = el(
          "section",
          {
            cls: "prood-board-column",
            attrs: { "data-board-column": column.statusId ?? "none" },
          },
          el(
            "header",
            { cls: "prood-board-column-head" },
            el("h2", { cls: "prood-view-subtitle", text: statusName, attrs: { "data-choice-color": stage?.color } }),
            el("span", {
              cls: "prood-badge",
              text: formatTaskCount(columnTasks.length),
            }),
          ),
          cardsWrap,
          canWrite ? quickAddForm(columnKey, column.statusId, undefined) : null,
        );
        bindColumnDrop(columnEl, columnTasks, column.statusId, null);
        next.push(columnEl);
      }
    }

    if (!axis && activeGroupBy === "status" && links.length) {
      const linkedCards = el("div", { cls: "prood-board-cards" });
      populateColumnCards(linkedCards, "links", [], null, visibleTaskIds, links);
      next.push(el("section", { cls: "prood-board-column", attrs: { "data-board-links": true } },
        el("header", { cls: "prood-board-column-head" },
          el("h2", { cls: "prood-view-subtitle", text: t("placement.other") }),
          el("span", { cls: "prood-badge", text: formatTaskCount(links.length) })),
        linkedCards));
    }
    columnsWrap.replaceChildren(...next);
    resolveMemberLabels();
    if (!boardEl || boardState.latestBoardElement === boardEl) {
      opts.onVisibleTaskIdsChange?.([...new Set(visibleTaskIds)]);
    }
  }

  if (canWrite) {
    conflict.append(
      el("button", {
        cls: "prood-btn-secondary prood-btn-compact",
        attrs: { "data-board-reload": true },
        text: t("taskPane.reloadLatest"),
        on: { click: () => { setConflict(false); opts.onRefresh(); } },
      }),
    );
  }

  if (opts.loadError) {
    opts.onVisibleTaskIdsChange?.([]);
    return el(
      "section",
      { cls: "prood-panel prood-board", attrs: { "aria-label": project.name } },
      el(
        "div",
        { cls: "prood-view-header" },
        opts.projectHeader ?? el("h1", { cls: "prood-view-title", text: project.name }),
      ),
      el("p", {
        cls: "prood-auth-feedback",
        attrs: { role: "alert", "data-task-load-error": true },
        text: opts.loadError,
      }),
    );
  }

  const currentLayout = (): ProjectViewLayoutDto => ({
    ...(opts.layout ?? {}),
    ...boardLayoutGroup(grouping),
    // Preserve temporarily missing badges when only the grouping changes.
    ...(cardFieldsEdited && { boardCardFields: [...activeCardFields] }),
    ...(!grouping.unavailable && {
      subGroupBy: activeSubGroupBy === "status" && rowFieldId ? "custom_field" : activeSubGroupBy,
      subGroupByFieldId: rowFieldId,
    }),
    showEmptyGroups: activeShowEmptyGroups,
  });
  const emitBoardLayout = () => opts.onLayoutChange?.(currentLayout());
  const emitCardFields = () => {
    cardFieldsEdited = true;
    emitBoardLayout();
  };
  const syncSubGroupDisabledOptions = () => {
    for (const option of subGroupSelect.options) {
      option.disabled = option.value === "missing" ||
        (option.value !== "none" && option.value === groupSelect.value);
    }
    subGroupSelect.value = missingRow ? "missing" :
      activeSubGroupBy === "custom_field" ? "cf:" + rowFieldId : activeSubGroupBy;
    subGroupSelect.disabled = !!opts.layoutLocked || !supportsSubgroups();
  };

  const cardFieldsPanel = el("div", {
    cls: "prood-board-card-fields-panel",
    attrs: { "data-testid": "board-card-fields-panel" },
  });
  cardFieldsPanel.hidden = !boardState.cardFieldsPanelOpen;
  const cardFieldsBtn = el(
    "button",
    {
      type: "button",
      cls: "prood-list-tool",
      attrs: {
        "data-testid": "board-card-fields-btn",
        "aria-expanded": String(boardState.cardFieldsPanelOpen),
      },
      text: t("board.cardFields.button"),
      on: {
        click: () => {
          boardState.cardFieldsPanelOpen = !boardState.cardFieldsPanelOpen;
          cardFieldsPanel.hidden = !boardState.cardFieldsPanelOpen;
          cardFieldsBtn.setAttribute("aria-expanded", String(boardState.cardFieldsPanelOpen));
          if (boardState.cardFieldsPanelOpen) renderCardFieldsPanel();
        },
      },
    },
  );
  function renderCardFieldsPanel(): void {
    cardFieldsPanel.replaceChildren(
      el("strong", { cls: "prood-label", text: t("board.cardFields.heading") }),
    );
    if (activeCustomFields.length === 0) {
      cardFieldsPanel.append(el("p", { cls: "prood-muted", text: t("board.cardFields.empty") }));
      return;
    }
    const orderedIds = [
      ...activeCardFields,
      ...activeCustomFields.map((f) => f.id).filter((id) => !activeCardFields.includes(id)),
    ];
    for (const fid of orderedIds) {
      const def = activeCustomFields.find((f) => f.id === fid);
      if (!def) continue;
      const selectedIdx = activeCardFields.indexOf(fid);
      const checked = selectedIdx >= 0;
      const atLimit = !checked && activeCardFields.length >= 10;
      const cb = el("input", {
        type: "checkbox",
        checked,
        disabled: opts.layoutLocked || atLimit,
        attrs: { "data-cf-card-toggle": fid },
        on: {
          change: () => {
            if (cb.checked) {
              if (!activeCardFields.includes(fid) && activeCardFields.length < 10) {
                activeCardFields.push(fid);
              }
            } else {
              activeCardFields = activeCardFields.filter((id) => id !== fid);
            }
            emitCardFields();
            renderColumns();
            queueMicrotask(() => {
              if (cardFieldsPanel.isConnected && boardState.cardFieldsPanelOpen) {
                renderCardFieldsPanel();
              }
            });
          },
        },
      });
      const row = el(
        "div",
        { cls: "prood-board-card-field-row" },
        el("label", { cls: "prood-checkbox-row" }, cb, el("span", { text: def.name })),
        checked
          ? el(
              "span",
              { cls: "prood-row prood-row-gap-xs" },
              el("button", {
                type: "button",
                cls: "prood-icon-btn",
                disabled: opts.layoutLocked || selectedIdx === 0,
                attrs: { "data-cf-card-up": fid, "aria-label": t("board.cardFields.moveUp") },
                text: "↑",
                on: {
                  click: () => {
                    if (selectedIdx <= 0) return;
                    const tmp = activeCardFields[selectedIdx - 1]!;
                    activeCardFields[selectedIdx - 1] = fid;
                    activeCardFields[selectedIdx] = tmp;
                    emitCardFields();
                    renderCardFieldsPanel();
                    renderColumns();
                  },
                },
              }),
              el("button", {
                type: "button",
                cls: "prood-icon-btn",
                disabled: opts.layoutLocked || selectedIdx >= activeCardFields.length - 1,
                attrs: { "data-cf-card-down": fid, "aria-label": t("board.cardFields.moveDown") },
                text: "↓",
                on: {
                  click: () => {
                    if (selectedIdx < 0 || selectedIdx >= activeCardFields.length - 1) return;
                    const tmp = activeCardFields[selectedIdx + 1]!;
                    activeCardFields[selectedIdx + 1] = fid;
                    activeCardFields[selectedIdx] = tmp;
                    emitCardFields();
                    renderCardFieldsPanel();
                    renderColumns();
                  },
                },
              }),
            )
          : null,
      );
      cardFieldsPanel.append(row);
    }
  }

  const subGroupSelect = el("select", {
    cls: "prood-select prood-select-compact",
    attrs: { "data-board-subgroup-by": true, "aria-label": t("board.subGroupByLabel") },
    on: {
      change: () => {
        const value = subGroupSelect.value;
        const field = groupableCustomFields.find(f => "cf:" + f.id === value);
        const axis = field ? "custom_field" : value as ProjectViewSubGroupBy;
        const fieldId = field?.id ?? (axis === "status" ? project.statusFieldId ?? null : null);
        if (!value || value === "missing" || sameAxis(axis, fieldId)) return;
        activeSubGroupBy = axis;
        rowFieldId = fieldId;
        missingRow = false;
        hint.textContent = getHint();
        hint.hidden = !hint.textContent;
        emitBoardLayout();
        renderColumns();
      },
    },
  });

  const showEmptyColumnsCheckbox = el("input", {
    type: "checkbox",
    checked: activeShowEmptyGroups,
    disabled: !!opts.layoutLocked,
    attrs: { "data-board-show-empty-groups": true },
    on: {
      change: () => {
        activeShowEmptyGroups = showEmptyColumnsCheckbox.checked;
        emitBoardLayout();
        renderColumns();
      },
    },
  });

  const groupSelect = el("select", {
    disabled: !!opts.layoutLocked,
    cls: "prood-select prood-select-compact",
    attrs: { "data-board-group-by": true, "aria-label": t("board.groupByLabel") },
  });
  function appendAxes(select: HTMLSelectElement, rows: boolean, missing: boolean) {
    if (missing) select.append(el("option", { val: "missing", disabled: true, text: t("board.missingField") }));
    if (rows) select.append(el("option", { val: "none", text: t("list.subGroupBy.none") }));
    select.append(el("optgroup", { attrs: { label: t("board.standard") } },
      ...(["section", "completion", "assignee", "due"] as const)
        .filter(axis => !rows || axis !== "section")
        .map(axis => el("option", { val: axis, text: t(`list.groupBy.${axis}`) }))));
    if (stages.length || groupableCustomFields.length) {
      const roleLabel = t("list.groupBy.status");
      const collision = groupableCustomFields.some(f =>
        [roleLabel.toLowerCase(), "status", "ステータス"].includes(f.name.trim().toLowerCase()));
      select.append(el("optgroup", { attrs: { label: t("board.fields") } },
        stages.length > 0 && el("option", { val: "status", text: collision ? t("board.workflowStatus") : roleLabel }),
        ...groupableCustomFields.map(field => el("option", { val: "cf:" + field.id, text: field.name }))));
    }
    if (!rows) select.append(el("option", { val: "none", text: t("board.ungrouped") }));
  }
  appendAxes(groupSelect, false, grouping.unavailable);
  appendAxes(subGroupSelect, true, missingRow);
  groupSelect.value = grouping.unavailable ? "missing" :
    activeGroupBy === "custom_field" ? "cf:" + grouping.fieldId : activeGroupBy;
  const getHint = () => {
    if (grouping.unavailable) return opts.fieldsUnavailable ? "" : t("board.groupUnavailable");
    if (missingRow) return t("board.rowUnavailable");
    if (!canWrite) return t("board.readOnly");
    if (activeGroupBy === "due") return t("board.dueHint");
    if (activeGroupBy === "none") return "";
    if (filtered) return t("board.filteredHint");
    if (activeSubGroupBy !== "none") return t("board.rowsHint");
    if (activeGroupBy === "completion") return t("complete.groupHint");
    if (activeGroupBy === "assignee") return t("board.assigneeHint");
    return t("board.dragHint");
  };
  const hint = el("p", { cls: "prood-notice", text: getHint(), attrs: { role: "status" } });
  hint.hidden = !hint.textContent;
  const saveView = canWrite && opts.onSaveAsView ? el("button", {
    type: "button", cls: "prood-list-tool", text: t("board.saveAsView"),
    attrs: { "data-board-save-view": true }, disabled: grouping.unavailable,
    on: { click: () => opts.onSaveAsView?.(currentLayout()) },
  }) : null;
  groupSelect.addEventListener("change", () => {
    const value = groupSelect.value;
    if (!value || value === "missing") return;
    const field = groupableCustomFields.find(f => "cf:" + f.id === value);
    grouping = resolveBoardGrouping(project, groupableCustomFields, sections.length > 0,
      field ? { groupBy: "custom_field", groupByFieldId: field.id }
        : { groupBy: value as ProjectViewLayoutDto["groupBy"] });
    activeGroupBy = grouping.axis;
    if (activeGroupBy !== "section") boardState.confirmingDeleteSectionId = null;
    if (!supportsSubgroups() || sameAxis(activeSubGroupBy, rowFieldId)) {
      activeSubGroupBy = "none";
      rowFieldId = null;
      missingRow = false;
    }
    syncSubGroupDisabledOptions();
    hint.textContent = getHint();
    hint.hidden = !hint.textContent;
    if (saveView) saveView.disabled = grouping.unavailable;
    emitBoardLayout();
    renderColumns();
  });
  syncSubGroupDisabledOptions();
  const chips = renderActiveFilterChips(opts);
  const filterPanel = el("div", {
    id: "prood-board-filters",
    cls: "prood-board-filters prood-list-toolbar",
    attrs: { hidden: true, "data-board-panel": "filter" },
  });
  const filterButton = el("button", {
    cls: "prood-list-tool",
    attrs: {
      "data-board-tool": "filter",
      "aria-expanded": "false",
      "aria-controls": filterPanel.id,
    },
  }, makeSvgIcon("M2 4h12M4 8h8M6 12h4"), t("list.tools.filters"),
  chips ? el("b", { text: String(chips.childElementCount) }) : null);
  const toggleFilters = () => {
    const opening = filterPanel.hidden;
    filterButton.setAttribute("aria-expanded", String(opening));
    filterPanel.hidden = !opening;
    if (opening) {
      const bar = renderFilterBar(opts, "submit");
      // The reset action sits next to the active chips, even with the panel closed.
      bar.querySelector("[data-task-filter-reset]")?.remove();
      filterPanel.replaceChildren(renderQuickFilterPills(opts), bar);
      filterPanel.querySelector<HTMLButtonElement>("button")?.focus();
    } else {
      filterPanel.replaceChildren();
      filterButton.focus();
    }
  };
  filterButton.addEventListener("click", toggleFilters);
  filterPanel.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || isImeComposing(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (filterPanel.querySelector("[data-filter-choices]:not([hidden])")) {
      const add = filterPanel.querySelector<HTMLButtonElement>("[data-filter-add]");
      add?.click();
      add?.focus();
    } else {
      toggleFilters();
    }
  });
  const boardToolbar = el(
    "div",
    { cls: "prood-board-toolbar", attrs: { "data-board-toolbar": true } },
    opts.onFiltersChange ? filterButton : null,
    el(
      "label",
      { cls: "prood-toolbar-item" },
      el("span", { cls: "prood-label", text: t("board.groupByLabel") }),
      groupSelect,
    ),
    el(
      "label",
      { cls: "prood-toolbar-item" },
      el("span", { cls: "prood-label", text: t("board.subGroupByLabel") }),
      subGroupSelect,
    ),
    activeCustomFields.length > 0 ? cardFieldsBtn : null,
    saveView,
    el(
      "label",
      { cls: "prood-checkbox-row prood-toolbar-item" },
      showEmptyColumnsCheckbox,
      el("span", { text: t("board.showEmptyGroups") }),
    ),
    opts.onOpenShortcuts
      ? el("button", {
          type: "button",
          cls: "prood-list-tool prood-shortcuts-btn",
          attrs: {
            "data-shortcuts-trigger": true,
            "aria-label": t("shortcuts.open"),
            title: t("shortcuts.open"),
          },
          text: "?",
          on: { click: () => opts.onOpenShortcuts?.() },
        })
      : null,
  );

  if (boardState.cardFieldsPanelOpen) {
    renderCardFieldsPanel();
  }
  renderColumns();

  const excludedSubtaskCount = opts.tasks.filter((item) => item.parentTaskId !== null).length;
  boardEl = el(
    "section",
    {
      cls: "prood-panel prood-board",
      attrs: { "aria-label": project.name, "data-board-project": project.id, "data-board-view": viewKey },
    },
    el(
      "div",
      { cls: "prood-view-header" },
      opts.projectHeader ?? el("h1", { cls: "prood-view-title", text: project.name }),
      el(
        "span",
        { cls: "prood-board-summary-wrap" },
        completionSummary(filtered ? opts.tasks : boardTasks, links, i18n),
        !filtered && excludedSubtaskCount > 0
          ? el("span", {
              cls: "prood-count prood-board-subtask-note",
              attrs: { "data-board-subtask-note": true },
              text: t("board.countExcludesSubtasks"),
            })
          : null,
      ),
      boardToolbar,
    ),
    opts.onFiltersChange ? filterPanel : null,
    activeCustomFields.length > 0 ? cardFieldsPanel : null,
    filtered ? el("div", { cls: "prood-board-active-filters" },
      chips,
      el("button", {
        cls: "prood-list-tool",
        attrs: { "data-task-filter-reset": true },
        text: t("filter.reset"),
        on: { click: () => opts.onResetFilters?.() },
      }),
    ) : null,
    opts.fieldsUnavailable ? el("div", { cls: "prood-notice", attrs: { role: "alert" } },
      t("board.fieldsFailed"),
      el("button", { cls: "prood-list-tool", text: t("workbench.retry"),
        attrs: { "data-board-retry-fields": true }, on: { click: () => opts.onRefresh() } }),
    ) : null,
    hint,
    conflict,
    error,
    opts.sectionsLoadError
      ? el("p", {
          cls: "prood-auth-feedback",
          attrs: { role: "alert", "data-sections-load-error": true },
          text: opts.sectionsLoadError,
        })
      : null,
    columnsWrap,
  );
  boardState.latestBoardElement = boardEl;
  boardState.rerenderLatest = renderColumns;
  return boardEl;
}
