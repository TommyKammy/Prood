import type { TaskDto } from "@prood/contracts";
import type { TaskPublicId } from "@prood/domain";
import {
  isDialogEvent,
  isEditableEvent,
  isImeComposing,
} from "../ime.js";
import type { ShellView } from "../shell-views.js";

export interface WorkspaceShortcutContext {
  isAuthenticated: boolean;
  isSpecialRoute: boolean;
  hasActiveWorkspace: boolean;
  hasVisibleTaskPane: boolean;
  taskPaneElement?: HTMLElement;
  isTaskPaneModal?: boolean;
  hasTaskPaneNestedLayer?: boolean;
  hasUnsavedTaskPane?: boolean;
  hasTaskPane: boolean;
  activeTaskId: TaskPublicId | null;
  getNavigableTasks: () => readonly TaskDto[];
  openSearch: () => void;
  openShortcuts?: () => void;
  closeTaskPane: () => void;
  onUnsavedTaskPaneEscape?: () => void;
  switchView: (view: ShellView) => void;
  moveTaskSelection: (delta: number) => void;
  openTaskPane: (taskId: TaskPublicId) => void;
}

/**
 * Handles workspace-level keyboard shortcuts while honoring IME composition,
 * modal dialogs, and editable controls.
 */
export function handleWorkspaceKeydown(
  keydown: KeyboardEvent,
  ctx: WorkspaceShortcutContext,
): void {
  if (isImeComposing(keydown)) return;
  if (
    !ctx.isAuthenticated ||
    ctx.isSpecialRoute ||
    !ctx.hasActiveWorkspace
  ) {
    return;
  }
  const key = keydown.key;
  const isPlainShortcut =
    !keydown.metaKey && !keydown.ctrlKey && !keydown.altKey;
  const inNestedLayer = ctx.hasVisibleTaskPane &&
    (ctx.hasTaskPaneNestedLayer || isDialogEvent(keydown, ctx.taskPaneElement));
  if (inNestedLayer) return;
  if (
    (keydown.metaKey || keydown.ctrlKey) &&
    !keydown.altKey &&
    key.toLowerCase() === "k"
  ) {
    keydown.preventDefault();
    ctx.openSearch();
    return;
  }
  if (
    isPlainShortcut &&
    key === "Escape" &&
    !keydown.defaultPrevented &&
    !keydown.repeat &&
    ctx.hasVisibleTaskPane
  ) {
    keydown.preventDefault();
    if (ctx.hasUnsavedTaskPane) {
      ctx.onUnsavedTaskPaneEscape?.();
    } else {
      ctx.closeTaskPane();
    }
    return;
  }
  if (isEditableEvent(keydown)) return;
  if (!isPlainShortcut) return;
  const lower = key.toLowerCase();
  if (ctx.isTaskPaneModal && lower !== "j" && lower !== "k" && key !== "/" && key !== "?") return;
  if (key === "/") {
    keydown.preventDefault();
    ctx.openSearch();
  } else if (key === "?") {
    keydown.preventDefault();
    ctx.openShortcuts?.();
  } else if (lower === "b") {
    keydown.preventDefault();
    ctx.switchView("board");
  } else if (lower === "l") {
    keydown.preventDefault();
    ctx.switchView("list");
  } else if (lower === "d") {
    keydown.preventDefault();
    ctx.switchView("dashboard");
  } else if (lower === "j" || lower === "k") {
    keydown.preventDefault();
    ctx.moveTaskSelection(lower === "j" ? 1 : -1);
  } else if (
    key === "Enter" &&
    !keydown.defaultPrevented &&
    ctx.activeTaskId &&
    !ctx.hasTaskPane &&
    ctx.getNavigableTasks().some((task) => task.id === ctx.activeTaskId) &&
    !(keydown.target as Element | null)?.closest?.(
      'button, a, summary, [role="button"], [role="link"], [data-task-row], [data-board-card]',
    )
  ) {
    keydown.preventDefault();
    ctx.openTaskPane(ctx.activeTaskId);
  }
}
