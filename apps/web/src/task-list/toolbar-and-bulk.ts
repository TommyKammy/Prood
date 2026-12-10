import type {
  BulkTaskEditRequest,
  ProjectDto,
  ProjectSectionDto,
  ProjectViewLayoutDto,
  TaskDto,
} from "@prood/contracts";
import {
  MAX_BULK_TASK_IDS,
  PROJECT_VIEW_SUB_GROUP_BY_VALUES,
  type ProjectViewColumnId,
  type ProjectViewGroupBy,
  type ProjectViewSortBy,
  type ProjectViewSubGroupBy,
  type SectionId,
  type StatusId,
  type TaskPublicId,
} from "@prood/domain";
import { el } from "../dom.js";
import type { I18nInstance } from "../i18n/messages.js";
import { isDialogEvent, isImeComposing } from "../ime.js";
import type { MessageKey } from "../i18n/messages.js";
import {
  bulkEditProjectTasks,
  downloadCsvExport,
  generateCsvExport,
  importTasksCsv,
  loadProjectMembersCached,
  peekProjectMembersCached,
  startCsvExport,
} from "../task-api.js";
import {
  advanceMutationVersions,
  isListStateCurrent,
  scheduleFocus,
  type ListViewLocalState,
  type RunListMutation,
  type TaskListViewOptions,
} from "./state.js";
import { resolveOrderedListColumns } from "../workspace/task-view-model.js";

