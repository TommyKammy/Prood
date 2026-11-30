import { shellJaMessages } from "./shell-ja.js";
import { viewsJaMessages } from "./views-ja.js";

/**
 * Complete Japanese catalog composed at build time. Loaded on demand by
 * `createShellI18n()` (`import("./i18n/ja.js")`) so it never enters the eager
 * English shell critical path.
 */
export const jaMessages = {
  ...shellJaMessages,
  ...viewsJaMessages,
} as const;
