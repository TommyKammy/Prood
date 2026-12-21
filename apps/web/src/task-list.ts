import { completionControl, completionMark, completionSummary, projectCompletion } from "./task-completion.js";
import type {
  ProjectSectionDto,
  ProjectViewLayoutDto,
  TaskDto,
  TaskPlacementDto,
} from "@prood/contracts";
import {
  aggregateNumericFieldValues,
  formatCustomFieldNumber,
  type StatusId,
  type TaskKind,
  type TaskPublicId,
  type TaskTemplateId,
} from "@prood/domain";
import { appendInlineAssigneeSelectOptions } from "./assignee-options.js";
import { createCopyControl } from "./clipboard.js";
import { alertBanner, el } from "./dom.js";
import type { MessageKey } from "./i18n/messages.js";
import { isImeComposing } from "./ime.js";
import { captureFocusState, restoreFocusState } from "./realtime.js";
import { canWriteProject } from "./project-permissions.js";
import {
  changeTaskPlacement,
  loadProjectMembersCached,
  peekProjectMembersCached,
  reorderTask,
  updateTask,
} from "./task-api.js";
import { renderFilterBar } from "./task-list/filters.js";
import { deferRender, holdRender } from "./render-session.js";
import { projectPendingMoves } from "./task-list/pending-moves.js";
import { createReparentControls, type SiblingMoves } from "./task-list/reparent.js";
import { bindListNavigation } from "./task-list/keyboard.js";
import { buildRequiredTaskFields } from "./task-list/required-fields.js";
import { appendSectionQuickAdd, insertionKey } from "./task-list/section-quick-add.js";
import { appendAddSectionControl, bindSectionDrag, buildSectionHeaderRow } from "./task-list/sections.js";
import {
  advanceMutationVersions,
  approvalBadge,
  clearEditModes,
  getListState,
  isListStateCurrent,
  makeSvgIcon,
  milestoneBadge,
  renderTaskProgressBar,
  resetTaskListState,
  scheduleFocus,
  type ListInsertion,
  type ListMove,
  type RunListMutation,
  type TaskListViewOptions,
} from "./task-list/state.js";
import { sizeListTable } from "./task-list/column-resize.js";
import { listCustomColumns } from "./task-list/custom-columns.js";
import { customCell } from "./task-list/custom-cell.js";
import { buildBulkActionBar, buildListToolbar } from "./task-list/toolbar-and-bulk.js";
import {
  computeListDropNeighbors,
  groupTasksForView,
  normalizeViewLayout,
  resolveWorkspaceTodayIso,
  subGroupTasksForView,
  type ListDataColumnId,
  type TaskViewGroup,
} from "./workspace/task-view-model.js";

export type { TaskListViewOptions } from "./task-list/state.js";
export { renderFilterBar, resetTaskListState };

// Browser hit testing follows the rendered glyphs, including mixed-width text and emoji.
function titleCaret(event: MouseEvent): number | undefined {
  if (!event.detail) return undefined; // Keyboard activation selects the whole title.
  const button = event.currentTarget as HTMLButtonElement;
  const { clientX: x, clientY: y } = event;
  const pos = document.caretPositionFromPoint?.(x, y);
  if (pos && pos.offsetNode === button.firstChild) return pos.offset;
  const range = document.caretRangeFromPoint?.(x, y);
  if (range && range.startContainer === button.firstChild) return range.startOffset;
  return x < button.getBoundingClientRect().left + button.offsetWidth / 2 ? 0 : button.textContent?.length;
}