/** Renders the List toolbar (`groupBy`, `sortBy`, subtasks expand/collapse, Columns, CSV, `?`) and binds popover dismiss. */
export function buildListToolbar(params: {
  state: ListViewLocalState;
  project?: ProjectDto;
  canWrite?: boolean;
  layout: Required<Pick<ProjectViewLayoutDto, "groupBy" | "sortBy" | "sortDir" | "subtasksExpanded">> &
    ProjectViewLayoutDto;
  hiddenColumns: ReadonlySet<ProjectViewColumnId>;
  t: I18nInstance["t"];
  emitLayout: (patch: Partial<ProjectViewLayoutDto>) => void;
  rerenderContainer: () => void;
  onRefresh?: () => void;
  onOpenShortcuts?: () => void;
}): HTMLElement {
  const { state, project, canWrite, layout, hiddenColumns, t, emitLayout, rerenderContainer, onRefresh } = params;
  const rerenderNow = () => (state.rerenderLatest ?? rerenderContainer)();

  async function runCsvExport(): Promise<void> {
    if (!project || state.csvBusy) return;
    state.csvBusy = true;
    state.csvNotice = "";
    state.csvError = "";
    rerenderNow();

    const startRes = await startCsvExport(project.id);
    if (!isListStateCurrent(state)) return;
    if (!startRes.ok) {
      state.csvBusy = false;
      state.csvError = t(startRes.messageKey as MessageKey);
      rerenderNow();
      return;
    }

    const { exportJob, downloadToken } = startRes.data;
    const genRes = await generateCsvExport(project.id, exportJob.id, downloadToken);
    if (!isListStateCurrent(state)) return;
    if (!genRes.ok) {
      state.csvBusy = false;
      state.csvError = t(genRes.messageKey as MessageKey);
      rerenderNow();
      return;
    }

    const dlRes = await downloadCsvExport(project.id, exportJob.id, downloadToken);
    if (!isListStateCurrent(state)) return;
    state.csvBusy = false;
    if (!dlRes.ok) {
      state.csvError = t(dlRes.messageKey as MessageKey);
      rerenderNow();
      return;
    }

    if (typeof document !== "undefined" && typeof URL.createObjectURL === "function") {
      const url = URL.createObjectURL(dlRes.data.blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = dlRes.data.filename;
      link.className = "prood-sr-only-input";
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    state.csvNotice = t("list.csv.exported", {
      count: genRes.data.exportJob.rowCount,
    });
    rerenderNow();
  }

  let importControl: Node | null = null;
  if (project && canWrite && project.archivedAt === null) {
    const fileInput = el("input", {
      type: "file",
      cls: "prood-sr-only-input",
      attrs: {
        accept: ".csv,text/csv",
        "aria-label": t("list.csv.import"),
        "data-list-csv-import-input": true,
      },
    });
    fileInput.addEventListener("change", () => {
      const selectedFile = fileInput.files?.[0];
      fileInput.value = "";
      if (!selectedFile || state.csvBusy) return;
      void (async () => {
        state.csvBusy = true;
        state.csvNotice = "";
        state.csvError = "";
        rerenderNow();
        const res = await importTasksCsv(project.id, selectedFile);
        if (!isListStateCurrent(state)) return;
        state.csvBusy = false;
        if (!res.ok) {
          const detailErrors = Array.isArray(res.details?.errors)
            ? (res.details.errors as Array<{ row?: number; field?: string; message?: string }>)
            : [];
          const firstDetail = detailErrors[0];
          const reason = firstDetail?.message
            ? t("list.csv.rowError", {
                row: firstDetail.row ?? 1,
                field: firstDetail.field ?? "csv",
                message: firstDetail.message,
              })
            : t(res.messageKey as MessageKey);
          state.csvError = t("list.csv.importError", { message: reason });
          rerenderNow();
          return;
        }
        state.csvNotice = t("list.csv.imported", {
          count: res.data.importedCount,
        });
        rerenderNow();
        onRefresh?.();
      })();
    });
    importControl = el(
      "span",
      { cls: "prood-toolbar-item" },
      el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        disabled: state.csvBusy,
        attrs: { "data-list-csv-import": true },
        text: state.csvBusy ? t("list.csv.importing") : t("list.csv.import"),
        on: { click: () => fileInput.click() },
      }),
      fileInput,
    );
  }

  const activeSubGroupBy: ProjectViewSubGroupBy = layout.subGroupBy ?? "none";
  const activeShowEmptyGroups = layout.showEmptyGroups !== false;

  const groupSelect = el(
    "select",
    {
      cls: "prood-select prood-select-compact",
      attrs: {
        "data-list-group-by": true,
        "aria-label": t("list.groupByLabel"),
      },
      on: {
        change: () => {
          const nextGroup = groupSelect.value as ProjectViewGroupBy;
          const resetSub =
            nextGroup === "none" || nextGroup === activeSubGroupBy;
          emitLayout({
            groupBy: nextGroup,
            ...(resetSub ? { subGroupBy: "none" } : {}),
          });
        },
      },
    },
    ...(["section", "status", "assignee", "due", "none"] as ProjectViewGroupBy[]).map(
      (axis) =>
        el("option", {
          val: axis,
          selected: layout.groupBy === axis,
          text: t(`list.groupBy.${axis}`),
        }),
    ),
  );

  const subGroupSelect = el(
    "select",
    {
      cls: "prood-select prood-select-compact",
      disabled: layout.groupBy === "none",
      attrs: {
        "data-list-subgroup-by": true,
        "aria-label": t("list.subGroupByLabel"),
      },
      on: {
        change: () =>
          emitLayout({
            subGroupBy: subGroupSelect.value as ProjectViewSubGroupBy,
          }),
      },
    },
    ...PROJECT_VIEW_SUB_GROUP_BY_VALUES.map((axis) =>
      el("option", {
        val: axis,
        disabled: axis !== "none" && axis === layout.groupBy,
        selected: activeSubGroupBy === axis,
        text: t(`list.subGroupBy.${axis}`),
      }),
    ),
  );

  const showEmptyGroupsCheckbox = el("input", {
    type: "checkbox",
    checked: activeShowEmptyGroups,
    attrs: { "data-list-show-empty-groups": true },
    on: {
      change: () =>
        emitLayout({ showEmptyGroups: showEmptyGroupsCheckbox.checked }),
    },
  });

  const sortSelect = el(
    "select",
    {
      cls: "prood-select prood-select-compact",
      attrs: {
        "data-list-sort-by": true,
        "aria-label": t("list.sortByLabel"),
      },
      on: {
        change: () =>
          emitLayout({ sortBy: sortSelect.value as ProjectViewSortBy }),
      },
    },
    ...(
      [
        "manual",
        "due",
        "start",
        "assignee",
        "status",
        "progress",
        "title",
        "createdAt",
        "updatedAt",
        "completedAt",
      ] as ProjectViewSortBy[]
    ).map((field) =>
      el("option", {
        val: field,
        selected: layout.sortBy === field,
        text: t(`list.sortBy.${field}`),
      }),
    ),
  );

  const toggleColumnsMenu = el("div", {
    cls: "prood-columns-popover",
    attrs: { "data-list-columns-menu": true, hidden: !state.columnsMenuOpen },
  });
  toggleColumnsMenu.appendChild(
    el("p", {
      cls: "prood-column-config-heading",
      text: t("list.columnsOrderHeading"),
    }),
  );
  const toggleableColumns = resolveOrderedListColumns(layout.columnOrder);
  const moveColumn = (index: number, delta: -1 | 1) => {
    const nextIndex = index + delta;
    if (nextIndex < 0 || nextIndex >= toggleableColumns.length) return;
    const nextOrder = [...toggleableColumns];
    [nextOrder[index], nextOrder[nextIndex]] = [
      nextOrder[nextIndex]!,
      nextOrder[index]!,
    ];
    emitLayout({ columnOrder: nextOrder });
  };
  toggleableColumns.forEach((colId, index) => {
    const visible = !hiddenColumns.has(colId);
    const colLabel = t(`list.col.${colId}`);
    const checkbox = el("input", {
      type: "checkbox",
      checked: visible,
      attrs: { "data-list-column-toggle": colId },
      on: {
        change: () => {
          const next = new Set(hiddenColumns);
          if (checkbox.checked) next.delete(colId);
          else next.add(colId);
          emitLayout({ hiddenColumns: [...next] });
        },
      },
    });
    toggleColumnsMenu.appendChild(
      el(
        "div",
        { cls: "prood-column-config-row", attrs: { "data-list-column-row": colId } },
        el(
          "label",
          { cls: "prood-checkbox-row" },
          checkbox,
          el("span", { text: colLabel }),
        ),
        el(
          "span",
          { cls: "prood-column-order-btns" },
          el("button", {
            type: "button",
            cls: "prood-icon-btn",
            disabled: index === 0,
            attrs: {
              "data-list-column-move-up": colId,
              "aria-label": `${t("list.columnMoveUp")}: ${colLabel}`,
              title: t("list.columnMoveUp"),
            },
            text: "↑",
            on: { click: () => moveColumn(index, -1) },
          }),
          el("button", {
            type: "button",
            cls: "prood-icon-btn",
            disabled: index === toggleableColumns.length - 1,
            attrs: {
              "data-list-column-move-down": colId,
              "aria-label": `${t("list.columnMoveDown")}: ${colLabel}`,
              title: t("list.columnMoveDown"),
            },
            text: "↓",
            on: { click: () => moveColumn(index, 1) },
          }),
        ),
      ),
    );
  });

  const columnsToggleBtn = el("button", {
    type: "button",
    cls: "prood-btn-secondary prood-btn-compact",
    attrs: {
      "data-list-columns-toggle": true,
      "aria-expanded": String(state.columnsMenuOpen),
    },
    text: t("list.columnsButton"),
    on: {
      click: (event) => {
        event.stopPropagation();
        state.columnsMenuOpen = !state.columnsMenuOpen;
        rerenderContainer();
      },
    },
  });
  const columnsWrap = el(
    "div",
    { cls: "prood-columns-popover-wrap" },
    columnsToggleBtn,
    toggleColumnsMenu,
  );

  state.columnsMenuCleanup?.();
  state.columnsMenuCleanup = null;
  if (state.columnsMenuOpen && typeof document !== "undefined") {
    const closeColumnsMenu = (refocus: boolean) => {
      state.columnsMenuOpen = false;
      state.columnsMenuCleanup?.();
      state.columnsMenuCleanup = null;
      rerenderContainer();
      if (refocus) {
        const liveToggle = document.querySelector<HTMLElement>(
          "[data-list-columns-toggle]",
        );
        if (liveToggle) scheduleFocus(liveToggle);
      }
    };
    const onPointerDown = (event: Event) => {
      if (!columnsWrap.isConnected) {
        state.columnsMenuCleanup?.();
        state.columnsMenuCleanup = null;
        return;
      }
      const target = event.target as Node | null;
      if (target && columnsWrap.contains(target)) return;
      closeColumnsMenu(false);
    };
    const onKeyDown = (event: Event) => {
      if (!columnsWrap.isConnected) {
        state.columnsMenuCleanup?.();
        state.columnsMenuCleanup = null;
        return;
      }
      const kb = event as KeyboardEvent;
      if (
        kb.key === "Escape" &&
        !isImeComposing(kb) &&
        !isDialogEvent(kb, toggleColumnsMenu)
      ) {
        kb.preventDefault();
        kb.stopPropagation();
        closeColumnsMenu(true);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    state.columnsMenuCleanup = () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }

  return el(
    "div",
    { cls: "prood-list-toolbar", attrs: { "data-list-toolbar": true } },
    el(
      "label",
      { cls: "prood-toolbar-item" },
      el("span", { cls: "prood-label", text: t("list.groupByLabel") }),
      groupSelect,
    ),
    el(
      "label",
      { cls: "prood-toolbar-item" },
      el("span", { cls: "prood-label", text: t("list.subGroupByLabel") }),
      subGroupSelect,
    ),
    el(
      "label",
      { cls: "prood-checkbox-row prood-toolbar-item" },
      showEmptyGroupsCheckbox,
      el("span", { text: t("list.showEmptyGroups") }),
    ),
    el(
      "label",
      { cls: "prood-toolbar-item" },
      el("span", { cls: "prood-label", text: t("list.sortByLabel") }),
      sortSelect,
    ),
    el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      disabled: layout.sortBy === "manual",
      attrs: {
        "data-list-sort-dir": layout.sortDir,
        "aria-label": t("list.sortDirToggle"),
      },
      text: layout.sortDir === "asc" ? "↑" : "↓",
      on: {
        click: () =>
          emitLayout({ sortDir: layout.sortDir === "asc" ? "desc" : "asc" }),
      },
    }),
    el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      attrs: {
        "data-list-subtasks-toggle": true,
        "aria-pressed": String(layout.subtasksExpanded),
      },
      text: layout.subtasksExpanded
        ? t("list.subtasksCollapse")
        : t("list.subtasksExpand"),
      on: {
        click: () => {
          state.collapsedParents.clear();
          state.expandedParents.clear();
          emitLayout({ subtasksExpanded: !layout.subtasksExpanded });
        },
      },
    }),
    columnsWrap,
    project
      ? el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          disabled: state.csvBusy,
          attrs: { "data-list-csv-export": true },
          text: state.csvBusy ? t("list.csv.exporting") : t("list.csv.export"),
          on: { click: () => void runCsvExport() },
        })
      : null,
    importControl,
    params.onOpenShortcuts
      ? el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          attrs: {
            "data-open-shortcuts": true,
            "aria-label": t("shortcuts.open"),
            title: t("shortcuts.open"),
          },
          text: "?",
          on: { click: () => params.onOpenShortcuts?.() },
        })
      : null,
  );
}

