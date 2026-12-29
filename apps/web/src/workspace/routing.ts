import { validSourceFilter } from "@prood/domain";
import { writePortfolioPage, type PortfolioPage } from "../portfolio-route.js";
import type { ProjectViewTabDto } from "@prood/contracts";
import {
  isTaskDueFilter,
  isValidEntityId,
  isValidIsoDate,
  type ProjectId,
  type ProjectMessageId,
  type ProjectViewTabId,
  type SupportedUiLocale,
  type TaskPublicId,
  type WorkspaceId,
} from "@prood/domain";
import type { TaskFilterState } from "../api.js";
import type { BuiltinProjectTabView } from "../project-view-data.js";
import { SHELL_VIEWS, type ShellView } from "../shell-views.js";

export const DEFAULT_TASK_FILTERS: TaskFilterState = {
  status: "",
  assignee: "",
  dueBucket: "",
  completion: "all",
  includeSubtasks: true,
  asOfDate: "",
};

export const TASK_KIND_SET = new Set(["task", "milestone"]);

export const PROJECT_VIEW_SET = new Set<ShellView>([
  "list",
  "board",
  "overview",
  "timeline",
  "calendar",
  "dashboard",
  "notes",
  "messages",
  "files",
  "automation",
  "dev-flow",
]);

export const HEADER_NAV_VIEWS: readonly ShellView[] = [
  "list",
  "board",
  "overview",
  "timeline",
  "calendar",
  "dashboard",
  "notes",
  "messages",
  "files",
  "automation",
  "dev-flow",
];

export const SIDEBAR_WORKBENCH_VIEWS: readonly ShellView[] = [
  "home",
  "my-tasks",
  "inbox",
  "portfolios",
];

export const SIDEBAR_UTILITY_VIEWS: readonly ShellView[] = [
  "trash",
  "audit",
  "settings",
];

export const isWorkbenchView = (
  view: ShellView,
): view is "home" | "my-tasks" | "inbox" | "trash" =>
  view === "home" ||
  view === "my-tasks" ||
  view === "inbox" ||
  view === "trash";

export const isScheduleView = (
  view: ShellView,
): view is "timeline" | "calendar" =>
  view === "timeline" || view === "calendar";

export const isTaskPaneView = (view: ShellView): boolean =>
  view === "list" ||
  view === "board" ||
  view === "overview" ||
  view === "home" ||
  view === "my-tasks" ||
  view === "inbox" ||
  view === "portfolios" ||
  view === "messages" ||
  view === "files" ||
  view === "dev-flow" ||
  isScheduleView(view);

export const isFilterView = (view: ShellView): boolean =>
  view === "list" || view === "board" || isScheduleView(view);

export const isProjectView = (view: ShellView): view is BuiltinProjectTabView =>
  PROJECT_VIEW_SET.has(view);

export function isSupportedLocaleValue(
  value: unknown,
): value is SupportedUiLocale {
  return value === "en" || value === "ja";
}

export function sortViewTabs(
  tabs: readonly ProjectViewTabDto[],
): ProjectViewTabDto[] {
  return [...tabs].sort(
    (a, b) => a.position - b.position || a.id.localeCompare(b.id),
  );
}

export function parseMultiTokenParam(
  params: URLSearchParams,
  key: string,
  isValid: (token: string) => boolean,
): string {
  const unique: string[] = [];
  for (const raw of params.getAll(key)) {
    for (const piece of raw.split(",")) {
      const token = piece.trim();
      if (token !== "" && isValid(token) && !unique.includes(token)) {
        unique.push(token);
      }
    }
  }
  return unique.join(",");
}

