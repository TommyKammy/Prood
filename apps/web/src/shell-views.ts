export const SHELL_VIEWS = [
  "home",
  "my-tasks",
  "inbox",
  "trash",
  "portfolios",
  "list",
  "board",
  "overview",
  "timeline",
  "calendar",
  "dashboard",
  "notes",
  "files",
  "automation",
  "dev-flow",
  "settings",
  "audit",
] as const;

export type ShellView = (typeof SHELL_VIEWS)[number];
