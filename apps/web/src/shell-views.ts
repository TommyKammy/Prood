export const SHELL_VIEWS = [
  "home",
  "my-tasks",
  "inbox",
  "trash",
  "portfolios",
  "list",
  "board",
  "timeline",
  "calendar",
  "dashboard",
  "notes",
  "automation",
  "dev-flow",
  "settings",
  "audit",
] as const;

export type ShellView = (typeof SHELL_VIEWS)[number];