export function parseTaskFilters(params: URLSearchParams): TaskFilterState {
  const completion = params.get("completion") ?? "";
  const asOfDate = params.get("asOfDate") ?? "";
  const section = parseMultiTokenParam(
    params,
    "section",
    (token) => token === "none" || isValidEntityId("sec", token),
  );
  const createdBy = parseMultiTokenParam(
    params,
    "createdBy",
    (token) => token === "me" || isValidEntityId("usr", token),
  );
  const taskKind = parseMultiTokenParam(params, "taskKind", (token) =>
    TASK_KIND_SET.has(token),
  );
  return {
    status: parseMultiTokenParam(
      params,
      "status",
      (token) => token === "none" || isValidEntityId("sts", token),
    ),
    ...(section ? { section } : {}),
    assignee: parseMultiTokenParam(
      params,
      "assignee",
      (token) =>
        token === "me" ||
        token === "unassigned" ||
        isValidEntityId("usr", token),
    ),
    ...(validSourceFilter(params.get("source")) && { source: params.get("source")! }),
    ...(createdBy ? { createdBy } : {}),
    dueBucket: parseMultiTokenParam(params, "dueBucket", isTaskDueFilter),
    ...(taskKind ? { taskKind } : {}),
    completion:
      completion === "incomplete" || completion === "completed"
        ? completion
        : "all",
    includeSubtasks: params.get("includeSubtasks") !== "false",
    asOfDate: isValidIsoDate(asOfDate) ? asOfDate : "",
    ...(params.getAll("cf").length > 0
      ? { cf: params.getAll("cf").filter((entry) => entry.trim() !== "") }
      : {}),
  };
}

export function hasActiveTaskFilters(filters: TaskFilterState): boolean {
  return (
    filters.status !== "" ||
    (filters.section ?? "") !== "" ||
    filters.assignee !== "" ||
    !!filters.source ||
    (filters.createdBy ?? "") !== "" ||
    filters.dueBucket !== "" ||
    (filters.taskKind ?? "") !== "" ||
    filters.completion !== "all" ||
    !filters.includeSubtasks ||
    filters.asOfDate !== "" ||
    (filters.cf !== undefined && filters.cf.length > 0)
  );
}

export function sameTaskFilters(a: TaskFilterState, b: TaskFilterState): boolean {
  const cfA = a.cf ?? [];
  const cfB = b.cf ?? [];
  const sameCf =
    cfA.length === cfB.length && cfA.every((v, idx) => v === cfB[idx]);
  return (
    a.status === b.status &&
    (a.section ?? "") === (b.section ?? "") &&
    a.assignee === b.assignee &&
    (a.source ?? "") === (b.source ?? "") &&
    (a.createdBy ?? "") === (b.createdBy ?? "") &&
    a.dueBucket === b.dueBucket &&
    (a.taskKind ?? "") === (b.taskKind ?? "") &&
    a.completion === b.completion &&
    a.includeSubtasks === b.includeSubtasks &&
    a.asOfDate === b.asOfDate &&
    sameCf
  );
}

export interface ParsedRouteState {
  workspaceId: WorkspaceId | null;
  projectId: ProjectId | null;
  view: ShellView;
  explicitView: boolean;
  customViewTabId: ProjectViewTabId | null;
  taskId: TaskPublicId | null;
  messageId: ProjectMessageId | null;
  filters: TaskFilterState;
}

export function parseRouteState(
  loc?: Pick<Location, "pathname" | "search">,
): ParsedRouteState {
  const resolved =
    loc ??
    (typeof window !== "undefined"
      ? { pathname: window.location.pathname, search: window.location.search }
      : null);
  if (!resolved) {
    return {
      workspaceId: null,
      projectId: null,
      view: "list",
      explicitView: false,
      customViewTabId: null,
      taskId: null,
      messageId: null,
      filters: { ...DEFAULT_TASK_FILTERS },
    };
  }
  const params = new URLSearchParams(resolved.search);
  const taskId = params.get("task") ?? "";
  const messageId = params.get("message") ?? "";
  const rawView = params.get("view");
  const isAutomationStudioPath =
    resolved.pathname === "/automation/studio" ||
    resolved.pathname === "/automation/studio/";
  const explicitView =
    SHELL_VIEWS.includes(rawView as ShellView) || isAutomationStudioPath;
  const rawViewTab = params.get("viewTab") ?? "";
  const customViewTabId = isValidEntityId("vtb", rawViewTab)
    ? (rawViewTab as ProjectViewTabId)
    : null;
  return {
    workspaceId: (params.get("workspace") as WorkspaceId | null) || null,
    projectId: (params.get("project") as ProjectId | null) || null,
    view: SHELL_VIEWS.includes(rawView as ShellView)
      ? (rawView as ShellView)
      : isAutomationStudioPath
        ? "automation"
        : "list",
    explicitView,
    customViewTabId,
    taskId: isValidEntityId("tsk", taskId) ? (taskId as TaskPublicId) : null,
    messageId: isValidEntityId("msg", messageId)
      ? (messageId as ProjectMessageId)
      : null,
    filters: parseTaskFilters(params),
  };
}