/** Builds the floating multi-select bulk actions bar for List View. */
export function buildBulkActionBar(params: {
  project: ProjectDto;
  tasks: readonly TaskDto[];
  sections: readonly ProjectSectionDto[];
  sectionsBlocked: boolean;
  state: ListViewLocalState;
  t: I18nInstance["t"];
  opts: Pick<TaskListViewOptions, "onRefresh">;
  runMutation: RunListMutation;
  rerenderContainer: () => void;
}): HTMLElement {
  const {
    project,
    tasks,
    sections,
    sectionsBlocked,
    state,
    t,
    opts,
    runMutation,
    rerenderContainer,
  } = params;

  const taskById = new Map(tasks.map((item) => [item.id, item]));
  const filterTopLevelDeleteTargets = (
    selectedIds: readonly TaskPublicId[],
  ): TaskPublicId[] => {
    const selectedSet = new Set(selectedIds);
    return selectedIds.filter((id) => {
      let cur = taskById.get(id);
      const seen = new Set<TaskPublicId>();
      while (cur && cur.parentTaskId !== null && !seen.has(cur.id)) {
        seen.add(cur.id);
        if (selectedSet.has(cur.parentTaskId)) return false;
        cur = taskById.get(cur.parentTaskId);
      }
      return true;
    });
  };

  const runBulkAction = (
    actionName: BulkTaskEditRequest["action"],
    buildBody: (chunkIds: TaskPublicId[]) => BulkTaskEditRequest,
  ): void => {
    const selectedSnapshot = [...state.selectedTaskIds];
    const targetIds =
      actionName === "delete"
        ? filterTopLevelDeleteTargets(selectedSnapshot)
        : selectedSnapshot;
    if (targetIds.length === 0) return;
    if (actionName === "delete") {
      state.bulkConfirmDelete = false;
    }
    void runMutation(async () => {
      let remaining = [...targetIds];
      let lastRes: Awaited<ReturnType<typeof bulkEditProjectTasks>> | null =
        null;
      let anySucceeded = false;
      while (remaining.length > 0) {
        if (!isListStateCurrent(state)) {
          return { ok: false };
        }
        const chunk = remaining.splice(0, MAX_BULK_TASK_IDS);
        const res = await bulkEditProjectTasks(project.id, buildBody(chunk));
        if (!isListStateCurrent(state)) {
          return { ok: false };
        }
        lastRes = res;
        if (!res.ok) {
          for (const id of [...chunk, ...remaining]) {
            state.selectedTaskIds.add(id);
          }
          if (anySucceeded) {
            opts.onRefresh?.();
          }
          return res;
        }
        anySucceeded = true;
        advanceMutationVersions(state, res.data);
        const removed = new Set<TaskPublicId>([
          ...chunk,
          ...(res.data.deletedTaskIds ?? []),
          ...(res.data.deletedDescendantIds ?? []),
        ]);
        for (const id of removed) {
          state.selectedTaskIds.delete(id);
        }
        if (actionName === "delete") {
          remaining = remaining.filter((id) => !removed.has(id));
        }
      }
      if (!isListStateCurrent(state)) {
        return { ok: false };
      }
      if (actionName === "delete") {
        for (const id of selectedSnapshot) {
          state.selectedTaskIds.delete(id);
        }
      }
      state.bulkConfirmDelete = false;
      return (
        lastRes ?? {
          ok: true,
          data: { contractVersion: 1, tasks: [], deletedTaskIds: [] },
        }
      );
    });
  };

  const bulkSectionSelect = el(
    "select",
    {
      cls: "prood-select prood-select-compact",
      disabled: sectionsBlocked,
      attrs: { "data-bulk-section": true, "aria-label": t("bulk.setSection") },
      on: {
        change: () => {
          const val = bulkSectionSelect.value;
          if (val === "__prompt__") return;
          const targetSectionId = val === "none" ? null : (val as SectionId);
          runBulkAction("setSection", (chunkIds) => ({
            action: "setSection",
            taskIds: chunkIds,
            sectionId: targetSectionId,
          }));
        },
      },
    },
    el("option", { val: "__prompt__", text: t("bulk.setSection") }),
    el("option", { val: "none", text: t("sections.noSection") }),
    ...sections.map((s) => el("option", { val: s.id, text: s.name })),
  );

  const bulkStatusSelect = el(
    "select",
    {
      cls: "prood-select prood-select-compact",
      attrs: { "data-bulk-status": true, "aria-label": t("bulk.setStatus") },
      on: {
        change: () => {
          const val = bulkStatusSelect.value;
          if (val === "__prompt__") return;
          const targetStatusId = val === "none" ? null : (val as StatusId);
          runBulkAction("setStatus", (chunkIds) => ({
            action: "setStatus",
            taskIds: chunkIds,
            statusId: targetStatusId,
          }));
        },
      },
    },
    el("option", { val: "__prompt__", text: t("bulk.setStatus") }),
    el("option", { val: "none", text: t("taskPane.statusNone") }),
    ...project.statuses.map((s) => el("option", { val: s.id, text: s.name })),
  );

  const bulkAssigneeSelect = el(
    "select",
    {
      cls: "prood-select prood-select-compact",
      attrs: {
        "data-bulk-assignee": true,
        "aria-label": t("bulk.setAssignee"),
      },
      on: {
        change: () => {
          const val = bulkAssigneeSelect.value;
          if (val === "__prompt__") return;
          const targetAssignee = val === "unassigned" ? null : val;
          runBulkAction("setAssignee", (chunkIds) => ({
            action: "setAssignee",
            taskIds: chunkIds,
            assigneeId: targetAssignee as TaskDto["assigneeId"],
          }));
        },
      },
    },
    el("option", { val: "__prompt__", text: t("bulk.setAssignee") }),
    el("option", { val: "unassigned", text: t("taskPane.unassigned") }),
    ...(peekProjectMembersCached(project.id)?.members ?? []).map((m) =>
      el("option", { val: m.userId, text: m.displayName }),
    ),
  );
  if (!peekProjectMembersCached(project.id)?.fresh) {
    void loadProjectMembersCached(project.id).then((members) => {
      if (!isListStateCurrent(state) || !bulkAssigneeSelect.isConnected) return;
      const prevVal = bulkAssigneeSelect.value;
      bulkAssigneeSelect.replaceChildren(
        el("option", { val: "__prompt__", text: t("bulk.setAssignee") }),
        el("option", { val: "unassigned", text: t("taskPane.unassigned") }),
        ...members.map((m) =>
          el("option", { val: m.userId, text: m.displayName }),
        ),
      );
      bulkAssigneeSelect.value = prevVal;
    });
  }

  return el(
    "div",
    {
      cls: "prood-bulk-bar",
      attrs: { role: "region", "data-bulk-bar": true },
    },
    el("span", {
      cls: "prood-bulk-count",
      attrs: { "data-bulk-count": String(state.selectedTaskIds.size) },
      text: t("bulk.selectedCount", { count: state.selectedTaskIds.size }),
    }),
    el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      attrs: { "data-bulk-complete": true },
      text: t("bulk.complete"),
      on: {
        click: () =>
          runBulkAction("complete", (chunkIds) => ({
            action: "complete",
            taskIds: chunkIds,
          })),
      },
    }),
    el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      attrs: { "data-bulk-reopen": true },
      text: t("bulk.reopen"),
      on: {
        click: () =>
          runBulkAction("reopen", (chunkIds) => ({
            action: "reopen",
            taskIds: chunkIds,
          })),
      },
    }),
    bulkSectionSelect,
    bulkStatusSelect,
    bulkAssigneeSelect,
    el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      attrs: { "data-bulk-delete": true },
      text: state.bulkConfirmDelete ? t("bulk.confirmDelete") : t("bulk.delete"),
      on: {
        click: () => {
          if (!state.bulkConfirmDelete) {
            state.bulkConfirmDelete = true;
            rerenderContainer();
            return;
          }
          runBulkAction("delete", (chunkIds) => ({
            action: "delete",
            taskIds: chunkIds,
          }));
        },
      },
    }),
    el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      attrs: { "data-bulk-clear": true },
      text: t("bulk.clear"),
      on: {
        click: () => {
          state.selectedTaskIds.clear();
          state.bulkConfirmDelete = false;
          rerenderContainer();
        },
      },
    }),
  );
}
