/**
 * Minimal English catalog for the common application shell.
 *
 * This module is part of the eager browser critical path, so it must stay
 * limited to header/navigation/theme/basic-state/generic-error messages.
 * Screen-specific copy belongs in `views-en.ts` and is loaded on demand.
 */
export const shellEnMessages = {
  "app.name": "Prood",
  "nav.home": "Home",
  "nav.my-tasks": "My tasks",
  "nav.inbox": "Inbox",
  "nav.trash": "Trash",
  "nav.portfolios": "Portfolios",
  "nav.list": "List",
  "nav.board": "Board",
  "nav.overview": "Overview",
  "nav.timeline": "Timeline",
  "nav.calendar": "Calendar",
  "nav.dashboard": "Dashboard",
  "nav.notes": "Notes",
  "nav.messages": "Messages",
  "nav.files": "Files",
  "nav.automation": "Automation",
  "nav.dev-flow": "Dev Flow",
  "nav.search": "Search",
  "nav.settings": "Settings",
  "nav.audit": "Audit",
  "nav.searchShortcut": "⌘K",
  "auth.loading": "Loading session...",
  "auth.signOutButton": "Sign out",
  "auth.signingOut": "Signing out...",
  "auth.signOutFailed": "Unable to sign out. Please try again.",
  "auth.serverError": "Server error.",
  "auth.networkError": "Network error.",
  "auth.workspaceItem": "{name} ({slug}) — {role}",
  "auth.signedInAs": "Signed in as {name} ({email})",
  "role.admin": "Admin",
  "role.member": "Member",
  "role.viewer": "Viewer",
  "error.generic": "Something went wrong. Please try again.",
  "error.unauthorized": "Please sign in.",
  "error.forbidden": "Permission denied.",
  "aria.mainNavigation": "Main navigation",
  "aria.taskList": "Task list",
  "aria.workspaceSelect": "Select workspace",
  "aria.projectList": "Projects",
  "theme.light": "Light",
  "theme.dark": "Dark",
  "theme.toggleToDark": "Switch to dark theme",
  "theme.toggleToLight": "Switch to light theme",
  "locale.switchToJapanese": "Switch to Japanese",
  "locale.switchToEnglish": "Switch to English",
} as const;

export type ShellMessageKey = keyof typeof shellEnMessages;