export function buildSyncedUrlHref(
  loc: Pick<Location, "pathname" | "search">,
  state: {
    workspaceId: WorkspaceId;
    projectId: ProjectId | null;
    view: ShellView;
    customViewTabId: ProjectViewTabId | null;
    workload?: string | null;
    portfolio?: { id: string; subtasks: boolean; spread: boolean; period: string; page?: PortfolioPage; entry?: string };
    taskId: TaskPublicId | null;
    filters: TaskFilterState;
  },
): string {
  const params = new URLSearchParams(loc.search);
  if (params.get("workspace") !== state.workspaceId || (state.view !== "home" && state.view !== "inbox") ||
      params.get("view") !== state.view) params.delete("investment");
  params.set("workspace", state.workspaceId);
  const prevProject = params.get("project");
  if (state.projectId) params.set("project", state.projectId);
  else params.delete("project");
  params.set("view", state.view);
  if (state.view !== "portfolios" || state.workload === null) params.delete("workload");
  else if (state.workload) params.set("workload", state.workload);
  if (state.view !== "portfolios" || state.portfolio) {
    writePortfolioPage(params, state.view === "portfolios" ? state.portfolio?.page : undefined,
      state.view === "portfolios" ? state.portfolio?.entry : undefined);
  }
  if (state.view !== "portfolios") {
    for (const key of ["portfolio", "pfSub", "pfAllocation", "pfPeriod"]) params.delete(key);
  } else if (state.portfolio) {
    const { id, subtasks, spread, period } = state.portfolio;
    if (id) params.set("portfolio", id);
    else params.delete("portfolio");
    params.set("pfSub", subtasks ? "1" : "0");
    params.set("pfAllocation", spread ? "workdays" : "deadline");
    params.set("pfPeriod", period);
  }
  if (state.customViewTabId) {
    params.set("viewTab", state.customViewTabId);
  } else {
    params.delete("viewTab");
  }
  if (state.taskId) params.set("task", state.taskId);
  else params.delete("task");
  if (state.view !== "messages" || prevProject !== (state.projectId ?? "")) {
    params.delete("message");
  }
  const filters = state.filters;
  const setOrDelete = (key: string, value: string) => {
    if (value === "") params.delete(key);
    else params.set(key, value);
  };
  setOrDelete("status", filters.status);
  setOrDelete("section", filters.section ?? "");
  setOrDelete("assignee", filters.assignee);
  setOrDelete("source", filters.source ?? "");
  setOrDelete("createdBy", filters.createdBy ?? "");
  setOrDelete("dueBucket", filters.dueBucket);
  setOrDelete("taskKind", filters.taskKind ?? "");
  setOrDelete(
    "completion",
    filters.completion === "all" ? "" : filters.completion,
  );
  if (filters.includeSubtasks) params.delete("includeSubtasks");
  else params.set("includeSubtasks", "false");
  setOrDelete("asOfDate", filters.asOfDate);
  params.delete("cf");
  for (const token of filters.cf ?? []) {
    if (token) params.append("cf", token);
  }
  return `${loc.pathname}?${params.toString()}`;
}

export function getSpecialRouteKind(
  pathname?: string,
): "consent" | "invite" | "" {
  const path =
    pathname ??
    (typeof window !== "undefined" ? window.location.pathname : "");
  if (path === "/oauth/consent" || path === "/oauth/consent/") {
    return "consent";
  }
  return path === "/invite" || path === "/invite/" ? "invite" : "";
}
