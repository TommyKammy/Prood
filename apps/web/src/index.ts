export * from "./i18n/messages.js";
export { shellEnMessages, type ShellMessageKey } from "./i18n/shell-en.js";
export { viewsEnMessages, type ViewMessageKey } from "./i18n/views-en.js";
export { shellJaMessages } from "./i18n/shell-ja.js";
export { viewsJaMessages } from "./i18n/views-ja.js";
export { jaMessages } from "./i18n/ja.js";
export {
  copyFromTarget,
  createCopyControl,
  ensureCopyCommandListener,
  type CopyLabels,
} from "./clipboard.js";
export {
  extractSignedOAuthQuery,
  isSafeRedirectUrl,
  ProodLoginFormElement,
  registerProodLoginForm,
} from "./login-form.js";
export {
  AuditViewerController,
  renderAuditViewer,
  type AuditViewerContext,
  type AuditViewerOptions,
} from "./audit-viewer.js";
export {
  ProodShellElement,
  registerProodShell,
  type ShellAuthState,
  type ShellView,
} from "./shell.js";
export type { TaskFilterState } from "./api.js";
export {
  SearchPaletteController,
  type SearchPaletteCallbacks,
} from "./search-dialog.js";
export {
  applyTaskPaneConflictState,
  applyTaskPaneRealtimeState,
  initialTaskPaneState,
  TaskPaneController,
  type TaskPaneState,
} from "./task-pane.js";
export {
  computeBoardDropNeighbors,
  computeBoardReorder,
  groupBoardColumns,
  renderBoardView,
} from "./task-board.js";
export { renderTaskListView } from "./task-list.js";
export {
  isDialogEvent,
  isEditableEvent,
  isEditableTarget,
  isImeComposing,
} from "./ime.js";
export {
  DEFAULT_THEME,
  THEME_STORAGE_KEY,
  applyStoredTheme,
  applyTheme,
  getStoredTheme,
  getTheme,
  isProodTheme,
  setTheme,
  toggleTheme,
  type ProodTheme,
} from "./theme.js";
import { registerProodLoginForm } from "./login-form.js";
import { registerProodShell } from "./shell.js";

registerProodLoginForm();
registerProodShell();