/** Renders the project List View table, toolbar, filters, bulk bar, and inline editing/reordering controls. */
export function renderTaskListView(opts: TaskListViewOptions): HTMLElement {
  const { project, i18n } = opts;
  const { t, formatTaskCount } = i18n;
  const canWrite = canWriteProject(project);
  const sections = opts.sections ?? [];
  const unsectionedLabel = opts.unsectioned?.name || t("sections.noSection");
  const state = getListState(project, opts.tasks);
  // Keep the exact moves reflected in these rows. A preceding save may
  // finish while the user drags the same row a second time.
  const renderedMoves = [...state.pendingMoves].reverse();
  const tasks = projectPendingMoves(opts.tasks, state.pendingMoves);
  const sectionIdSet = new Set(sections.map((sec) => sec.id));
  for (const id of [...state.latestSectionVersions.keys()]) {
    if (id !== opts.unsectioned?.id && !sectionIdSet.has(id)) {
      state.latestSectionVersions.delete(id);
    }
  }
  for (const sec of sections) {
    state.latestSectionVersions.set(
      sec.id,
      Math.max(state.latestSectionVersions.get(sec.id) ?? 0, sec.version),
    );
  }
  const resolveTaskVersion = (task: TaskDto): number =>
    Math.max(task.version, state.latestTaskVersions.get(task.id) ?? 0);
  const resolveSectionVersion = (sec: ProjectSectionDto): number =>
    Math.max(sec.version, state.latestSectionVersions.get(sec.id) ?? 0);
  const layout = normalizeViewLayout(opts.layout, "section");

  let liveDraftTitle = opts.draftTitle;
  let liveDraftStatusId = opts.draftStatusId;
  let liveDraftTaskKind: TaskKind = opts.draftTaskKind ?? "task";

  const rerenderContainer = (focusSelector?: string) => {
    const parent = container.parentNode;
    if (!parent) return;
    const viewport = container.querySelector<HTMLElement>(".prood-table-wrap");
    if (viewport && deferRender(viewport, "list", () => {
      if (container.isConnected) rerenderContainer(focusSelector);
    })) return;
    const savedFocus = focusSelector ? null : captureFocusState(container);
    const replacement = renderTaskListView({
      ...opts,
      revealTaskId: undefined,
      draftTitle: liveDraftTitle,
      draftStatusId: liveDraftStatusId,
      draftTaskKind: liveDraftTaskKind,
    });
    const newTable = replacement.querySelector(".prood-table-wrap");
    const left = viewport?.scrollLeft ?? 0;
    const top = viewport?.scrollTop ?? 0;
    parent.replaceChild(replacement, container);
    if (newTable) {
      newTable.scrollLeft = left;
      newTable.scrollTop = top;
    }
    if (focusSelector) {
      const target = replacement.querySelector<HTMLElement>(focusSelector);
      target?.focus({ preventScroll: true });
      if (target?.matches("[data-column-button],[data-column-resize],[data-column-grab],[data-column-width],[data-column-toggle]")) {
        target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      }
      if (target?.matches("[data-task-row], [data-list-insertion], [data-subtask-quick-add], [data-section-quick-add]")) target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
    else restoreFocusState(replacement, savedFocus);
  };
  state.rerenderLatest = rerenderContainer;

  const emitLayout = (patch: Partial<ProjectViewLayoutDto>) => {
    const next: ProjectViewLayoutDto = {
      ...opts.layout,
      ...patch,
    };
    opts.onLayoutChange?.(next);
  };

  const runMutation: RunListMutation = (action, refreshAfter = true) => {
    if (!canWriteProject(project) || !isListStateCurrent(state)) {
      return Promise.resolve(false);
    }
    if (state.pendingMutations === 0) {
      state.errorText = "";
    }
    state.pendingMutations += 1;
    const execute = async (): Promise<boolean> => {
      try {
        if (!isListStateCurrent(state)) return false;
        const res = await action();
        if (!isListStateCurrent(state)) return false;
        if (!res.ok) {
          state.errorText = t(
            (res.messageKey as MessageKey | undefined) ?? "error.generic",
          );
          state.rerenderLatest?.();
          return false;
        }
        advanceMutationVersions(state, res.data);
        if (refreshAfter) {
          opts.onRefresh?.();
        }
        return true;
      } finally {
        state.pendingMutations = Math.max(0, state.pendingMutations - 1);
      }
    };
    const resultPromise = state.mutationQueue.then(execute, execute);
    state.mutationQueue = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
  };

  const titleRow = opts.projectHeader ?? el(
    "div",
    { cls: "prood-view-title-row" },
    project.icon
      ? el("span", {
          cls: "prood-project-icon",
          attrs: {
            "aria-hidden": "true",
            "data-project-header-icon": true,
          },
          text: project.icon,
        })
      : null,
    el("h1", { cls: "prood-view-title", text: project.name }),
    el("span", {
      cls: "prood-badge",
      attrs: { "data-project-kind": project.kind },
      text: t(
        project.kind === "development"
          ? "project.kind.development"
          : "project.kind.general",
      ),
    }),
    el("span", {
      cls: "prood-badge",
      text: t(
        project.visibility === "private"
          ? "project.visibility.private"
          : "project.visibility.workspace",
      ),
    }),
    project.projectStatus
      ? el("span", {
          cls: "prood-project-status-badge",
          attrs: {
            "data-project-status-badge": true,
            "data-project-status": project.projectStatus,
          },
          text: t(`project.status.${project.projectStatus}`),
        })
      : null,
    project.devSettings
      ? el("code", {
          cls: "prood-key-badge",
          attrs: { "data-project-prefix": project.devSettings.prefix },
          text: project.devSettings.prefix,
        })
      : null,
  );

  const placements = opts.placements ?? [];
  const countEl = opts.loadError ? null : completionSummary(project, tasks, placements, i18n);
  const summary = countEl?.textContent ?? "";

  let updateSearch: (() => void) | undefined;
  const container = el(
    "section",
    { cls: "prood-panel prood-list-panel", attrs: { "aria-label": t("aria.taskList") } },
    el("div", { cls: "prood-view-header" }, titleRow, countEl),
  );

  if (state.pendingCreateSubmit && !opts.creating) {
    if (!opts.createError) {
      state.createCustomFieldDrafts.clear();
      state.createOpen = Boolean(opts.draftTitle);
      state.createSection = null;
    }
    state.pendingCreateSubmit = false;
  }
  function showCreate(open: boolean) {
    state.toolbarPanel = null;
    state.createOpen = open;
    rerenderContainer(open ? "[data-task-title-input]" : "[data-list-add]");
  }
  const columns = listCustomColumns(opts, state, emitLayout);
  const toolbar = buildListToolbar({
    columns,
    opts, showCreate, onSearch: () => updateSearch?.(),
    state,
    project: opts.project,
    canWrite,
    layout,
    t,
    emitLayout,
    rerenderContainer,
    onRefresh: opts.onRefresh,
    onOpenShortcuts: opts.onOpenShortcuts,
  });
  container.append(toolbar);
  if (state.fieldToast) {
    const owner = state.fieldManager?.open && state.fieldToast.hasAttribute("data-cf-field-toast")
      ? state.fieldManager : container;
    owner.append(state.fieldToast);
  }
  if (state.csvError) {
    container.appendChild(
      el("p", {
        cls: "prood-error",
        attrs: { role: "alert", "data-list-csv-error": true },
        text: state.csvError,
      }),
    );
  } else if (state.csvNotice) {
    container.appendChild(
      el("p", {
        cls: "prood-notice",
        attrs: { role: "status", "data-list-csv-notice": true },
        text: state.csvNotice,
      }),
    );
  }
  if (canWrite && state.createOpen) {
    const titleInput = el("input", {
      id: "prood-new-task-title",
      cls: "prood-input",
      type: "text",
      required: true,
      placeholder: t("task.titlePlaceholder"),
      val: opts.draftTitle,
      attrs: { "data-task-title-input": true },
    });
    const statusSelect = el(
      "select",
      {
        id: "prood-new-task-status",
        cls: "prood-select",
        attrs: { "data-task-status-select": true },
      },
      ...project.statuses.map((st) =>
        el("option", {
          val: st.id,
          text: st.name,
          selected: opts.draftStatusId === st.id,
        }),
      ),
    );
    const kindSelect = el(
      "select",
      {
        id: "prood-new-task-kind",
        cls: "prood-select",
        attrs: { "data-create-task-kind": true },
      },
      el("option", {
        val: "task",
        text: t("task.kind.task"),
        selected: liveDraftTaskKind !== "milestone",
      }),
      el("option", {
        val: "milestone",
        text: t("task.kind.milestone"),
        selected: liveDraftTaskKind === "milestone",
      }),
    );
    kindSelect.value = liveDraftTaskKind;
    const sectionSelect = sections.length ? el("select", {
      cls: "prood-select", attrs: { "data-create-section": true, "aria-label": t("filter.section") },
      on: { change: () => { state.createSection = sectionSelect!.value as ProjectSectionDto["id"] || null; } },
    }, el("option", { val: "", text: unsectionedLabel }),
      ...sections.map(sec => el("option", { val: sec.id, text: sec.name, selected: state.createSection === sec.id })),
    ) : null;
    if (state.createSection && !sectionIdSet.has(state.createSection)) state.createSection = null;
    const emitDraft = () => {
      liveDraftTitle = titleInput.value;
      liveDraftStatusId = (statusSelect.value as StatusId | "") || "";
      liveDraftTaskKind =
        kindSelect.value === "milestone" ? "milestone" : "task";
      opts.onDraftChange(liveDraftTitle, liveDraftStatusId, liveDraftTaskKind);
    };
    titleInput.addEventListener("input", emitDraft);
    statusSelect.addEventListener("change", emitDraft);
    kindSelect.addEventListener("change", emitDraft);

    const required = buildRequiredTaskFields(opts, state.createCustomFieldDrafts, "prood-new-task");

    container.appendChild(
      el(
        "form",
        {
          cls: "prood-inline-form prood-task-create-bar",
          attrs: { "data-create-task-form": true },
          on: {
            keydown: (event) => {
              const key = event as KeyboardEvent;
              if (isImeComposing(key) || key.key !== "Escape") return;
              key.preventDefault();
              key.stopPropagation();
              showCreate(false);
            },
            submit: (e) => {
              e.preventDefault();
              state.pendingCreateSubmit = true;
              if (required.nodes.length) {
                opts.onSubmitCreate(
                  titleInput.value,
                  (statusSelect.value || null) as StatusId | null,
                  kindSelect.value === "milestone" ? "milestone" : "task",
                  required.values(),
                  ...(state.createSection ? [state.createSection] as const : []),
                );
                return;
              }
              const statusId = (statusSelect.value || null) as StatusId | null;
              if (state.createSection) {
                opts.onSubmitCreate(titleInput.value, statusId, liveDraftTaskKind, undefined, state.createSection);
              } else if (kindSelect.value === "milestone") {
                opts.onSubmitCreate(titleInput.value, statusId, "milestone");
              } else {
                opts.onSubmitCreate(titleInput.value, statusId);
              }
            },
          },
        },
        el(
          "div",
          { cls: "prood-grow" },
          el("label", {
            cls: "prood-sr-only",
            attrs: { for: "prood-new-task-title" },
            text: t("task.titleLabel"),
          }),
          titleInput,
        ),
        el(
          "div",
          { cls: "prood-status-col" },
          el("label", {
            cls: "prood-sr-only",
            attrs: { for: "prood-new-task-status" },
            text: t("task.statusLabel"),
          }),
          statusSelect,
        ),
        el(
          "div",
          { cls: "prood-kind-col" },
          el("label", {
            cls: "prood-sr-only",
            attrs: { for: "prood-new-task-kind" },
            text: t("task.kindLabel"),
          }),
          kindSelect,
        ),
        sectionSelect,
        ...required.nodes,
        el("button", {
          type: "submit",
          cls: "prood-btn-primary",
          disabled: opts.creating,
          attrs: { "data-create-task-submit": true },
          text: opts.creating ? t("task.creating") : t("action.createTask"),
        }),
        el("button", { cls: "prood-icon-btn", text: "×", attrs: { "aria-label": t("action.close") }, on: { click: () => showCreate(false) } }),
      ),
    );

    const taskTemplates = opts.getTaskTemplates?.() ?? opts.taskTemplates ?? [];
    if (taskTemplates.length > 0 && opts.onApplyTaskTemplate) {
      const selectedTplId =
        opts.selectedTaskTemplateId &&
        taskTemplates.some((tpl) => tpl.id === opts.selectedTaskTemplateId)
          ? opts.selectedTaskTemplateId
          : taskTemplates[0]!.id;
      const tplSelect = el(
        "select",
        {
          cls: "prood-select",
          disabled: Boolean(opts.applyingTaskTemplate),
          attrs: {
            "aria-label": t("tasks.templateSelect"),
            "data-list-task-template-select": true,
          },
        },
        ...taskTemplates.map((tpl) =>
          el("option", {
            val: tpl.id,
            text: tpl.name,
            selected: tpl.id === selectedTplId,
          }),
        ),
      );
      tplSelect.addEventListener("change", () => {
        opts.onTaskTemplateChange?.(
          (tplSelect.value as TaskTemplateId | "") || "",
        );
      });
      container.appendChild(
        el(
          "div",
          {
            cls: "prood-template-apply-row",
            attrs: { "data-list-task-template-bar": true },
          },
          tplSelect,
          el("button", {
            type: "button",
            cls: "prood-btn-secondary",
            disabled: Boolean(opts.applyingTaskTemplate),
            attrs: { "data-apply-task-template-btn": true },
            text: t("tasks.applyTemplate"),
            on: {
              click: () => {
                const targetId = (tplSelect.value ||
                  selectedTplId) as TaskTemplateId;
                if (targetId) opts.onApplyTaskTemplate?.(targetId);
              },
            },
          }),
        ),
      );
    }
  } else if (!canWrite) {
    container.appendChild(
      el("p", {
        cls: "prood-notice",
        attrs: { "data-readonly-notice": true },
        text: t("task.readOnlyNotice"),
      }),
    );
  }

  const notice = alertBanner(opts.createError, opts.createNotice);
  if (notice) container.appendChild(notice);

  if (opts.sectionsLoadError) {
    container.appendChild(
      el("p", {
        cls: "prood-auth-feedback",
        attrs: { role: "alert", "data-sections-load-error": true },
        text: opts.sectionsLoadError,
      }),
    );
  }

  if (opts.fieldLoad === "failed" || state.columnError) {
    const failed = opts.fieldLoad === "failed";
    container.append(el("div", { cls: "prood-auth-feedback", attrs: {
      role: "alert", "data-list-mutation-error": true, "data-column-error": true,
    } }, failed ? t("list.fieldsUnavailable") : state.columnError!,
    failed && el("button", { cls: "prood-btn-secondary prood-btn-compact", text: t("personal.retry"),
      attrs: { "data-column-retry": true }, on: { click: () => void opts.onRefresh?.() } })));
  }

  if (state.errorText) {
    container.appendChild(
      el("p", {
        cls: "prood-auth-feedback",
        attrs: { role: "alert", "data-list-mutation-error": true },
        text: state.errorText,
      }),
    );
  }

  if (opts.loadError) {
    opts.onVisibleTaskIdsChange?.([]);
    container.appendChild(
      el("p", {
        cls: "prood-auth-feedback",
        attrs: { role: "alert", "data-task-load-error": true },
        text: opts.loadError,
      }),
    );
    return container;
  }

  const tableColumns = columns.prefs.visible.slice(1);
  const visibleKeys = new Set(tableColumns.map(c => c.id));
  const showKeyColumn = visibleKeys.has("issueKey");
  const showSectionColumn = visibleKeys.has("section");
  const showStatusColumn = visibleKeys.has("status");
  const showAssigneeColumn = visibleKeys.has("assignee");
  const showStartColumn = visibleKeys.has("startOn");
  const showDueColumn = visibleKeys.has("dueOn");
  const showProgressColumn = visibleKeys.has("progress");

  const statusById = new Map(project.statuses.map((st) => [st.id, st.name]));
  const completion = projectCompletion(project, resolveTaskVersion, opts.feedback, opts.filters?.completion === "incomplete");
  const sectionById = new Map(sections.map((s) => [s.id, s]));
  const sectionsBlocked = Boolean(opts.sectionsLoadError);

  const bySection = new Map<string, TaskPlacementDto[]>();
  for (const item of placements) {
    const key = item.sectionId && sectionById.has(item.sectionId) ? item.sectionId : "none";
    const rows = bySection.get(key) ?? [];
    rows.push(item);
    bySection.set(key, rows);
  }
  if (!columns.shown.length && tasks.length === 0 && sections.length === 0 && !opts.unsectioned?.version && !placements.length) {
    opts.onVisibleTaskIdsChange?.([]);
    container.appendChild(
      el(
        "section",
        { cls: "prood-empty" },
        el("h2", { text: t("empty.tasks.title") }),
        el("p", { text: t("empty.tasks.description") }),
        columns.available && el("button", { cls: "prood-btn-secondary", text: "+ " + t("cf.columns"),
          attrs: { "data-cf-columns": true }, on: { click: () => columns.open() } }),
      ),
    );
    if (canWrite && !sectionsBlocked) {
      appendAddSectionControl(
        container,
        project,
        state,
        t,
        rerenderContainer,
        runMutation,
      );
    }
    return container;
  }

  // Index once per sorted group. Rows and drop targets share the same sibling order.
  function indexScope(items: readonly TaskDto[]) {
    const siblings = new Map<TaskPublicId | null, TaskDto[]>();
    const positions = new Map<TaskPublicId, number>();
    for (const item of items) {
      const list = siblings.get(item.parentTaskId) ?? [];
      positions.set(item.id, list.length);
      list.push(item);
      siblings.set(item.parentTaskId, list);
    }
    return { siblings, positions };
  }
  type RowScope = ReturnType<typeof indexScope>;

  const groups: TaskViewGroup[] = groupTasksForView(
    tasks,
    project,
    sections,
    placements.length && layout.groupBy === "section" ? { ...layout, showEmptyGroups: true } : layout,
    i18n,
    opts.asOfDate || opts.filters?.asOfDate,
    opts.workspaceTimezone,
    opts.unsectioned,
  ).filter((group) => !placements.length || layout.groupBy !== "section" ||
    layout.showEmptyGroups || group.tasks.length || bySection.has(group.key));
  // A child opened from the details pane can be inside a collapsed branch.
  if (opts.revealTaskId && !state.searchOpen) {
    const group = groups.find(item => item.tasks.some(task => task.id === opts.revealTaskId));
    if (group) {
      state.collapsedGroups.delete(`${layout.groupBy}:${group.key}`);
      const byId = new Map(group.tasks.map(task => [task.id, task]));
      let parent = byId.get(opts.revealTaskId)?.parentTaskId;
      const seen = new Set<TaskPublicId>();
      while (parent && !seen.has(parent)) {
        seen.add(parent);
        state.expandedParents.add(parent);
        state.collapsedParents.delete(parent);
        parent = byId.get(parent)?.parentTaskId;
      }
    }
  }
  const visibleTaskIds: TaskPublicId[] = [];

  function selectRow(id: TaskPublicId, range: boolean, focusSelector: string) {
    const selected = state.selectedTaskIds;
    if (range) {
      const end = visibleTaskIds.indexOf(id);
      const start = state.selectionAnchor ? visibleTaskIds.indexOf(state.selectionAnchor) : -1;
      selected.clear();
      if (start < 0) selected.add(id);
      else for (const taskId of visibleTaskIds.slice(Math.min(start, end), Math.max(start, end) + 1)) selected.add(taskId);
    } else if (selected.has(id)) {
      selected.delete(id);
    } else {
      selected.add(id);
    }
    if (!range || !state.selectionAnchor || !visibleTaskIds.includes(state.selectionAnchor)) state.selectionAnchor = id;
    state.bulkConfirmDelete = false;
    paintSelection(focusSelector);
  }

  const headCells: HTMLElement[] = [
    el("th", { cls: "prood-col-select", attrs: { scope: "col", "aria-label": t("list.rowActions") } }),
  ];
  const todayIso = opts.asOfDate || resolveWorkspaceTodayIso(opts.workspaceTimezone);
  for (const col of columns.prefs.visible) headCells.push(columns.header(col));
  if (columns.available) headCells.push(el("th", { cls: "prood-cf-end", attrs: { scope: "col" } },
    el("button", { cls: "prood-icon-btn", text: "+", attrs: {
      "aria-label": t("cf.columns"), "data-cf-columns": true, title: t("cf.columns"),
    }, on: { click: () => columns.open() } })));
  const colSpan = headCells.length;
  let dragTaskId: TaskPublicId | null = null;
  let markedRow: HTMLElement | null = null;
  const rowsById = new Map<TaskPublicId, HTMLElement>();
  const tasksById = new Map(tasks.map((task) => [task.id, task]));

  function clearDropMark() {
    markedRow?.removeAttribute("data-drop-edge");
    markedRow = null;
  }

  function markDrop(row: HTMLElement, edge: "before" | "after") {
    if (row === markedRow && row.dataset.dropEdge === edge) return;
    clearDropMark();
    row.dataset.dropEdge = edge;
    markedRow = row;
  }

  function moveListTask(task: TaskDto, placement: ListMove["placement"]) {
    const move: ListMove = { taskId: task.id, placement };
    // A second drop can be based on this tab's still-visible optimistic move.
    const predecessor = renderedMoves.find((pending) => pending.taskId === task.id);
    state.pendingMoves.add(move);
    rerenderContainer(`[data-task-row="${task.id}"]`);
    void runMutation(async () => {
      try {
        if (predecessor && !predecessor.savedUpdatedAt) return { ok: true };
        const res = await reorderTask(task.id, {
          ...placement,
          expectedUpdatedAt: predecessor?.savedUpdatedAt ?? task.updatedAt,
        });
        if (res.ok) move.savedUpdatedAt = res.data.task.updatedAt;
        const conflict = !res.ok && res.code === "VERSION_CONFLICT";
        if (conflict) {
          state.pendingMoves.delete(move);
          if (isListStateCurrent(state)) {
            state.errorText = t("list.reorderConflict");
            state.rerenderLatest?.();
          }
        }
        if (isListStateCurrent(state)) await opts.onRefresh?.();
        return conflict
          ? { ...res, messageKey: "list.reorderConflict" }
          : res;
      } finally {
        state.pendingMoves.delete(move);
        if (isListStateCurrent(state)) state.rerenderLatest?.();
      }
    }, false);
  }

  function registerDropTarget(
    target: HTMLElement,
    resolve: (source: TaskDto, clientY: number) => {
      row: HTMLElement;
      edge: "before" | "after";
      update: Parameters<typeof reorderTask>[1];
    } | null,
  ) {
    function resolveEvent(event: DragEvent) {
      const source = dragTaskId && tasksById.get(dragTaskId);
      const drop = source && resolve(source, event.clientY);
      if (!source || !drop) {
        clearDropMark();
        return;
      }
      event.preventDefault();
      return { source, drop };
    }
    function previewDrop(event: DragEvent) {
      const result = resolveEvent(event);
      if (!result) return;
      if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      markDrop(result.drop.row, result.drop.edge);
    }
    // Chrome can enter a different child control before the next dragover.
    target.addEventListener("dragenter", previewDrop);
    target.addEventListener("dragover", previewDrop);
    target.addEventListener("dragleave", (event) => {
      if (!(event.relatedTarget instanceof Node && target.contains(event.relatedTarget))) clearDropMark();
    });
    target.addEventListener("drop", (event) => {
      const result = resolveEvent(event);
      clearDropMark();
      dragTaskId = null;
      if (!result) return;
      moveListTask(result.source, result.drop.update);
    });
  }

  const moves = new Map<TaskPublicId, SiblingMoves>();
  const reparent = createReparentControls(container, state, opts, runMutation, canWrite
    ? id => selectRow(id, false, '[data-task-row="' + id + '"]')
    : null, moves);
  const allowManualDnd = canWrite && !columns.sortField && layout.sortBy === "manual" && !sectionsBlocked;
  const showSectionChrome = sections.length > 0 || !!opts.unsectioned || layout.groupBy !== "section";
  // Only visible section headers participate in keyboard and pointer moves.
  const movableSections = layout.groupBy === "section"
    ? groups.flatMap(group => group.section ?? opts.unsectioned ?? [])
    : [];

  const isParentExpanded = (taskId: TaskPublicId): boolean =>
    layout.subtasksExpanded
      ? !state.collapsedParents.has(taskId)
      : state.expandedParents.has(taskId);

  const manualSections = allowManualDnd && layout.groupBy === "section" && (!layout.subGroupBy || layout.subGroupBy === "none");
  const subtreeEnds = new Map<TaskPublicId, TaskPublicId>();
  function beginInsertion(insertion: Omit<ListInsertion, "draft" | "fields">) {
    const previous = state.insertion;
    if (previous && (previous.draft || previous.fields?.size)) {
      state.insertionDrafts.set(insertionKey(previous), { draft: previous.draft, fields: previous.fields });
    }
    const key = insertionKey(insertion);
    clearEditModes(state);
    state.insertion = { ...insertion, draft: "", ...state.insertionDrafts.get(key) };
    state.insertionDrafts.delete(key);
    state.collapsedGroups.delete(`${layout.groupBy}:${insertion.groupKey}`);
    // An inline composer opened on a search-only row needs its ancestors
    // mounted as well when the list renders again.
    let parentId = insertion.parentId;
    const ancestors = new Set<TaskPublicId>();
    while (parentId && !ancestors.has(parentId)) {
      ancestors.add(parentId);
      state.expandedParents.add(parentId);
      state.collapsedParents.delete(parentId);
      parentId = state.searchOpen ? tasksById.get(parentId)?.parentTaskId ?? null : null;
    }
    rerenderContainer(insertion.originId
      ? `[data-list-insertion="${insertion.originId}"]`
      : insertion.parentId
        ? `[data-subtask-quick-add="${insertion.parentId}"]`
        : `[data-section-quick-add="${insertion.groupKey}"]`);
  }

  function buildTaskRow(
    task: TaskDto,
    group: TaskViewGroup,
    scope: RowScope,
    depth = 0,
  ): HTMLElement {
    const isChild = depth > 0;
    const subTasks = scope.siblings.get(task.id) ?? [];
    const hasSubtasks = subTasks.length > 0;
    const isParentCollapsed = !isParentExpanded(task.id);

    const keyCell = showKeyColumn
      ? el(
          "td",
          { attrs: { "data-label": t("task.col.key"), "data-list-key-column": true } },
          task.issueKey
            ? el(
                "div",
                { cls: "prood-id-cell" },
                el("code", {
                  id: `key-${task.id}`,
                  cls: "prood-key-badge",
                  attrs: { "data-task-key": task.issueKey },
                  text: task.issueKey,
                }),
                createCopyControl({
                  targetId: `key-${task.id}`,
                  buttonText: t("action.copyKey"),
                  screenReaderSuffix: task.issueKey,
                  copyKind: "key",
                }),
              )
            : "—",
        )
      : null;

    const control = completion(task);
    const effectivelyCompleted = control.completed;
    const completeBtn = completionControl(task, control, t, "data-task-complete-toggle", canWrite ? () => {
      if (task.approvalStatus === "pending") return opts.onSelectTask?.(task.id);
      // Keep the next keyboard target even if a filtered SSE snapshot arrives before the PATCH.
      const index = visibleTaskIds.indexOf(task.id);
      const neighbor = visibleTaskIds[index + 1] ?? visibleTaskIds[index - 1];
      const restore = row.contains(document.activeElement);
      void runMutation(control.toggle, false).then(async saved => {
        if (!saved || !isListStateCurrent(state)) return;
        await opts.onRefresh?.();
        if (!restore || !isListStateCurrent(state) || document.activeElement !== document.body) return;
        const view = document.querySelector<HTMLElement>(`[data-list-scroll="${project.id}"]`);
        if (!view) return;
        const target = view.querySelector<HTMLElement>(`[data-task-row="${task.id}"]`) ??
          view.querySelector<HTMLElement>(`[data-task-row="${neighbor}"]`) ??
          view.closest(".prood-list-panel")?.querySelector<HTMLElement>("[data-list-add], [data-list-tool=filter]");
        (target ?? view).focus({ preventScroll: true });
      });
    } : undefined);
    completeBtn.classList.add("prood-complete-btn");

    function editValue(
      field: "assignee" | "due",
      value: string,
      label: string,
      beginEdit: () => void,
    ): HTMLButtonElement {
      return el("button", {
        type: "button",
        cls: "prood-list-edit-value",
        text: value,
        attrs: { [`data-inline-edit-${field}`]: task.id, "aria-label": `${label}: ${value}`, title: field === "assignee" && value !== "—" ? value : label },
        on: {
          click: () => {
            clearEditModes(state);
            beginEdit();
            rerenderContainer();
          },
        },
      });
    }

    function cancelCellEdit(event: KeyboardEvent, field: "title" | "assignee" | "due" | "status" | "start" | "progress") {
      event.preventDefault();
      event.stopPropagation();
      clearEditModes(state);
      rerenderContainer(`[data-inline-edit-${field}="${task.id}"]`);
    }

    const subToggleBtn = hasSubtasks
      ? el(
          "button",
          {
            type: "button",
            cls: "prood-icon-btn",
            attrs: {
              "data-subtask-toggle": task.id,
              disabled: state.searchOpen,
              "aria-expanded": String(!isParentCollapsed),
              "aria-label": isParentCollapsed
                ? t("list.expandSubtasks")
                : t("list.collapseSubtasks"),
            },
            on: {
              click: () => {
                if (layout.subtasksExpanded) {
                  if (state.collapsedParents.has(task.id)) {
                    state.collapsedParents.delete(task.id);
                  } else {
                    state.collapsedParents.add(task.id);
                  }
                } else {
                  if (state.expandedParents.has(task.id)) {
                    state.expandedParents.delete(task.id);
                  } else {
                    state.expandedParents.add(task.id);
                  }
                }
                rerenderContainer();
              },
            },
          },
          makeSvgIcon(isParentCollapsed ? "M6 4l4 4-4 4" : "M4 6l4 4 4-4"),
        )
      : null;

    const leadingCell = el(
      "td",
      { cls: "prood-list-leading-cell", attrs: canWrite ? { "data-list-gutter": task.id, title: t("bulk.selectTask", { title: task.title }) } : {} },
      el("span", { cls: "prood-leading-controls" },
      canWrite ? el("span", {
        cls: "prood-list-grip",
        attrs: { "data-list-grip": task.id, title: allowManualDnd ? t("list.dragToMove") : t("bulk.selectTask", { title: task.title }) },
        text: allowManualDnd ? "⠿" : "",
      }) : null,
      subToggleBtn,
      completeBtn),
    );

    const titleLine = el("div", { cls: "prood-list-title-line" });
    const titleCell = el("th", {
      cls: isChild ? "prood-col-title prood-subtask-title-cell" : "prood-col-title",
      attrs: { scope: "row" },
    }, titleLine);
    if (isChild) titleCell.style.paddingInlineStart = `${depth * 1.25}rem`;
    let currentTitle = state.pendingTitles.get(task.id)?.title ?? task.title;
    const titleText = el("span", {
      cls: effectivelyCompleted
        ? "prood-task-title is-completed prood-row-title-completed"
        : "prood-task-title",
    });
    function showTitle() {
      titleText.title = currentTitle;
      const openOrEditLabel = opts.onSelectTask
        ? t("aria.taskRow", { title: currentTitle })
        : currentTitle;
      const cancelPendingOpen = () => {
        if (state.pendingOpenTimer !== null) {
          clearTimeout(state.pendingOpenTimer);
          state.pendingOpenTimer = null;
        }
      };
      const startEdit = (caret?: number) => {
        state.lastTitleClick = null;
        cancelPendingOpen();
        if (!canWrite) return;
        clearEditModes(state);
        state.editingTitleTaskId = task.id;
        editTitle(caret);
      };
      titleText.replaceChildren(
        canWrite || opts.onSelectTask
          ? el("button", {
              type: "button",
              cls: "prood-list-edit-value",
              text: currentTitle,
              attrs: {
                "data-inline-edit-title": task.id,
                "aria-label": openOrEditLabel,
                title: currentTitle,
              },
              on: {
                click: (event) => {
                  const mouse = event as MouseEvent;
                  if (!opts.onSelectTask) return;
                  if (!canWrite || mouse.detail === 0) {
                    state.lastTitleClick = null;
                    cancelPendingOpen();
                    opts.onSelectTask(task.id);
                    return;
                  }
                  if (mouse.detail >= 2) {
                    state.lastTitleClick = null;
                    cancelPendingOpen();
                    return;
                  }
                  const now = Date.now();
                  if (
                    state.lastTitleClick &&
                    state.lastTitleClick.taskId === task.id &&
                    now - state.lastTitleClick.at <= 500
                  ) {
                    startEdit(titleCaret(mouse));
                    return;
                  }
                  cancelPendingOpen();
                  state.lastTitleClick = { taskId: task.id, at: now };
                  const openTask = opts.onSelectTask;
                  state.pendingOpenTimer = setTimeout(() => {
                    state.pendingOpenTimer = null;
                    if (titleText.isConnected && isListStateCurrent(state)) {
                      openTask(task.id);
                    }
                  }, 220);
                },
                dblclick: (event) => {
                  if (!canWrite) return;
                  event.stopPropagation();
                  if (state.editingTitleTaskId === task.id) return;
                  const caret = titleCaret(event as MouseEvent);
                  startEdit(caret);
                },
                "prood-edit-title": () => startEdit(),
              },
            })
          : currentTitle,
      );
    }
    function editTitle(caret?: number) {
      const input = el("input", {
        type: "text",
        cls: "prood-input prood-inline-title-input",
        val: state.titleDrafts.get(task.id) ?? currentTitle,
        attrs: { "data-inline-title-input": task.id, "aria-label": t("list.editTitle") },
        on: {
          input: () => state.titleDrafts.set(task.id, input.value),
          blur: (event) => {
            // A shell refresh can detach the focused input. Its replacement owns the draft.
            if ((event as FocusEvent).relatedTarget) finish(false);
            else queueMicrotask(() => { if (input.isConnected) finish(false); });
          },
          keydown: (raw) => {
            const event = raw as KeyboardEvent;
            if (isImeComposing(event)) return;
            if (event.key === "Escape") cancelCellEdit(event, "title");
            if (event.key === "Enter") {
              event.preventDefault();
              if (input.value.trim()) finish(true);
            }
          },
        },
      });
      function finish(restoreFocus: boolean) {
        if (state.editingTitleTaskId !== task.id || !isListStateCurrent(state)) return;
        const title = input.value.trim() || currentTitle;
        clearEditModes(state);
        // Keep the neighboring cell mounted between pointer-down and click.
        const changed = title !== currentTitle;
        currentTitle = title;
        showTitle();
        if (restoreFocus) titleText.querySelector("button")?.focus();
        if (!changed) return;
        const submission = { title };
        state.pendingTitles.set(task.id, submission);
        void runMutation(async () => {
          const result = await updateTask(task.id, { title, expectedVersion: resolveTaskVersion(task) });
          if (!isListStateCurrent(state)) return result;
          if (state.pendingTitles.get(task.id) === submission) {
            state.pendingTitles.delete(task.id);
            if (!result.ok && !state.titleDrafts.has(task.id)) {
              state.titleDrafts.set(task.id, title);
              if (restoreFocus && document.activeElement?.getAttribute("data-inline-edit-title") === task.id) {
                state.editingTitleTaskId = task.id;
              }
            }
          }
          if (result.ok) {
            if (opts.onListTaskSaved) opts.onListTaskSaved(result.data.task);
            else opts.onRefresh?.();
          }
          return result;
        }, false);
      }
      const selectTitle = !state.titleDrafts.has(task.id);
      queueMicrotask(() => {
        if (!input.isConnected) return;
        input.focus({ preventScroll: true });
        if (caret !== undefined) input.setSelectionRange(caret, caret);
        else if (selectTitle) input.select();
      });
      titleText.replaceChildren(input);
    }
    if (canWrite && state.editingTitleTaskId === task.id) editTitle();
    else showTitle();
    const titleContent = el("div", { cls: "prood-list-title-content" },
      milestoneBadge(task, t), titleText, approvalBadge(task, t));
    titleLine.append(titleContent);

    const sectionCell = showSectionColumn
      ? el("td", {
          attrs: {
            "data-label": t("list.col.section"),
            "data-task-section": task.sectionId ?? "",
          },
          text:
            (task.sectionId && sectionById.get(task.sectionId)?.name) ||
            unsectionedLabel,
        })
      : null;

    const stage = (task.statusId && statusById.get(task.statusId)) || "—";
    const showStage = layout.groupBy === "status" || layout.subGroupBy === "status" || opts.filters?.status;
    const statusLabel = effectivelyCompleted
      ? t("filter.completionCompleted") + (showStage ? " · " + stage : "") : stage;
    function statusTrigger() {
      return el("button", {
        type: "button",
        cls: "prood-list-edit-value prood-inline-cell-inner",
        attrs: {
          "data-inline-edit-status": task.id,
          "aria-label": t("list.editStatus") + ": " + statusLabel,
          title: t("list.editStatus"),
        },
        on: { click: () => {
          clearEditModes(state);
          state.editingStatusTaskId = task.id;
          rerenderContainer();
        } },
      }, el("span", { cls: "prood-status-dot", attrs: { "aria-hidden": "true" } }), el("span", { text: statusLabel }));
    }
    let statusCellContent: string | HTMLElement = statusLabel;
    if (canWrite && state.editingStatusTaskId === task.id) {
      const sel = el(
        "select",
        {
          cls: "prood-select prood-select-compact",
          attrs: { "data-inline-status-select": task.id },
          on: {
            change: () => {
              const val = sel.value === "none" ? null : (sel.value as StatusId);
              clearEditModes(state);
              rerenderContainer();
              void runMutation(() =>
                updateTask(task.id, {
                  statusId: val,
                  expectedVersion: resolveTaskVersion(task),
                }),
              );
            },
            keydown: (raw) => {
              const kb = raw as KeyboardEvent;
              if (kb.key === "Escape" && !isImeComposing(kb)) {
                cancelCellEdit(kb, "status");
              }
            },
            blur: () => queueMicrotask(() => {
              if (!sel.isConnected || state.editingStatusTaskId !== task.id) return;
              state.editingStatusTaskId = null;
              sel.replaceWith(statusTrigger());
            }),
          },
        },
        el("option", {
          val: "none",
          text: t("taskPane.statusNone"),
          selected: task.statusId === null,
        }),
        ...project.statuses.map((st) =>
          el("option", {
            val: st.id,
            text: st.name,
            selected: task.statusId === st.id,
          }),
        ),
      );
      scheduleFocus(sel);
      statusCellContent = sel;
    } else if (canWrite) {
      statusCellContent = statusTrigger();
    } else {
      statusCellContent = el(
        "span",
        { cls: "prood-inline-cell-inner" },
        el("span", { cls: "prood-status-dot", attrs: { "aria-hidden": "true" } }),
        el("span", { text: statusCellContent }),
      );
    }
    const statusCell = showStatusColumn
      ? el(
          "td",
          {
            cls: canWrite ? "prood-inline-cell prood-col-nowrap" : "prood-col-nowrap",
            attrs: {
              "data-label": t("task.col.status"),
              "data-task-status": task.statusId ?? "",
              title: effectivelyCompleted ? t("complete.stage", { name: stage }) : null,
            },
          },
          statusCellContent,
        )
      : null;

    const assigneeTrigger = () =>
      editValue("assignee", task.assigneeDisplayName ?? task.assigneeId ?? "—", t("list.editAssignee"), () => {
        state.editingAssigneeTaskId = task.id;
      });
    let assigneeCellContent: string | HTMLElement =
      task.assigneeDisplayName ?? task.assigneeId ?? "—";
    if (canWrite && state.editingAssigneeTaskId === task.id) {
      const cached = peekProjectMembersCached(project.id);
      const cachedMembers = cached?.members ?? [];
      const sel = el("select", {
        cls: "prood-select prood-select-compact",
        attrs: { "data-inline-assignee-select": task.id },
        on: {
          change: () => {
            const val = sel.value === "" ? null : sel.value;
            clearEditModes(state);
            rerenderContainer(`[data-inline-edit-assignee="${task.id}"]`);
            void runMutation(() =>
              updateTask(task.id, {
                assigneeId: val as TaskDto["assigneeId"],
                expectedVersion: resolveTaskVersion(task),
              }),
            );
          },
          keydown: (raw) => {
            const kb = raw as KeyboardEvent;
            if (kb.key === "Escape" && !isImeComposing(kb)) {
              cancelCellEdit(kb, "assignee");
            }
          },
          blur: () => queueMicrotask(() => {
            if (!sel.isConnected || state.editingAssigneeTaskId !== task.id) {
              return;
            }
            state.editingAssigneeTaskId = null;
            sel.replaceWith(assigneeTrigger());
          }),
        },
      });
      appendInlineAssigneeSelectOptions(
        sel,
        cachedMembers,
        task.assigneeId ?? "",
        t,
      );
      if (!cached?.fresh) {
        void loadProjectMembersCached(project.id).then((members) => {
          if (
            !isListStateCurrent(state) ||
            state.editingAssigneeTaskId !== task.id
          ) {
            return;
          }
          if (sel.isConnected) {
            appendInlineAssigneeSelectOptions(
              sel,
              members,
              sel.value || (task.assigneeId ?? ""),
              t,
            );
          } else if (
            members.length > 0 ||
            Boolean(peekProjectMembersCached(project.id)?.fresh)
          ) {
            state.rerenderLatest?.();
          }
        });
      }
      scheduleFocus(sel);
      assigneeCellContent = sel;
    } else if (canWrite) {
      assigneeCellContent = assigneeTrigger();
    }
    const assigneeCell = showAssigneeColumn
      ? el(
          "td",
          {
            cls: canWrite ? "prood-inline-cell prood-col-nowrap" : "prood-col-nowrap",
            attrs: {
              "data-label": t("task.col.assignee"),
              "data-task-assignee": task.assigneeId ?? "",
            },
          },
          assigneeCellContent,
        )
      : null;

    function startTrigger() {
      return el("button", {
        type: "button",
        cls: "prood-list-edit-value prood-inline-cell-inner",
        attrs: {
          "data-inline-edit-start": task.id,
          "aria-label": t("list.editStart") + ": " + (task.startOn ?? "—"),
          title: t("list.editStart"),
        },
        on: { click: () => {
          clearEditModes(state);
          state.editingStartTaskId = task.id;
          rerenderContainer();
        } },
      }, el("span", { text: task.startOn ?? "—" }));
    }
    let startCellContent: string | HTMLElement = task.startOn ?? "—";
    if (canWrite && state.editingStartTaskId === task.id) {
      let startActionActive = false;
      const commitStartDate = (nextVal: string | null) => {
        if (nextVal === task.startOn) {
          clearEditModes(state);
          rerenderContainer();
          return;
        }
        if (nextVal !== null && task.dueOn !== null && nextVal > task.dueOn) {
          state.errorText = t("error.invalidDateRange");
          clearEditModes(state);
          rerenderContainer();
          return;
        }
        clearEditModes(state);
        rerenderContainer();
        void runMutation(() =>
          updateTask(task.id, {
            startOn: nextVal,
            expectedVersion: resolveTaskVersion(task),
          }),
        );
      };
      const startInput = el("input", {
        type: "date",
        cls: "prood-input prood-input-compact",
        val: task.startOn ?? "",
        attrs: {
          "data-inline-start-input": task.id,
          "aria-label": t("list.editStart"),
        },
        on: {
          change: () => commitStartDate(startInput.value === "" ? null : startInput.value),
          keydown: (raw) => {
            const kb = raw as KeyboardEvent;
            if (kb.key === "Escape" && !isImeComposing(kb)) {
              cancelCellEdit(kb, "start");
            }
          },
          blur: (raw) => {
            const focusEvent = raw as FocusEvent;
            if (
              startActionActive ||
              focusEvent.relatedTarget === clearStartBtn ||
              !startInput.isConnected ||
              state.editingStartTaskId !== task.id
            ) {
              return;
            }
            state.editingStartTaskId = null;
            startCell?.replaceChildren(startTrigger());
          },
        },
      });
      const clearStartBtn = el("button", {
        type: "button",
        cls: "prood-icon-btn",
        attrs: {
          "data-inline-clear-start": task.id,
          "aria-label": t("list.clearStart"),
          title: t("list.clearStart"),
        },
        text: "×",
        on: {
          mousedown: (event) => {
            event.preventDefault();
            startActionActive = true;
          },
          mouseleave: () => {
            startActionActive = false;
          },
          blur: (raw) => {
            startActionActive = false;
            const focusEvent = raw as FocusEvent;
            if (
              focusEvent.relatedTarget === startInput ||
              !clearStartBtn.isConnected ||
              state.editingStartTaskId !== task.id
            ) {
              return;
            }
            state.editingStartTaskId = null;
            startCell?.replaceChildren(startTrigger());
          },
          click: () => {
            startActionActive = false;
            commitStartDate(null);
          },
        },
      });
      scheduleFocus(startInput);
      startCellContent = el(
        "span",
        { cls: "prood-inline-date-wrap" },
        startInput,
        clearStartBtn,
      );
    } else if (canWrite) {
      startCellContent = startTrigger();
    }
    const startCell = showStartColumn
      ? el(
          "td",
          {
            cls: canWrite ? "prood-inline-cell prood-col-nowrap" : "prood-col-nowrap",
            attrs: {
              "data-label": t("list.col.startOn"),
              "data-task-start": task.startOn ?? "",
            },
          },
          startCellContent,
        )
      : null;

    const dueTrigger = () =>
      editValue("due", task.dueOn ?? "—", t("list.editDue"), () => {
        state.editingDueTaskId = task.id;
      });
    let dueCellContent: string | HTMLElement = task.dueOn ?? "—";
    if (canWrite && state.editingDueTaskId === task.id) {
      const dateInput = el("input", {
        type: "date",
        cls: "prood-input prood-input-compact",
        val: task.dueOn ?? "",
        attrs: { "data-inline-due-input": task.id, "aria-label": t("list.editDue") },
        on: {
          change: () => {
            const val = dateInput.value === "" ? null : dateInput.value;
            clearEditModes(state);
            rerenderContainer(`[data-inline-edit-due="${task.id}"]`);
            void runMutation(() =>
              updateTask(task.id, {
                dueOn: val,
                expectedVersion: resolveTaskVersion(task),
              }),
            );
          },
          keydown: (raw) => {
            const kb = raw as KeyboardEvent;
            if (kb.key === "Escape" && !isImeComposing(kb)) {
              cancelCellEdit(kb, "due");
            }
          },
          blur: () => queueMicrotask(() => {
            if (!dateInput.isConnected || state.editingDueTaskId !== task.id) {
              return;
            }
            state.editingDueTaskId = null;
            dateInput.replaceWith(dueTrigger());
          }),
        },
      });
      scheduleFocus(dateInput);
      dueCellContent = dateInput;
    } else if (canWrite) {
      dueCellContent = dueTrigger();
    }
    const isOverdueDue =
      !effectivelyCompleted && Boolean(task.dueOn && task.dueOn < todayIso);
    const dueCell = showDueColumn
      ? el(
          "td",
          {
            cls: [
              canWrite ? "prood-inline-cell" : "",
              "prood-col-nowrap",
              isOverdueDue ? "prood-due-overdue" : "",
            ]
              .filter(Boolean)
              .join(" "),
            attrs: {
              "data-label": t("list.col.dueOn"),
              "data-task-due": task.dueOn ?? "",
            },
          },
          dueCellContent,
        )
      : null;

    function progressTrigger(progress: number) {
      const barEl = effectivelyCompleted
        ? el("span", { text: "—", attrs: { title: t("complete.progress", { value: progress }) } })
        : renderTaskProgressBar(progress);
      if (!canWrite) return barEl;
      return el("button", {
        type: "button",
        cls: "prood-list-edit-value prood-inline-cell-inner",
        attrs: {
          "data-inline-edit-progress": task.id,
          "aria-label": t("list.editProgress") + ": " + t("complete.progress", { value: progress }),
          title: t("list.editProgress"),
        },
        on: { click: () => {
          clearEditModes(state);
          state.editingProgressTaskId = task.id;
          rerenderContainer();
        } },
      }, barEl);
    }
    let progressCellContent: HTMLElement | null = null;
    if (showProgressColumn) {
      if (canWrite && state.editingProgressTaskId === task.id) {
        let committed = false;
        const commitProgress = (restoreFocus: boolean) => {
          if (committed) return;
          committed = true;
          const raw = progressInput.valueAsNumber;
          clearEditModes(state);
          const valid = Number.isInteger(raw) && raw >= 0 && raw <= 100;
          const trigger = progressTrigger(valid ? raw : task.progress);
          progressInput.replaceWith(trigger);
          if (restoreFocus) trigger.focus();
          if (!valid || raw === task.progress) return;
          void runMutation(() =>
            updateTask(task.id, {
              progress: raw,
              expectedVersion: resolveTaskVersion(task),
            }),
          );
        };
        const progressInput = el("input", {
          type: "number",
          cls: "prood-input prood-input-compact prood-inline-progress-input",
          val: state.progressDraft ?? String(task.progress),
          attrs: {
            "data-inline-progress-input": task.id,
            min: "0",
            max: "100",
            step: "1",
          },
          on: {
            keydown: (raw) => {
              const kb = raw as KeyboardEvent;
              if (isImeComposing(kb)) return;
              if (kb.key === "Escape") {
                committed = true;
                cancelCellEdit(kb, "progress");
              } else if (kb.key === "Enter") {
                kb.preventDefault();
                commitProgress(true);
              }
            },
            input: () => { state.progressDraft = progressInput.value; },
            blur: event => {
              // DOM replacement can fire blur while the old input is still connected.
              // Leave the draft for its replacement, including an empty numeric input.
              if ((event as FocusEvent).relatedTarget) commitProgress(false);
              else queueMicrotask(() => {
                if (progressInput.isConnected && state.editingProgressTaskId === task.id) commitProgress(false);
              });
            },
          },
        });
        scheduleFocus(progressInput);
        progressCellContent = progressInput;
      } else {
        progressCellContent = progressTrigger(task.progress);
      }
    }
    const progressCell = showProgressColumn
      ? el(
          "td",
          {
            cls: canWrite ? "prood-inline-cell prood-progress-cell" : "prood-progress-cell",
            attrs: {
              "data-label": t("list.col.progress"),
              "data-task-progress-cell": String(task.progress),
            },
          },
          progressCellContent,
        )
      : null;

    const addSubtaskBtn =
      canWrite && !sectionsBlocked
        ? el(
            "button",
            {
              type: "button",
              cls: "prood-icon-btn",
              attrs: {
                "data-inline-add-subtask": task.id,
                "aria-label": t("taskPane.addSubtask"),
                title: t("taskPane.addSubtask"),
              },
              on: {
                click: () => {
                  beginInsertion({
                    originId: task.id, groupKey: group.key, parentId: task.id, sectionId: task.sectionId,
                    beforeId: !state.searchOpen && manualSections ? subTasks[0]?.id : undefined,
                  });
                },
              },
            },
          )
        : null;

    const openTask = opts.onSelectTask ? el("button", {
      cls: "prood-icon-btn prood-list-open",
      attrs: { "data-list-open-task": task.id, "aria-label": t("aria.taskRow", { title: task.title }), title: t("aria.taskRow", { title: task.title }) },
      on: { click: () => {
        if (state.pendingOpenTimer !== null) {
          clearTimeout(state.pendingOpenTimer);
          state.pendingOpenTimer = null;
        }
        opts.onSelectTask?.(task.id);
      } },
    }) : null;
    addSubtaskBtn?.classList.add("prood-list-subtask-add");
    titleLine.append(el("span", { cls: "prood-row-actions" },
      addSubtaskBtn, reparent.trigger(task), openTask));
    if (hasSubtasks) {
      subToggleBtn?.setAttribute("title", t("list.subtaskCount", { count: subTasks.length }));
      titleContent.append(el("button", {
        type: "button", cls: "prood-list-child-count", disabled: state.searchOpen,
        attrs: { "data-subtask-count": task.id, "data-count": subTasks.length, "aria-label": t("list.subtaskCount", { count: subTasks.length }),
          "aria-expanded": String(!isParentCollapsed) },
        on: { click: () => subToggleBtn?.click() },
      }));
    }
    const siblingScope = scope.siblings.get(task.parentTaskId) ?? [];
    const siblingIndex = scope.positions.get(task.id) ?? -1;
    const moveSiblingTask = (direction: "up" | "down"): void => {
      if (state.searchOpen || !allowManualDnd || siblingIndex < 0) return;
      const swapIndex = direction === "up" ? siblingIndex - 1 : siblingIndex + 1;
      const targetSibling = siblingScope[swapIndex];
      if (!targetSibling) return;
      const neighbors = computeListDropNeighbors(
        siblingScope,
        task.id,
        targetSibling.id,
        direction === "up" ? "before" : "after",
      );
      if (!neighbors) return;
      moveListTask(task, neighbors);
    };
    if (allowManualDnd && siblingIndex >= 0) {
      moves.set(task.id, {
        up: siblingIndex > 0 ? () => moveSiblingTask("up") : undefined,
        down: siblingIndex < siblingScope.length - 1 ? () => moveSiblingTask("down") : undefined,
      });
    }

    const rowClasses = [
      opts.highlightedTaskId === task.id || opts.selectedTaskId === task.id
        ? "prood-row-highlight"
        : "",
      isChild ? "prood-subtask-row" : "",
    ]
      .filter(Boolean)
      .join(" ");

    const dataCellsByCol: Record<ListDataColumnId | "issueKey", HTMLElement | null> = {
      issueKey: keyCell,
      section: sectionCell,
      status: statusCell,
      assignee: assigneeCell,
      startOn: startCell,
      dueOn: dueCell,
      progress: progressCell,
    };
    const orderedRowCells = tableColumns.map(col => col.field
      ? customCell(opts, state, task, col.field, canWrite, runMutation)
      : dataCellsByCol[col.id as keyof typeof dataCellsByCol]);

    const row = el(
      "tr",
      {
        cls: rowClasses || undefined,
        attrs: {
          "data-task-row": task.id,
          "data-task-depth": depth,
          "data-completed": String(effectivelyCompleted),
          "data-task-kind": task.taskKind,
          ...(task.sectionId ? { "data-task-section-id": task.sectionId } : {}),
          ...(allowManualDnd ? { draggable: "true" } : {}),
          ...(opts.onSelectTask
            ? {
                tabindex: 0,
                "aria-label": t("aria.taskRow", { title: task.title }),
              }
            : {}),
        },
        on: opts.onSelectTask
          ? {
              click: (event) => {
                const target = event.target as Element | null;
                if (target?.closest("button, a, input, select, textarea, [data-list-grip]")) return;
                const cell = target?.closest("td.prood-inline-cell");
                if (cell && canWrite) {
                  cell.querySelector<HTMLButtonElement>("button[data-inline-edit-status], button[data-inline-edit-assignee], button[data-inline-edit-start], button[data-inline-edit-due], button[data-inline-edit-progress]")?.click();
                  return;
                }
                opts.onSelectTask!(task.id);
              },
              keydown: (event) => {
                if (
                  isImeComposing(event as KeyboardEvent) ||
                  event.target !== event.currentTarget
                ) {
                  return;
                }
                const kb = event as KeyboardEvent;
                if (kb.metaKey || kb.ctrlKey || kb.altKey) return;
                if (kb.key === "Enter" && !state.searchOpen && manualSections) {
                  event.preventDefault();
                  const beforeId = kb.shiftKey ? task.id : siblingScope[siblingIndex + 1]?.id;
                  beginInsertion({ originId: task.id, groupKey: group.key, parentId: task.parentTaskId,
                    sectionId: task.sectionId, beforeId });
                } else if (kb.key === "Enter" || kb.key === " ") {
                  event.preventDefault();
                  opts.onSelectTask!(task.id);
                }
              },
            }
          : undefined,
      },
      leadingCell,
      titleCell,
      ...orderedRowCells,
      columns.available && el("td", { cls: "prood-cf-end" }),
    );

    if (canWrite) {
      // Handle row gestures before a title or other display cell enters edit mode.
      const handleSelection = (event: MouseEvent) => {
        const gutter = (event.target as Element).closest("[data-list-gutter]");
        if (!gutter && !event.shiftKey && !event.metaKey && !event.ctrlKey) return;
        const control = (event.target as Element).closest("a,button,input,select,textarea,[contenteditable]");
        if (control && !control.matches(".prood-list-edit-value")) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        selectRow(task.id, event.shiftKey, `[data-task-row="${task.id}"]`);
      };
      row.addEventListener("click", handleSelection, true);
      // macOS sends contextmenu in place of click for Control + primary click.
      row.addEventListener("contextmenu", (event) => {
        if (event.ctrlKey) handleSelection(event);
        else if (!(event.target as Element).closest("input, select, textarea, a, [contenteditable]")) {
          event.preventDefault();
          reparent?.openMenu(task, event.clientX, event.clientY);
        }
      }, true);
      row.addEventListener("mousedown", (event) => {
        if (event.shiftKey && !(event.target as Element).closest("input,select,textarea,[contenteditable]")) {
          event.preventDefault(); // Keep Shift-click from selecting table text.
        }
      });
    }

    if (allowManualDnd) {
      row.addEventListener("dragstart", (event) => {
        if (event.target !== row && (event.target as Element | null)?.closest?.("button, input, select, textarea, a")) {
          event.preventDefault();
          return;
        }
        dragTaskId = task.id;
        reparent?.beginPaneDrop(task, row);
        event.dataTransfer?.setData("text/plain", task.id);
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
        row.classList.add("is-dragging");
      });
      row.addEventListener("dragend", () => {
        dragTaskId = null;
        row.classList.remove("is-dragging");
        clearDropMark();
      });
      registerDropTarget(row, (draggedTask, clientY) => {
        if (draggedTask.id === task.id) return null;
        if (
          ((layout.groupBy !== "section" && layout.groupBy !== "none") ||
            (layout.subGroupBy !== undefined && layout.subGroupBy !== "none")) &&
          !scope.positions.has(draggedTask.id)
        ) return null;
        const rect = row.getBoundingClientRect();
        const position =
          rect.height > 0 && clientY < rect.top + rect.height / 2
            ? "before"
            : "after";
        let effectiveTarget: TaskDto = task;
        let effectivePosition: "before" | "after" = position;
        if (
          draggedTask.parentTaskId === null &&
          effectiveTarget.parentTaskId !== null
        ) {
          let cur: TaskDto | undefined = effectiveTarget;
          const seen = new Set<TaskPublicId>();
          while (cur && cur.parentTaskId !== null && !seen.has(cur.id)) {
            seen.add(cur.id);
            cur = tasksById.get(cur.parentTaskId);
          }
          if (!cur || cur.parentTaskId !== null) return null;
          effectiveTarget = cur;
          effectivePosition = "after";
        }
        if (
          effectiveTarget.parentTaskId !== draggedTask.parentTaskId ||
          effectiveTarget.id === draggedTask.id
        ) {
          return null;
        }
        const dropScope = scope.siblings.get(draggedTask.parentTaskId) ?? [];
        const neighbors = computeListDropNeighbors(
          dropScope,
          draggedTask.id,
          effectiveTarget.id,
          effectivePosition,
        );
        if (!neighbors) return null;
        const sectionUpdate =
          layout.groupBy === "section" &&
          draggedTask.sectionId !== group.sectionId
            ? { sectionId: group.sectionId }
            : {};
        // The drop line follows the last real descendant, never a composer or footer.
        const markerId = effectivePosition === "after"
          ? subtreeEnds.get(effectiveTarget.id) ?? effectiveTarget.id
          : effectiveTarget.id;
        const marker = rowsById.get(markerId);
        if (!marker) return null;
        return { row: marker, edge: effectivePosition, update: { ...neighbors, ...sectionUpdate } };
      });
    }

    rowsById.set(task.id, row);
    return row;
  }

  // A search temporarily reveals collapsed branches. Keep the normal rows,
  // their editors and their original order mounted throughout.
  const revealForSearch: Array<() => void> = [];
  // References open the primary TaskPane. Keep them out of selection, bulk
  // actions, drag handles and the target project's status/section editors.
  function placementRow(item: TaskPlacementDto): HTMLTableRowElement {
    const sectionName = layout.groupBy !== "section" && item.sectionId
      ? sectionById.get(item.sectionId)?.name : null;
    const values: Record<ListDataColumnId, string> = {
      section: sectionName ?? unsectionedLabel,
      status: t(item.completed ? "dashboard.completion.completed" : "dashboard.completion.open"),
      assignee: item.assigneeDisplayName ?? item.assigneeId ?? t("taskPane.unassigned"),
      dueOn: item.dueOn ?? "—", startOn: item.startOn ?? "—", progress: "—",
    };
    return el("tr", { attrs: { "data-placement": item.taskId } },
      el("td", { cls: "prood-linked-check" }, completionMark(item.completed, t)),
      el("td", { cls: "prood-col-title" },
        el("div", { cls: "prood-placement-row" },
          el("button", {
            cls: "prood-portfolios-project-link", text: item.title,
            id: `placement-open-${item.taskId}`,
            on: { click: () => opts.onSelectTask?.(item.taskId) },
          }),
          !showStatusColumn && el("span", {
            cls: "prood-badge",
            text: t(item.completed ? "dashboard.completion.completed" : "dashboard.completion.open"),
          }),
          el("span", {
            cls: "prood-muted",
            text: [t("placement.primary"), item.sourceProjectName, showSectionColumn ? null : sectionName].filter(Boolean).join(" · "),
          }),
          item.canRemove && canWrite && el("button", {
            cls: "prood-btn-secondary prood-btn-compact",
            attrs: { "data-placement-remove": item.taskId, "aria-label": t("placement.remove"), title: t("placement.remove") },
            text: "×",
            on: { click: () => void runMutation(() => changeTaskPlacement(item.taskId, {
              projectId: project.id, action: "remove", createdAt: item.createdAt, expectedVersion: item.version,
            })) },
          }),
        ),
      ),
      ...tableColumns.map(col => el("td", {
        attrs: { "data-list-col": col.id, "data-label": col.name },
        text: col.field || col.id === "issueKey" ? "—" : values[col.id as ListDataColumnId],
      })),
      columns.available && el("td", { cls: "prood-cf-end" }),
    );
  }

  const temporaryRows: HTMLElement[] = [];
  const bodies: HTMLElement[] = [];
  for (const group of groups) {
    const links = layout.groupBy === "section" ? bySection.get(group.key) ?? [] : [];
    const tbody = el("tbody", {
      attrs: { "data-list-group": group.key },
    });
    const collapseKey = `${layout.groupBy}:${group.key}`;
    const isGroupCollapsed =
      showSectionChrome && state.collapsedGroups.has(collapseKey);

    const openFooter = () => beginInsertion({
      originId: null, groupKey: group.key, parentId: null, sectionId: group.sectionId,
    });
    if (showSectionChrome) {
      const headerRow = buildSectionHeaderRow({
        project,
        group,
        sections,
        movableSections,
        unsectioned: layout.groupBy === "section" ? opts.unsectioned : undefined,
        state,
        colSpan,
        collapseKey,
        isGroupCollapsed,
        canWrite,
        sectionsBlocked,
        resolveSectionVersion,
        t,
        formatTaskCount: (n) => formatTaskCount(n + links.length),
        runMutation,
        rerenderContainer,
      });

      if (canWrite && !sectionsBlocked && layout.groupBy === "section") {
        const add = el("button", {
          type: "button", cls: "prood-section-toggle",
          attrs: { "data-section-add-task": group.key, "aria-label": t("sections.addTask"), title: t("sections.addTask") },
          text: "+",
          on: { click: () => {
            const first = group.tasks.find(task => !task.parentTaskId);
            if (!state.searchOpen && first && manualSections) {
              beginInsertion({ originId: first.id, groupKey: group.key, parentId: null, sectionId: group.sectionId, beforeId: first.id });
            } else {
              openFooter();
            }
          } },
        });
        const header = headerRow.querySelector(".prood-section-header-left");
        header?.insertBefore(add, header.querySelector("[data-section-actions]"));
      }
      if (allowManualDnd && layout.groupBy === "section") {
        registerDropTarget(headerRow, (dragged) => {
          if (dragged.parentTaskId !== null) return null;
          const roots = group.tasks.filter((item) => item.parentTaskId === null);
          const neighbors = computeListDropNeighbors(roots, dragged.id, null, "end");
          if (!neighbors) return null;
          const visibleRows = tbody.querySelectorAll<HTMLElement>("[data-task-row]");
          return {
            row: visibleRows[visibleRows.length - 1] ?? headerRow,
            edge: "after",
            update: { ...neighbors, sectionId: group.sectionId },
          };
        });
      }

      tbody.appendChild(headerRow);
    }

    const populateGroup = (temporary: boolean) => {
      const renderedIds = new Set<TaskPublicId>();
      const childFooters = new Map<TaskPublicId, HTMLTableRowElement>();
      const appendScope = (unsorted: readonly TaskDto[]) => {
        const items = columns.ordered(unsorted);
        const scope = indexScope(items);
        const appendTaskSubtree = (task: TaskDto, depth: number, before?: ChildNode | null): void => {
          const extra = temporary || before !== undefined;
          if (rowsById.has(task.id)) return;
          const row = buildTaskRow(task, group, scope, depth);
          tbody.insertBefore(row, before ?? null);
          if (extra) temporaryRows.push(row);
          else {
            renderedIds.add(task.id);
            visibleTaskIds.push(task.id);
          }
          const children = scope.siblings.get(task.id);
          if (!children?.length) return;
          if (!extra && !isParentExpanded(task.id)) {
            revealForSearch.push(() => {
              const next = row.nextSibling;
              for (const child of children) appendTaskSubtree(child, depth + 1, next);
            });
            return;
          }
          for (const child of children) appendTaskSubtree(child, depth + 1, before);
          if (extra) return;
          subtreeEnds.set(task.id, visibleTaskIds[visibleTaskIds.length - 1]!);
          if (!canWrite || sectionsBlocked) return;
          const footer = el("tr", {
            cls: "prood-list-add-row prood-child-footer",
            attrs: { "data-subtask-footer": task.id },
          }, el("td", { attrs: { colspan: colSpan } },
            el("button", {
              cls: "prood-list-add-trigger",
              text: t("taskPane.addSubtask"),
              attrs: {
                "data-subtask-quick-open": task.id,
                "aria-label": t("list.addSubtaskTo", { title: task.title }),
              },
              on: { click: () => beginInsertion({
                originId: null, groupKey: group.key, parentId: task.id, sectionId: task.sectionId,
              }) },
            }),
          ));
          footer.style.setProperty("--prood-child-indent", `${(depth + 1) * 1.25}rem`);
          childFooters.set(task.id, footer);
          tbody.appendChild(footer);
        };
        for (const task of items) {
          if (!task.parentTaskId || !scope.positions.has(task.parentTaskId)) appendTaskSubtree(task, 0);
        }
      };
      const subGroups = subGroupTasksForView(
        group.tasks,
        project,
        layout,
        i18n,
        opts.asOfDate || opts.filters?.asOfDate,
        opts.workspaceTimezone,
      );
      if (subGroups) {
        for (const sub of subGroups) {
          const heading = el(
            "tr",
            {
              cls: "prood-subgroup-row",
              attrs: { "data-list-subgroup": `${group.key}:${sub.key}` },
            },
            el("td", {
              attrs: { colspan: colSpan },
              text: `${sub.label} (${formatTaskCount(sub.tasks.length)})`,
            }),
          );
          tbody.appendChild(heading);
          if (temporary) temporaryRows.push(heading);
          appendScope(sub.tasks);
        }
      } else {
        appendScope(group.tasks);
      }

      for (const item of links) {
        const row = placementRow(item);
        tbody.append(row);
        if (temporary) temporaryRows.push(row);
      }
      if (canWrite && !temporary) {
        const footer = !sectionsBlocked && layout.groupBy === "section"
          ? el("tr", { cls: "prood-list-add-row" },
              el("td", { attrs: { colspan: colSpan } },
                el("button", {
                  cls: "prood-list-add-trigger",
                  attrs: { "data-section-quick-open": group.key, "aria-label": group.label + " " + t("list.tools.add") },
                  text: t("list.tools.add"), on: { click: openFooter },
                }),
              ),
            )
          : null;
        if (footer) tbody.append(footer);
        const insertions = new Set([...state.sectionSubmissions].map(item => item.insertion));
        if (state.insertion) insertions.add(state.insertion);
        for (const insertion of insertions) {
          if (insertion.groupKey !== group.key) continue;
          const parent = insertion.parentId ? tasksById.get(insertion.parentId) : undefined;
          if (insertion.originId === insertion.parentId && parent && !isParentExpanded(parent.id)) continue;
          const targetFooter = insertion.parentId ? childFooters.get(insertion.parentId) ?? null : footer;
          if (insertion.originId ? !renderedIds.has(insertion.originId) : !targetFooter) continue;
          appendSectionQuickAdd(tbody, group, colSpan, state, opts, insertion, targetFooter, parent);
        }
      }
    };
    if (isGroupCollapsed) revealForSearch.push(() => populateGroup(true));
    else populateGroup(false);

    bodies.push(tbody);
  }

  const hasNumericCfColumn = columns.shown.some((c) => c.field.fieldType === "number");
  let cfFooter: HTMLElement | null = null;
  let refreshCfFooter: ((visibleIds?: ReadonlySet<string>) => void) | null = null;
  if (hasNumericCfColumn) {
    type AggMode = "sum" | "avg" | "min" | "max";
    const aggKey = `prood:list-cf-agg:${project.id}`;
    let aggMode: AggMode = "sum";
    try {
      const saved = localStorage.getItem(aggKey);
      if (saved === "sum" || saved === "avg" || saved === "min" || saved === "max") {
        aggMode = saved;
      }
    } catch { /* optional */ }
    const displayedTasks = (() => {
      const seen = new Set<string>();
      const out: TaskDto[] = [];
      for (const task of tasks) {
        if (!opts.filters?.includeSubtasks && task.parentTaskId !== null) continue;
        if (seen.has(task.id)) continue;
        seen.add(task.id);
        out.push(task);
      }
      return out;
    })();
    const modeSelect = el(
      "select",
      {
        cls: "prood-select prood-select-compact",
        attrs: {
          "data-testid": "list-cf-footer-mode",
          "aria-label": t("list.cfFooter.mode"),
        },
      },
      ...(["sum", "avg", "min", "max"] as const).map((m) =>
        el("option", {
          val: m,
          selected: m === aggMode,
          text: t(`list.cfFooter.${m}` as MessageKey),
        }),
      ),
    );
    const cellNodes = new Map<string, HTMLElement>();
    let lastVisibleIds: ReadonlySet<string> | undefined;
    const paintFooterValues = (visibleIds?: ReadonlySet<string>) => {
      lastVisibleIds = visibleIds;
      const scopeTasks = visibleIds
        ? displayedTasks.filter((task) => visibleIds.has(task.id))
        : displayedTasks;
      for (const col of columns.prefs.visible) {
        const def = col.field;
        if (!def || def.fieldType !== "number") continue;
        const cell = cellNodes.get(def.id);
        if (!cell) continue;
        const agg = aggregateNumericFieldValues(
          scopeTasks.map((task) => {
            const v = task.customFields?.[def.id];
            return typeof v === "number" ? v : null;
          }),
        );
        const val =
          agg.populatedCount === 0
            ? null
            : aggMode === "sum"
              ? agg.sum
              : aggMode === "avg"
                ? agg.avg
                : aggMode === "min"
                  ? agg.min
                  : agg.max;
        const formatted = val === null ? "—" : formatCustomFieldNumber(val, def.unit);
        cell.replaceChildren(
          el("strong", {
            cls: "prood-list-cf-footer-val",
            attrs: { "data-list-cf-agg": def.id },
            text: formatted,
          }),
          el("span", {
            cls: "prood-muted prood-list-cf-footer-meta",
            attrs: {
              title: `${t("list.cfFooter.scope", { populated: agg.populatedCount, total: agg.totalCount })} · ${t("list.cfFooter.emptyCount", { empty: agg.emptyCount })}`,
            },
            text: `${agg.populatedCount}/${agg.totalCount}`,
          }),
        );
      }
    };
    refreshCfFooter = paintFooterValues;
    modeSelect.addEventListener("change", () => {
      aggMode = modeSelect.value as AggMode;
      try { localStorage.setItem(aggKey, aggMode); } catch { /* optional */ }
      paintFooterValues(lastVisibleIds);
    });
    const footerCells: HTMLElement[] = [
      el("th", { cls: "prood-col-select", attrs: { scope: "row", "aria-label": t("list.cfFooter.caption") } }),
    ];
    let placedModeSelect = false;
    for (const col of columns.prefs.visible) {
      const def = col.field;
      if (def && def.fieldType === "number") {
        const td = el("td", {
          cls: "prood-list-cf-footer-cell",
          attrs: { "data-list-cf-footer-col": def.id },
        });
        cellNodes.set(def.id, td);
        footerCells.push(td);
      } else if (!placedModeSelect) {
        placedModeSelect = true;
        footerCells.push(
          el(
            "td",
            { cls: "prood-list-cf-footer-label" },
            el("span", { cls: "prood-muted", text: t("list.cfFooter.mode") }),
            modeSelect,
          ),
        );
      } else {
        footerCells.push(el("td", { cls: "prood-list-cf-footer-spacer" }));
      }
    }
    if (columns.available) {
      footerCells.push(el("td", { cls: "prood-cf-end" }));
    }
    cfFooter = el(
      "tfoot",
      {
        cls: "prood-list-cf-footer",
        attrs: { "data-testid": "list-cf-footer" },
      },
      el("tr", {}, ...footerCells),
    );
    paintFooterValues();
  }

  const linkedRows = layout.groupBy !== "section" && placements.length
    ? el("tbody", {}, ...placements.map(placementRow)) : null;
  const table = el(
    "table",
    { cls: "prood-table", attrs: { "data-has-cf-columns": !!columns.shown.length } },
    el("caption", {
      id: "prood-task-table-caption",
      cls: "prood-sr-only",
      text: t("task.tableCaption"),
    }),
    el("thead", {}, el("tr", {}, ...headCells)),
    ...bodies,
    linkedRows,
    cfFooter,
  );

  sizeListTable(table, columns.prefs, columns.available);
  if (canWrite && !sectionsBlocked && layout.groupBy === "section") {
    bindSectionDrag(table, project, movableSections, runMutation, () => opts.onRefresh?.());
  }
  if (allowManualDnd) {
    const holdRows = () => {
      const viewport = table.closest<HTMLElement>("[data-list-scroll]");
      if (viewport) holdRender(viewport, "drag");
    };
    table.addEventListener("mousedown", event => {
      if (event.button === 0 && !state.searchOpen &&
          (event.target as Element).closest("[data-list-grip]")) holdRows();
    });
    table.addEventListener("dragstart", event => {
      if (dragTaskId && !event.defaultPrevented) holdRows();
    });
  }
  table.addEventListener("dragstart", event => {
    if (!state.searchOpen) return;
    event.preventDefault();
    event.stopPropagation();
  }, true);
  bindListNavigation(table, {
    container, state, visibleTaskIds, rowsById, canWrite, refresh: paintSelection,
    moveSibling: (id, direction) => moves.get(id)?.[direction]?.(),
    selectRange: id => selectRow(id, true, `[data-task-row="${id}"]`),
  });

  container.appendChild(
    el(
      "div",
      {
        cls: "prood-table-wrap",
        attrs: {
          tabindex: 0,
          role: "region",
          "aria-labelledby": "prood-task-table-caption",
          "data-list-scroll": project.id,
        },
      },
      table,
    ),
  );

  if (canWrite && !sectionsBlocked) {
    appendAddSectionControl(
      container,
      project,
      state,
      t,
      rerenderContainer,
      runMutation,
    );
  }

  const normalIds = [...visibleTaskIds];
  let allIds = normalIds;
  let searching = false;
  let painted = new Set<TaskPublicId>();
  const emptySearch = el("p", { cls: "prood-count", text: t("list.tools.noMatches"), attrs: { role: "status", hidden: true } });
  container.append(emptySearch);

  // Keep the live region mounted across changes so assistive technology hears each count.
  const selectionStatus = el("span", {
    cls: "prood-sr-only", attrs: { role: "status", "aria-atomic": "true", "data-list-selection-status": true },
  });
  if (canWrite) container.append(selectionStatus);
  function paintSelection(focusSelector?: string) {
    const visible = new Set(visibleTaskIds);
    const selected = state.selectedTaskIds;
    for (const id of selected) {
      if (!visible.has(id)) {
        selected.delete(id);
        state.bulkConfirmDelete = false;
      }
    }
    if (state.selectionAnchor && !visible.has(state.selectionAnchor)) state.selectionAnchor = null;
    for (const id of new Set([...painted, ...selected])) {
      const row = rowsById.get(id);
      const active = selected.has(id);
      if (!row || active === painted.has(id)) continue;
      row.classList.toggle("is-selected", active);
      const task = tasksById.get(id)!;
      const label = t("aria.taskRow", { title: task.title });
      row.setAttribute("aria-label", active ? label + ", " + t("list.tools.selected") : label);
    }
    if (selected.size !== painted.size) {
      selectionStatus.textContent = t("bulk.selectedCount", { count: selected.size });
    }
    painted = new Set(selected);
    container.querySelector(".prood-bulk-dock")?.remove();
    if (canWrite && selected.size) {
      container.append(el("div", { cls: "prood-bulk-dock" }, buildBulkActionBar({
        project, tasks, sections, sectionsBlocked, state, t, opts, runMutation, visibleTaskIds,
        rerenderContainer: paintSelection,
        selectAll: () => {
          for (const id of visibleTaskIds) selected.add(id);
          state.bulkConfirmDelete = false;
          paintSelection("[data-bulk-more]");
        },
      })));
    }
    if (focusSelector) {
      const target = container.querySelector<HTMLElement>(focusSelector);
      target?.focus({ preventScroll: true });
      target?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    }
  }

  const hiddenForSearch: HTMLElement[] = [];
  function setSearchMode(open: boolean) {
    searching = open;
    if (open) {
      for (const reveal of revealForSearch) reveal();
      if (temporaryRows.length) {
        allIds = Array.from(table.querySelectorAll<HTMLElement>("[data-task-row]"),
          row => row.dataset.taskRow as TaskPublicId);
      }
    } else {
      for (const row of temporaryRows) {
        const id = row.dataset.taskRow as TaskPublicId | undefined;
        if (id) {
          rowsById.delete(id);
          moves.delete(id);
        }
        row.remove();
      }
      temporaryRows.length = 0;
      allIds = normalIds;
    }
    if (open) {
      for (const control of table.querySelectorAll<HTMLElement>(
        "[data-list-grip], [data-section-grip], [data-subtask-footer]",
      )) {
        if (control.hidden) continue;
        hiddenForSearch.push(control);
        control.hidden = true;
      }
    } else {
      for (const control of hiddenForSearch) control.hidden = false;
      hiddenForSearch.length = 0;
    }
    for (const button of table.querySelectorAll<HTMLButtonElement>(
      "[data-section-collapse], [data-subtask-toggle], [data-subtask-count]",
    )) {
      button.disabled = open;
      const section = button.dataset.sectionCollapse;
      const expanded = open || (section !== undefined
        ? !state.collapsedGroups.has(layout.groupBy + ":" + section)
        : isParentExpanded((button.dataset.subtaskToggle ?? button.dataset.subtaskCount) as TaskPublicId));
      button.setAttribute("aria-expanded", String(expanded));
      if (section !== undefined) button.textContent = expanded ? "▾" : "▸";
      else if (button.hasAttribute("data-subtask-toggle")) {
        button.setAttribute("aria-label", t(expanded ? "list.collapseSubtasks" : "list.expandSubtasks"));
        button.replaceChildren(makeSvgIcon(expanded ? "M4 6l4 4 4-4" : "M6 4l4 4-4 4") ?? "");
      }
    }
  }

  // Keep the input and its IME composition mounted while narrowing the loaded rows.
  updateSearch = () => {
    if (searching !== state.searchOpen) setSearchMode(state.searchOpen);
    const query = state.searchText.trim().toLocaleLowerCase();
    const matches = new Set<TaskPublicId>();
    if (query) {
      for (const task of tasks) {
        if (!task.title.toLocaleLowerCase().includes(query)) continue;
        let id: TaskPublicId | null = task.id;
        while (id && !matches.has(id)) {
          matches.add(id);
          id = tasksById.get(id)?.parentTaskId ?? null;
        }
      }
    }
    visibleTaskIds.length = 0;
    for (const id of allIds) {
      const hidden = !!query && !matches.has(id);
      const row = rowsById.get(id)!;
      if (row.hidden !== hidden) row.hidden = hidden;
      if (!hidden) visibleTaskIds.push(id);
    }
    let matchedLinks = 0;
    if (placements.length) {
      for (const row of table.querySelectorAll<HTMLElement>("[data-placement]")) {
        const title = row.querySelector("button")?.textContent ?? "";
        row.hidden = !!query && !title.toLocaleLowerCase().includes(query);
        if (!row.hidden) matchedLinks++;
      }
    }
    for (const [index, body] of bodies.entries()) {
      const group = groups[index]!;
      const total = query
        ? body.querySelectorAll("[data-task-row]:not([hidden]), [data-placement]:not([hidden])").length
        : group.tasks.length + (layout.groupBy === "section" ? bySection.get(group.key)?.length ?? 0 : 0);
      body.hidden = !!query && total === 0;
      const badge = body.querySelector(".prood-section-header-left .prood-badge");
      if (badge) badge.textContent = formatTaskCount(total);
      let showHeader = false;
      for (let i = body.children.length - 1; i >= 0; i--) {
        const item = body.children[i] as HTMLElement;
        if (item.hasAttribute("data-list-subgroup")) {
          item.hidden = !!query && !showHeader;
          showHeader = false;
        } else if (item.hasAttribute("data-task-row") && !item.hidden) showHeader = true;
      }
    }
    emptySearch.hidden = !searching || visibleTaskIds.length + matchedLinks > 0;
    if (countEl) {
      const count = searching ? visibleTaskIds.length + matchedLinks : tasks.length + placements.length;
      countEl.textContent = searching ? formatTaskCount(count) : summary;
      countEl.dataset.taskCount = String(count);
    }
    refreshCfFooter?.(query ? new Set(visibleTaskIds) : undefined);
    paintSelection();
    opts.onVisibleTaskIdsChange?.([...visibleTaskIds]);
  };
  if (state.searchOpen) updateSearch();
  else {
    paintSelection();
    opts.onVisibleTaskIdsChange?.(visibleTaskIds);
  }
  return container;
}
