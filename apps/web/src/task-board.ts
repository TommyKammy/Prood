import { el } from "./dom.js";
import { completionSummary } from "./task-completion.js";
import { createBoardContext, type BoardViewOptions } from "./task-board/context.js";
import { createBoardActions } from "./task-board/actions.js";
import { createBoardMoves } from "./task-board/moves.js";
import { createBoardCard } from "./task-board/card.js";
import { createQuickAdd } from "./task-board/quick-add.js";
import { createBoardPopovers } from "./task-board/popovers.js";
import { createColumnContent } from "./task-board/column-content.js";
import { createBoardColumns } from "./task-board/columns.js";
import { createBoardToolbar } from "./task-board/toolbar.js";

export { resetBoardViewState, type BoardViewOptions } from "./task-board/context.js";
export { groupBoardColumns, computeBoardReorder, computeBoardDropNeighbors,
  type BoardColumn, type BoardNeighbors } from "./task-board/model.js";

export function renderBoardView(opts: BoardViewOptions): HTMLElement {
  const ctx = createBoardContext(opts);
  const { project, i18n, t, canWrite, conflict, setConflict, error, filtered, boardTasks,
    links, activeCustomFields, columnsWrap, viewKey, boardState, view } = ctx;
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

  // Share a stable callback so an older save can identify the latest board.
  function renderColumns() { draw(); }
  const actions = createBoardActions(ctx, renderColumns);
  const moves = createBoardMoves(ctx, actions, renderColumns);
  const popovers = createBoardPopovers(ctx);
  const quickAdd = createQuickAdd(ctx, actions);
  const card = createBoardCard(ctx, actions, moves, popovers);
  const content = createColumnContent(ctx, card, quickAdd, moves, popovers);
  const draw = createBoardColumns(ctx, actions, moves, popovers, quickAdd, content);
  const { boardToolbar, chips, filterPanel, cardFieldsPanel, hint } = createBoardToolbar(ctx, renderColumns);
  renderColumns();

  const excludedSubtaskCount = opts.tasks.filter((item) => item.parentTaskId !== null).length;
  view.boardEl = el(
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
  boardState.latestBoardElement = view.boardEl;
  boardState.rerenderLatest = renderColumns;
  return view.boardEl;
}
