import type { TaskDto } from "@prood/contracts";
import type { MessageKey } from "../i18n/messages.js";
import { type BoardContext } from "./context.js";
import { compareBoardTasks } from "./model.js";

export function createBoardActions(ctx: BoardContext, renderColumns: () => void) {
  const { opts, project, t, canWrite, view, filtered, boardTasks, error, boardState,
    isCurrentBoardProject, setConflict } = ctx;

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
    if (liveBoard && liveBoard !== view.boardEl) {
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

  return { applyTask, showError, runMutation, runSectionAction };
}

export type BoardActions = ReturnType<typeof createBoardActions>;
