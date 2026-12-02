/**
 * Minimal English catalog for the common application shell.
 *
 * This module is part of the eager browser critical path, so it must stay
 * limited to header/navigation/theme/basic-state/generic-error messages.
 * Screen-specific copy belongs in `views-en.ts` and is loaded on demand.
 */
export const shellEnMessages = {
  "app.name": "Prood",
  "nav.list": "List",
  "nav.board": "Board",
  "nav.timeline": "Timeline",
  "nav.calendar": "Calendar",
  "nav.dashboard": "Dashboard",
  "nav.notes": "Notes",
  "nav.search": "Search",
  "nav.settings": "Settings",
  "nav.audit": "Audit",
  "nav.searchShortcut": "⌘K",
  "action.createTask": "Create task",
  "auth.loading": "Loading session...",
  "auth.signOutButton": "Sign out",
  "auth.signingOut": "Signing out...",
  "auth.signOutFailed": "Unable to sign out. Please try again.",
  "auth.serverError": "Server error. Please try again later.",
  "auth.networkError": "Network error. Your input has been preserved; please try again.",
  "auth.workspaceItem": "{name} ({slug}) — {role}",
  "auth.signedInAs": "Signed in as {name} ({email})",
  "role.admin": "Admin",
  "role.member": "Member",
  "role.viewer": "Viewer",
  "error.generic": "Something went wrong. Please try again.",
  "error.unauthorized": "Authentication required. Please sign in.",
  "error.forbidden": "You do not have permission to perform this action.",
  "aria.mainNavigation": "Main navigation",
  "aria.taskList": "Task list",
  "aria.workspaceSelect": "Select workspace",
  "aria.projectList": "Projects",
  "task.count.one": "{count} task",
  "task.count.other": "{count} tasks",
  "theme.light": "Light",
  "theme.dark": "Dark",
  "theme.toggleToDark": "Switch to dark theme",
  "theme.toggleToLight": "Switch to light theme",
} as const;

export type ShellMessageKey = keyof typeof shellEnMessages;
