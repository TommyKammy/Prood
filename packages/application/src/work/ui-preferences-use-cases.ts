import { validSourceFilter } from "@prood/domain";
import { isTimestamp, nextTimestamp } from "./display-version.js";
import { checkOrder } from "./display-version.js";
import {
  CONTRACT_VERSION,
  type CreateProjectViewTabRequest,
  type DeleteProjectViewTabResponse,
  type ProjectViewLayoutDto,
  type ProjectViewTabDto,
  type ProjectViewTabFilterDto,
  type ProjectViewTabListResponse,
  type ProjectViewTabResponse,
  type ReorderProjectViewTabsRequest,
  type SaveProjectTabsRequest,
  type ProjectTabSettings,
  type UpdateProjectViewTabRequest,
  type UpdateUserUiPreferencesRequest,
  type UserUiPreferencesDto,
  type UserUiPreferencesResponse,
} from "@prood/contracts";
import {
  canReadProject,
  canWriteProjectTasks,
  canonicalizeIdempotencyPayload,
  DEFAULT_SIDEBAR_WIDTH,
  DEFAULT_UI_THEME,
  hasNonEmptyViewTabLayout,
  isProjectViewKind,
  PROJECT_TAB_KEYS,
  normalizeProjectTabs,
  isSupportedUiLocale,
  isTaskDueFilter,
  isValidEntityId,
  isValidSidebarWidth,
  isUiTheme,
  MAX_PROJECT_VIEW_FILTER_JSON_BYTES,
  MAX_PROJECT_VIEW_TABS,
  MAX_PROJECT_VIEW_TAB_NAME_LENGTH,
  MAX_TASK_FILTER_TOKENS,
  normalizeIdempotencyKey,
  normalizeProjectViewIcon,
  parseCustomFieldFilterTokens,
  sanitizeProjectViewLayout,
  TASK_COMPLETION_FILTERS,
  TASK_DUE_FILTERS,
  TASK_KINDS,
  type AuditActorContext,
  type ProjectId,
  type ProjectRole,
  type ProjectViewKind,
  type ProjectViewTabId,
  type SupportedUiLocale,
  type TaskCompletionFilter,
  type TaskDueFilter,
  type TaskKind,
  type UiTheme,
  type UserId,
} from "@prood/domain";
import type {
  ProjectRecord,
  ProjectViewTabRecord,
  TransactionRepositories,
  UserUiPreferencesRecord,
} from "../persistence.js";
import { resolveActorProjectRole } from "../work-helpers.js";
import {
  fail,
  IdempotencyRaceRollbackError,
  isPlainObject,
  MAX_IDEMPOTENCY_RACE_RETRIES,
  RollbackWorkResultError,
  runWorkTx,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";

import { personalListOperations } from "./personal-lists.js";

const PROJECT_VIEW_TAB_CREATE_OPERATION = "project.view_tab.create";

const DEFAULT_USER_UI_PREFERENCES: UserUiPreferencesDto = {
  theme: DEFAULT_UI_THEME,
  sidebarWidth: DEFAULT_SIDEBAR_WIDTH,
  sidebarCollapsed: false,
  locale: null,
  updatedAt: null,
};

const UPDATE_PREFERENCE_KEYS = new Set([
  "expectedUpdatedAt",
  "theme",
  "sidebarWidth",
  "sidebarCollapsed",
  "locale",
]);

const PROJECT_VIEW_FILTER_KEYS = new Set([
  "status",
  "section",
  "assignee",
  "source",
  "createdBy",
  "dueBucket",
  "taskKind",
  "cf",
  "completion",
  "includeSubtasks",
]);

const CREATE_PROJECT_VIEW_TAB_KEYS = new Set([
  "name",
  "viewKind",
  "filters",
  "icon",
  "layout",
  "isDefault",
  "idempotencyKey",
]);

const UPDATE_PROJECT_VIEW_TAB_KEYS = new Set([
  "name",
  "viewKind",
  "filters",
  "icon",
  "layout",
  "isDefault",
  "expectedVersion",
]);

function hasUnexpectedKeys(
  obj: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
): boolean {
  return Object.keys(obj).some((key) => !allowedKeys.has(key));
}

function viewKindSupportsTaskFilters(viewKind: ProjectViewKind): boolean {
  return (
    viewKind === "list" ||
    viewKind === "board" ||
    viewKind === "timeline" ||
    viewKind === "calendar"
  );
}

// View writes and field removals both hold the project lock. A stale browser
// must not reintroduce a saved filter after the referenced field was removed.
async function validFieldFilters(repos: TransactionRepositories, projectId: ProjectId, filters: ProjectViewTabFilterDto) {
  if (!filters.cf?.length && !filters.status?.some(id => id !== "none")) return true;
  const stages = await repos.statuses.listByProject(projectId);
  if (filters.status?.some(id => id !== "none" && !stages.some(s => s.id === id))) return false;
  if (!filters.cf?.length) return true;
  const active = new Set((await repos.customFields.listDefinitionsByProject(projectId)).map(f => String(f.id)));
  return filters.cf.every(token => {
    const split = token.indexOf(":");
    const id = token.slice(0, split);
    if (active.has(id)) return true;
    const value = token.slice(split + 1).trim();
    return stages.some(s => s.fieldId === id && (value === "__empty__" || s.optionId === value));
  });
}

function hasNonEmptyViewTabFilters(filters: ProjectViewTabFilterDto): boolean {
  return (
    (filters.status !== undefined && filters.status.length > 0) ||
    (filters.section !== undefined && filters.section.length > 0) ||
    (filters.assignee !== undefined && filters.assignee.length > 0) ||
    !!filters.source ||
    (filters.createdBy !== undefined && filters.createdBy.length > 0) ||
    (filters.dueBucket !== undefined && filters.dueBucket.length > 0) ||
    (filters.taskKind !== undefined && filters.taskKind.length > 0) ||
    (filters.cf !== undefined && filters.cf.length > 0) ||
    (filters.completion !== undefined && filters.completion !== "all") ||
    filters.includeSubtasks === false
  );
}

function toUserUiPreferencesDto(
  record: UserUiPreferencesRecord | null,
): UserUiPreferencesDto {
  if (!record) {
    return { ...DEFAULT_USER_UI_PREFERENCES };
  }
  return {
    theme: record.theme,
    sidebarWidth: record.sidebarWidth,
    sidebarCollapsed: record.sidebarCollapsed,
    locale: record.locale,
    updatedAt: record.updatedAt,
  };
}

/**
 * Normalizes a persisted/requested view-tab filter. Returns `null` when any
 * provided dimension has an unknown key, wrong shape, or invalid token so the
 * caller can respond with 400 VALIDATION_ERROR.
 */
function sanitizeProjectViewTabFilters(
  value: unknown,
): ProjectViewTabFilterDto | null {
  if (value === undefined) {
    return {};
  }
  if (!isPlainObject(value)) {
    return null;
  }
  for (const key of Object.keys(value)) {
    if (!PROJECT_VIEW_FILTER_KEYS.has(key)) {
      return null;
    }
  }

  const filters: ProjectViewTabFilterDto = {};

  if (value.status !== undefined) {
    if (!Array.isArray(value.status)) {
      return null;
    }
    const statuses: string[] = [];
    for (const entry of value.status) {
      if (typeof entry !== "string" || entry.length === 0) {
        return null;
      }
      if (entry !== "none" && !isValidEntityId("sts", entry)) {
        return null;
      }
      if (!statuses.includes(entry)) {
        statuses.push(entry);
        if (statuses.length > MAX_TASK_FILTER_TOKENS) {
          return null;
        }
      }
    }
    if (statuses.length > 0) {
      filters.status = statuses;
    }
  }

  if (value.section !== undefined) {
    if (!Array.isArray(value.section)) {
      return null;
    }
    const sections: string[] = [];
    for (const entry of value.section) {
      if (typeof entry !== "string" || entry.length === 0) {
        return null;
      }
      if (entry !== "none" && !isValidEntityId("sec", entry)) {
        return null;
      }
      if (!sections.includes(entry)) {
        sections.push(entry);
        if (sections.length > MAX_TASK_FILTER_TOKENS) {
          return null;
        }
      }
    }
    if (sections.length > 0) {
      filters.section = sections;
    }
  }

  if (value.assignee !== undefined) {
    if (!Array.isArray(value.assignee)) {
      return null;
    }
    const assignees: string[] = [];
    for (const entry of value.assignee) {
      if (typeof entry !== "string" || entry.length === 0) {
        return null;
      }
      if (
        entry !== "unassigned" &&
        entry !== "me" &&
        !isValidEntityId("usr", entry)
      ) {
        return null;
      }
      if (!assignees.includes(entry)) {
        assignees.push(entry);
        if (assignees.length > MAX_TASK_FILTER_TOKENS) {
          return null;
        }
      }
    }
    if (assignees.length > 0) {
      filters.assignee = assignees;
    }
  }

  if (value.source !== undefined) {
    if (!validSourceFilter(value.source)) return null;
    filters.source = value.source;
  }
  if (value.createdBy !== undefined) {
    if (!Array.isArray(value.createdBy)) {
      return null;
    }
    const creators: string[] = [];
    for (const entry of value.createdBy) {
      if (typeof entry !== "string" || entry.length === 0) {
        return null;
      }
      if (entry !== "me" && !isValidEntityId("usr", entry)) {
        return null;
      }
      if (!creators.includes(entry)) {
        creators.push(entry);
        if (creators.length > MAX_TASK_FILTER_TOKENS) {
          return null;
        }
      }
    }
    if (creators.length > 0) {
      filters.createdBy = creators;
    }
  }

  if (value.dueBucket !== undefined) {
    if (!Array.isArray(value.dueBucket)) {
      return null;
    }
    const selected = new Set<TaskDueFilter>();
    for (const entry of value.dueBucket) {
      if (!isTaskDueFilter(entry)) {
        return null;
      }
      selected.add(entry);
    }
    if (selected.size > 0) {
      filters.dueBucket = TASK_DUE_FILTERS.filter((bucket) =>
        selected.has(bucket),
      );
    }
  }

  if (value.taskKind !== undefined) {
    if (!Array.isArray(value.taskKind)) {
      return null;
    }
    const selected = new Set<TaskKind>();
    for (const entry of value.taskKind) {
      if (
        typeof entry !== "string" ||
        !(TASK_KINDS as readonly string[]).includes(entry)
      ) {
        return null;
      }
      selected.add(entry as TaskKind);
    }
    if (selected.size > 0) {
      filters.taskKind = TASK_KINDS.filter((kind) => selected.has(kind));
    }
  }

  if (value.cf !== undefined) {
    if (!Array.isArray(value.cf)) {
      return null;
    }
    for (const entry of value.cf) {
      if (typeof entry !== "string" || entry.trim().length === 0) {
        return null;
      }
    }
    const parsedCf = parseCustomFieldFilterTokens(value.cf);
    if (!parsedCf.ok) {
      return null;
    }
    const normalizedCf = parsedCf.tokens.map(
      (token) => `${token.fieldId}:${token.rawValue}`,
    );
    if (normalizedCf.length > 0) {
      filters.cf = normalizedCf;
    }
  }

  if (value.completion !== undefined) {
    if (
      typeof value.completion !== "string" ||
      !(TASK_COMPLETION_FILTERS as readonly string[]).includes(value.completion)
    ) {
      return null;
    }
    filters.completion = value.completion as TaskCompletionFilter;
  }

  if (value.includeSubtasks !== undefined) {
    if (typeof value.includeSubtasks !== "boolean") {
      return null;
    }
    filters.includeSubtasks = value.includeSubtasks;
  }

  if (JSON.stringify(filters).length > MAX_PROJECT_VIEW_FILTER_JSON_BYTES) {
    return null;
  }

  return filters;
}

function toProjectViewTabDto(record: ProjectViewTabRecord): ProjectViewTabDto {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    name: record.name,
    viewKind: record.viewKind,
    filters: record.filters,
    icon: record.icon,
    layout: record.layout,
    position: record.position,
    isDefault: record.isDefault,
    version: record.version,
    createdBy: record.createdBy,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function normalizeTabName(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const name = value.trim();
  if (name.length === 0 || name.length > MAX_PROJECT_VIEW_TAB_NAME_LENGTH) {
    return null;
  }
  return name;
}

type LockedProjectResult<T> =
  | { ok: true; project: ProjectRecord }
  | { ok: false; result: WorkUseCaseResult<T> };

// The catalog is part of the revision: concurrent create/delete/reorder or
// changing a saved default must not silently overwrite an open editor.
async function tabSettings(
  repos: TransactionRepositories, projectId: ProjectId, userId: UserId,
  tabs: ProjectViewTabRecord[],
): Promise<ProjectTabSettings> {
  const saved = await repos.projectViewTabs.readLayouts(projectId, userId);
  return {
    revision: [saved.revision, ...tabs.map(t => t.id + (t.isDefault ? "*" : ""))].join("/"),
    personal: saved.personal && normalizeProjectTabs(tabs, saved.personal),
    shared: saved.shared && normalizeProjectTabs(tabs, saved.shared),
  };
}

function validTabLayout(layout: SaveProjectTabsRequest["layout"], tabs: ProjectViewTabRecord[]) {
  if (layout === null) return true;
  if (!isPlainObject(layout) || Object.keys(layout).some(k => !["order", "hidden", "defaultKey"].includes(k))) return false;
  const keys = new Set<string>([...PROJECT_TAB_KEYS, ...tabs.map(t => t.id)]);
  const { order, hidden, defaultKey } = layout;
  const unique = (values: string[]) => Array.isArray(values) && values.length <= keys.size &&
    new Set(values).size === values.length && values.every(key => keys.has(key));
  return unique(order) && order.length === keys.size && unique(hidden) && hidden.length < keys.size &&
    (defaultKey === null || (keys.has(defaultKey) && !hidden.includes(defaultKey)));
}

// Preserve the existing saved-view API and its explicit shared default.
async function syncSharedDefault(
  repos: TransactionRepositories, projectId: ProjectId, userId: UserId,
  tabId: string, enabled: boolean,
) {
  const { shared } = await repos.projectViewTabs.readLayouts(projectId, userId);
  // A legacy flag can outlive a newer project default. Clearing that flag
  // may only clear the matching default, never another tab's selection.
  if (!shared || (!enabled && shared.defaultKey !== tabId)) return;
  const key = enabled ? tabId : null;
  await repos.projectViewTabs.saveLayout(projectId, null, {
    ...shared, defaultKey: key, hidden: shared.hidden.filter(k => k !== key),
  });
}

export function createUiPreferencesUseCases(runtime: WorkRuntime) {
  const { deps, trackedUow, appendOutbox, evaluateProjectAuthz } = runtime;

  function runRead<T>(
    fn: (repos: TransactionRepositories) => Promise<T>,
  ): Promise<T> {
    return deps.uow.runReadOnly
      ? deps.uow.runReadOnly(fn)
      : deps.uow.run(fn);
  }

  async function loadLockedReadableProject<T>(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    projectId: ProjectId,
  ): Promise<
    | { ok: true; project: ProjectRecord; role: ProjectRole }
    | { ok: false; result: WorkUseCaseResult<T> }
  > {
    if (!isValidEntityId("prj", projectId)) {
      return { ok: false, result: fail(404, "NOT_FOUND", "error.notFound") };
    }
    const project = await repos.projects.findByIdForUpdate(projectId);
    if (!project) {
      return { ok: false, result: fail(404, "NOT_FOUND", "error.notFound") };
    }
    const role = await resolveActorProjectRole(repos, actor.userId, project);
    const readAuthz = await evaluateProjectAuthz(repos, actor, project, {
      resourceType: "project",
      resourceId: project.id,
      resourceVersion: project.version,
      action: "read",
      legacyAllowed: canReadProject(role) && role !== null,
    });
    if (!readAuthz.allowed || role === null) {
      await appendOutbox(repos, {
        workspaceId: project.workspaceId, projectId: project.id,
        eventType: "project.read.denied", action: "project.read", outcome: "denied",
        actor, targetType: "project", targetId: project.id,
        reasonCode: readAuthz.deniedByDualEnforcement ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN",
        payload: { projectId: project.id },
      });
      return { ok: false, result: fail(404, "NOT_FOUND", "error.notFound") };
    }
    return { ok: true, project, role };
  }

  async function loadLockedWritableProject<T>(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    projectId: ProjectId,
    operation: "write" | "delete" | "shareLayout",
    targetId?: string,
  ): Promise<LockedProjectResult<T>> {
    const loaded = await loadLockedReadableProject<T>(repos, actor, projectId);
    if (!loaded.ok) {
      return loaded;
    }
    const sharedLayout = operation === "shareLayout";
    const mutationAction = sharedLayout ? "write" : operation;
    const effectiveTargetId = targetId ?? loaded.project.id;
    const writeAuthz = await evaluateProjectAuthz(
      repos,
      actor,
      loaded.project,
      {
        resourceType: "view_tab",
        resourceId: effectiveTargetId,
        resourceVersion: loaded.project.version,
        action: mutationAction,
        legacyAllowed: canWriteProjectTasks(loaded.role),
      },
    );
    if (!writeAuthz.allowed) {
      const isDelete = mutationAction === "delete";
      await appendOutbox(repos, {
        workspaceId: loaded.project.workspaceId,
        projectId: loaded.project.id,
        eventType: isDelete
          ? "project.view_tab.delete.denied"
          : "project.view_tab.write.denied",
        action: isDelete
          ? "project.view_tab.delete"
          : "project.view_tab.write",
        outcome: "denied",
        actor,
        targetType: effectiveTargetId === loaded.project.id ? "project" : "project_view_tab",
        targetId: effectiveTargetId,
        reasonCode: writeAuthz.deniedByDualEnforcement ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN",
        payload: {
          projectId: loaded.project.id,
          ...(sharedLayout ? { scope: "shared" } : {}),
          ...(writeAuthz.deniedByDualEnforcement ? {
            accessKitReasonCode: writeAuthz.reasonCode,
            policyRevision: writeAuthz.policyRevision,
          } : {}),
        },
      });
      return { ok: false, result: fail(403, "FORBIDDEN", "error.forbidden") };
    }
    return { ok: true, project: loaded.project };
  }

  async function loadReadableProject<T>(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    projectId: ProjectId,
  ): Promise<LockedProjectResult<T>> {
    if (!isValidEntityId("prj", projectId)) {
      return { ok: false, result: fail(404, "NOT_FOUND", "error.notFound") };
    }
    const project = await repos.projects.findById(projectId);
    if (!project) {
      return { ok: false, result: fail(404, "NOT_FOUND", "error.notFound") };
    }
    const role = await resolveActorProjectRole(repos, actor.userId, project);
    const prjReadAuthz = await evaluateProjectAuthz(repos, actor, project, {
      resourceType: "project",
      resourceId: project.id,
      resourceVersion: project.version,
      action: "read",
      legacyAllowed: canReadProject(role) && role !== null,
      entryPoint: "list",
    });
    if (!prjReadAuthz.allowed || role === null) {
      return { ok: false, result: fail(404, "NOT_FOUND", "error.notFound") };
    }
    const listAuthz = await evaluateProjectAuthz(repos, actor, project, {
      resourceType: "view_tab",
      resourceId: project.id,
      resourceVersion: project.version,
      action: "list",
      legacyAllowed: canReadProject(role) && role !== null,
      entryPoint: "list",
    });
    if (!listAuthz.allowed) {
      return { ok: false, result: fail(404, "NOT_FOUND", "error.notFound") };
    }
    return { ok: true, project };
  }

  return {
    ...personalListOperations(runtime),
    async getUserUiPreferences(
      actor: AuditActorContext,
    ): Promise<WorkUseCaseResult<UserUiPreferencesResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      return runRead(async (repos) => {
        const record = await repos.userUiPreferences.findByUserId(actor.userId!);
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            preferences: toUserUiPreferencesDto(record),
          },
        };
      });
    },

    async updateUserUiPreferences(
      actor: AuditActorContext,
      input: UpdateUserUiPreferencesRequest,
    ): Promise<WorkUseCaseResult<UserUiPreferencesResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      for (const key of Object.keys(input)) {
        if (!UPDATE_PREFERENCE_KEYS.has(key)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }
      if (input.theme !== undefined && !isUiTheme(input.theme)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.sidebarWidth !== undefined &&
        !isValidSidebarWidth(input.sidebarWidth)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.sidebarCollapsed !== undefined &&
        typeof input.sidebarCollapsed !== "boolean"
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.locale !== undefined &&
        input.locale !== null &&
        !isSupportedUiLocale(input.locale)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      const userId = actor.userId;
      const themeInput: UiTheme | undefined = isUiTheme(input.theme)
        ? input.theme
        : undefined;
      const sidebarWidthInput: number | undefined = isValidSidebarWidth(
        input.sidebarWidth,
      )
        ? input.sidebarWidth
        : undefined;
      const sidebarCollapsedInput: boolean | undefined =
        typeof input.sidebarCollapsed === "boolean"
          ? input.sidebarCollapsed
          : undefined;
      const localeInput: SupportedUiLocale | null | undefined =
        input.locale === null
          ? null
          : isSupportedUiLocale(input.locale)
            ? input.locale
            : undefined;
      return trackedUow.run(async (repos) => {
        const lockedUser = repos.users.findByIdForUpdate
          ? await repos.users.findByIdForUpdate(userId)
          : await repos.users.findById(userId);
        if (!lockedUser) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const existing = await repos.userUiPreferences.findByUserId(userId);
        const current = toUserUiPreferencesDto(existing);
        const expected = existing ? input.expectedUpdatedAt : input.expectedUpdatedAt ?? null;
        if (expected !== null && !isTimestamp(expected)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (expected !== current.updatedAt) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict");
        }
        const theme: UiTheme = themeInput ?? current.theme;
        const sidebarWidth = sidebarWidthInput ?? current.sidebarWidth;
        const sidebarCollapsed =
          sidebarCollapsedInput ?? current.sidebarCollapsed;
        const locale: SupportedUiLocale | null =
          localeInput !== undefined ? localeInput : current.locale;
        const updatedAt = nextTimestamp(deps.clock.now().toISOString(), current.updatedAt);
        const record = await repos.userUiPreferences.upsert({
          userId,
          theme,
          sidebarWidth,
          sidebarCollapsed,
          locale,
          updatedAt,
        });

        await appendOutbox(repos, {
          workspaceId: null,
          projectId: null,
          eventType: "user.preferences.updated",
          action: "user.preferences.update",
          outcome: "succeeded",
          actor,
          targetType: "user",
          targetId: userId,
          reasonCode: null,
          payload: {
            userId,
            theme,
            sidebarWidth,
            sidebarCollapsed,
            locale,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            preferences: toUserUiPreferencesDto(record),
          },
        };
      });
    },

    async listProjectViewTabs(
      actor: AuditActorContext,
      projectId: ProjectId,
    ): Promise<WorkUseCaseResult<ProjectViewTabListResponse>> {
      return runRead(async (repos) => {
        const loaded = await loadReadableProject<ProjectViewTabListResponse>(
          repos,
          actor,
          projectId,
        );
        if (!loaded.ok) {
          return loaded.result;
        }
        const tabs = await repos.projectViewTabs.listByProject(projectId);
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            projectId,
            tabs: tabs.map(toProjectViewTabDto),
            settings: await tabSettings(repos, projectId, actor.userId!, tabs),
          },
        };
      });
    },

    async saveProjectTabs(
      actor: AuditActorContext, projectId: ProjectId, input: SaveProjectTabsRequest,
    ): Promise<WorkUseCaseResult<ProjectViewTabListResponse>> {
      if (!actor.userId || !isPlainObject(input) ||
          Object.keys(input).some(k => !["scope", "expectedRevision", "layout"].includes(k)) ||
          !["personal", "shared"].includes(input.scope) || typeof input.expectedRevision !== "string") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const userId = actor.userId;
      const shared = input.scope === "shared";
      return trackedUow.run(async repos => {
        const loaded = shared
          ? await loadLockedWritableProject<ProjectViewTabListResponse>(repos, actor, projectId, "shareLayout")
          : await loadLockedReadableProject<ProjectViewTabListResponse>(repos, actor, projectId);
        if (!loaded.ok) return loaded.result;
        if (shared && (loaded.project.archivedAt || loaded.project.deletedAt)) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const tabs = await repos.projectViewTabs.listByProject(projectId);
        const settings = await tabSettings(repos, projectId, userId, tabs);
        if (input.expectedRevision !== settings.revision) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict");
        }
        if (!validTabLayout(input.layout, tabs)) return fail(400, "VALIDATION_ERROR", "error.validation");
        await repos.projectViewTabs.saveLayout(projectId, shared ? null : userId, input.layout);
        if (shared) {
          await appendOutbox(repos, {
            workspaceId: loaded.project.workspaceId, projectId, actor,
            eventType: "project.view_tab.reordered", action: "project.view_tab.reorder",
            outcome: "succeeded", targetType: "project", targetId: projectId,
            reasonCode: null, payload: { projectId, scope: "shared", reset: input.layout === null },
          });
        }
        return { ok: true, data: {
          contractVersion: CONTRACT_VERSION, projectId, tabs: tabs.map(toProjectViewTabDto),
          settings: await tabSettings(repos, projectId, userId, tabs),
        } };
      });
    },

    async createProjectViewTab(
      actor: AuditActorContext,
      projectId: ProjectId,
      input: CreateProjectViewTabRequest,
    ): Promise<WorkUseCaseResult<ProjectViewTabResponse>> {
      if (!isValidEntityId("prj", projectId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        !isPlainObject(input) ||
        hasUnexpectedKeys(
          input as Record<string, unknown>,
          CREATE_PROJECT_VIEW_TAB_KEYS,
        )
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const name = normalizeTabName(input.name);
      if (name === null) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (!isProjectViewKind(input.viewKind)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const viewKind = input.viewKind as ProjectViewKind;
      const rawFilters = sanitizeProjectViewTabFilters(input.filters);
      if (rawFilters === null) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      let icon: string | null = null;
      if (input.icon !== undefined) {
        const normalizedIcon = normalizeProjectViewIcon(input.icon);
        if (!normalizedIcon.ok) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        icon = normalizedIcon.icon;
      }
      const rawLayout = sanitizeProjectViewLayout(input.layout);
      if (rawLayout === null) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        !viewKindSupportsTaskFilters(viewKind) &&
        (hasNonEmptyViewTabFilters(rawFilters) ||
          hasNonEmptyViewTabLayout(rawLayout))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const filters: ProjectViewTabFilterDto = viewKindSupportsTaskFilters(
        viewKind,
      )
        ? rawFilters
        : {};
      const layout: ProjectViewLayoutDto = viewKindSupportsTaskFilters(viewKind)
        ? rawLayout
        : {};
      if (
        input.isDefault !== undefined &&
        typeof input.isDefault !== "boolean"
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const isDefault = input.isDefault === true;

      let idempotencyKey: string | null = null;
      if (input.idempotencyKey !== undefined) {
        if (typeof input.idempotencyKey !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
        if (!idempotencyKey) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }

      const fingerprint = canonicalizeIdempotencyPayload({
        projectId,
        name,
        viewKind,
        filters,
        ...(icon !== null ? { icon } : {}),
        ...(hasNonEmptyViewTabLayout(layout) ? { layout } : {}),
        isDefault,
      });

      for (
        let attempt = 0;
        attempt < MAX_IDEMPOTENCY_RACE_RETRIES + 2;
        attempt += 1
      ) {
        try {
          return await trackedUow.run(async (repos) => {
            const locked = await loadLockedWritableProject<ProjectViewTabResponse>(
              repos,
              actor,
              projectId,
              "write",
              projectId,
            );
            if (!locked.ok) {
              return locked.result;
            }
            const project = locked.project;

            if (idempotencyKey !== null) {
              const existing = await repos.idempotency.findByKey(
                actor.userId!,
                PROJECT_VIEW_TAB_CREATE_OPERATION,
                idempotencyKey,
              );
              if (existing) {
                if (existing.requestFingerprint !== fingerprint) {
                  return fail(409, "CONFLICT", "error.idempotencyConflict");
                }
                if (!isValidEntityId("vtb", existing.targetId)) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                const replay = await repos.projectViewTabs.findById(
                  existing.targetId,
                );
                if (!replay || replay.projectId !== projectId) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                return {
                  ok: true,
                  data: {
                    contractVersion: CONTRACT_VERSION,
                    tab: toProjectViewTabDto(replay),
                    idempotentReplay: true,
                  },
                };
              }
            }

            if (!await validFieldFilters(repos, projectId, filters)) return fail(400, "VALIDATION_ERROR", "error.validation");
            const existingTabs =
              await repos.projectViewTabs.listByProject(projectId);
            // Legacy callers cannot distinguish a retry from an intentional copy.
            // Check under the project lock, before changing defaults or emitting events.
            if (idempotencyKey === null && existingTabs.some(tab =>
              tab.createdBy === actor.userId && tab.name === name && tab.viewKind === viewKind &&
              tab.isDefault === isDefault && tab.icon === icon &&
              canonicalizeIdempotencyPayload(tab.filters) === canonicalizeIdempotencyPayload(filters) &&
              canonicalizeIdempotencyPayload(tab.layout) === canonicalizeIdempotencyPayload(layout)
            )) {
              return fail(409, "CONFLICT", "error.idempotencyConflict");
            }
            if (existingTabs.length >= MAX_PROJECT_VIEW_TABS) {
              return fail(409, "CONFLICT", "error.conflict");
            }

            const nowIso = deps.clock.now().toISOString();
            if (isDefault) {
              await repos.projectViewTabs.clearDefaultForProject(
                projectId,
                nowIso,
              );
            }
            const highestPosition = existingTabs.reduce(
              (highest, tab) => Math.max(highest, tab.position),
              -1,
            );
            const tab = await repos.projectViewTabs.create({
              id: deps.idGenerator.next("vtb"),
              workspaceId: project.workspaceId,
              projectId,
              name,
              viewKind,
              filters,
              ...(input.icon !== undefined ? { icon } : {}),
              ...(input.layout !== undefined ? { layout } : {}),
              position: highestPosition + 1,
              isDefault,
              createdBy: actor.userId,
              createdAt: nowIso,
            });

            if (isDefault) await syncSharedDefault(repos, projectId, actor.userId!, tab.id, true);
            const response: ProjectViewTabResponse = {
              contractVersion: CONTRACT_VERSION,
              tab: toProjectViewTabDto(tab),
              ...(idempotencyKey !== null ? { idempotentReplay: false } : {}),
            };

            if (idempotencyKey !== null) {
              const inserted = await repos.idempotency.createIfAbsent({
                actorUserId: actor.userId!,
                operation: PROJECT_VIEW_TAB_CREATE_OPERATION,
                idempotencyKey,
                requestFingerprint: fingerprint,
                workspaceId: project.workspaceId,
                projectId,
                targetType: "project_view_tab",
                targetId: tab.id,
                responseJson: JSON.stringify(response),
                createdAt: nowIso,
              });
              if (!inserted) {
                throw new IdempotencyRaceRollbackError();
              }
            }

            await appendOutbox(repos, {
              workspaceId: project.workspaceId,
              projectId,
              eventType: "project.view_tab.created",
              action: "project.view_tab.create",
              outcome: "succeeded",
              actor,
              targetType: "project_view_tab",
              targetId: tab.id,
              reasonCode: null,
              payload: {
                projectId,
                tabId: tab.id,
                name: tab.name,
                viewKind: tab.viewKind,
                icon: tab.icon,
                position: tab.position,
                isDefault: tab.isDefault,
                tabVersion: tab.version,
              },
            });

            return { ok: true, data: response };
          });
        } catch (error) {
          if (error instanceof IdempotencyRaceRollbackError) {
            continue;
          }
          throw error;
        }
      }
      throw new Error("Idempotency race retry budget exceeded");
    },

    async updateProjectViewTab(
      actor: AuditActorContext,
      projectId: ProjectId,
      tabId: string,
      input: UpdateProjectViewTabRequest,
    ): Promise<WorkUseCaseResult<ProjectViewTabResponse>> {
      if (!isValidEntityId("prj", projectId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (!isValidEntityId("vtb", tabId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        !isPlainObject(input) ||
        hasUnexpectedKeys(
          input as Record<string, unknown>,
          UPDATE_PROJECT_VIEW_TAB_KEYS,
        )
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        typeof input.expectedVersion !== "number" ||
        !Number.isSafeInteger(input.expectedVersion) ||
        input.expectedVersion < 1
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      let name: string | undefined;
      if (input.name !== undefined) {
        const normalized = normalizeTabName(input.name);
        if (normalized === null) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        name = normalized;
      }
      if (
        input.viewKind !== undefined &&
        !isProjectViewKind(input.viewKind)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      let filters: ProjectViewTabFilterDto | undefined;
      if (input.filters !== undefined) {
        const normalized = sanitizeProjectViewTabFilters(input.filters);
        if (normalized === null) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        filters = normalized;
      }
      let icon: string | null | undefined;
      if (input.icon !== undefined) {
        const normalizedIcon = normalizeProjectViewIcon(input.icon);
        if (!normalizedIcon.ok) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        icon = normalizedIcon.icon;
      }
      let layout: ProjectViewLayoutDto | undefined;
      if (input.layout !== undefined) {
        const normalizedLayout = sanitizeProjectViewLayout(input.layout);
        if (normalizedLayout === null) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        layout = normalizedLayout;
      }
      if (
        input.isDefault !== undefined &&
        typeof input.isDefault !== "boolean"
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      return runWorkTx(trackedUow, async (repos) => {
        const locked = await loadLockedWritableProject<ProjectViewTabResponse>(
          repos,
          actor,
          projectId,
          "write",
          tabId,
        );
        if (!locked.ok) {
          return locked.result;
        }
        const project = locked.project;
        const existing = await repos.projectViewTabs.findById(
          tabId as ProjectViewTabId,
        );
        if (!existing || existing.projectId !== projectId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (existing.version !== input.expectedVersion) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
            currentVersion: existing.version,
          });
        }
        if (filters && !await validFieldFilters(repos, projectId, filters)) return fail(400, "VALIDATION_ERROR", "error.validation");
        const effectiveViewKind: ProjectViewKind =
          (input.viewKind as ProjectViewKind | undefined) ?? existing.viewKind;
        const effectiveFilters: ProjectViewTabFilterDto =
          filters !== undefined ? filters : existing.filters;
        const effectiveLayout: ProjectViewLayoutDto =
          layout !== undefined ? layout : existing.layout;
        if (
          !viewKindSupportsTaskFilters(effectiveViewKind) &&
          (hasNonEmptyViewTabFilters(effectiveFilters) ||
            hasNonEmptyViewTabLayout(effectiveLayout))
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const nextFilters =
          filters !== undefined
            ? viewKindSupportsTaskFilters(effectiveViewKind)
              ? filters
              : {}
            : undefined;
        const nextLayout =
          layout !== undefined
            ? viewKindSupportsTaskFilters(effectiveViewKind)
              ? layout
              : {}
            : undefined;

        const nowIso = deps.clock.now().toISOString();
        if (input.isDefault === true && !existing.isDefault) {
          await repos.projectViewTabs.clearDefaultForProject(projectId, nowIso);
        }
        const updated = await repos.projectViewTabs.updateWithVersion({
          id: existing.id,
          ...(name !== undefined ? { name } : {}),
          ...(input.viewKind !== undefined
            ? { viewKind: input.viewKind as ProjectViewKind }
            : {}),
          ...(nextFilters !== undefined ? { filters: nextFilters } : {}),
          ...(icon !== undefined ? { icon } : {}),
          ...(nextLayout !== undefined ? { layout: nextLayout } : {}),
          ...(input.isDefault !== undefined
            ? { isDefault: input.isDefault }
            : {}),
          expectedVersion: input.expectedVersion,
          updatedAt: nowIso,
        });
        if (!updated.ok) {
          // The default flag may already have been cleared; roll back so a
          // failed update never changes the current default tab.
          if (updated.reason === "VERSION_CONFLICT") {
            throw new RollbackWorkResultError(
              fail(409, "VERSION_CONFLICT", "error.versionConflict", {
                currentVersion: updated.currentVersion,
              }),
            );
          }
          throw new RollbackWorkResultError(
            fail(404, "NOT_FOUND", "error.notFound"),
          );
        }

        if (input.isDefault || (existing.isDefault && input.isDefault === false)) {
          await syncSharedDefault(repos, projectId, actor.userId!, existing.id, input.isDefault === true);
        }
        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId,
          eventType: "project.view_tab.updated",
          action: "project.view_tab.update",
          outcome: "succeeded",
          actor,
          targetType: "project_view_tab",
          targetId: updated.record.id,
          reasonCode: null,
          payload: {
            projectId,
            tabId: updated.record.id,
            name: updated.record.name,
            viewKind: updated.record.viewKind,
            icon: updated.record.icon,
            position: updated.record.position,
            isDefault: updated.record.isDefault,
            tabVersion: updated.record.version,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            tab: toProjectViewTabDto(updated.record),
          },
        };
      });
    },

    async reorderProjectViewTabs(
      actor: AuditActorContext,
      projectId: ProjectId,
      input: ReorderProjectViewTabsRequest,
    ): Promise<WorkUseCaseResult<ProjectViewTabListResponse>> {
      if (!isValidEntityId("prj", projectId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (!isPlainObject(input) || !Array.isArray(input.tabIds)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const tabIds: ProjectViewTabId[] = [];
      const seen = new Set<string>();
      for (const rawId of input.tabIds) {
        if (typeof rawId !== "string" || !isValidEntityId("vtb", rawId)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (seen.has(rawId)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        seen.add(rawId);
        tabIds.push(rawId);
      }

      return trackedUow.run(async (repos) => {
        const locked =
          await loadLockedWritableProject<ProjectViewTabListResponse>(
            repos,
            actor,
            projectId,
            "write",
            projectId,
          );
        if (!locked.ok) {
          return locked.result;
        }
        const project = locked.project;
        const existing = await repos.projectViewTabs.listByProject(projectId);
        const comparison = checkOrder(input.expectedOrder, existing.map(t => t.id));
        if (comparison === "invalid") return fail(400, "VALIDATION_ERROR", "error.validation");
        if (comparison === "conflict") return fail(409, "VERSION_CONFLICT", "error.versionConflict");
        if (
          existing.length !== tabIds.length ||
          tabIds.some((id) => !existing.some((tab) => tab.id === id))
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }

        const nowIso = deps.clock.now().toISOString();
        await repos.projectViewTabs.reorderPositions(
          projectId,
          tabIds.map((id, index) => ({ id, position: index })),
          nowIso,
        );
        const reordered = await repos.projectViewTabs.listByProject(projectId);
        const { shared } = await tabSettings(repos, projectId, actor.userId!, reordered);
        if (shared) {
          let index = 0;
          const order = shared.order.map(key => isValidEntityId("vtb", key) ? tabIds[index++]! : key);
          await repos.projectViewTabs.saveLayout(projectId, null, { ...shared, order });
        }

        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId,
          eventType: "project.view_tab.reordered",
          action: "project.view_tab.reorder",
          outcome: "succeeded",
          actor,
          targetType: "project",
          targetId: projectId,
          reasonCode: null,
          payload: {
            projectId,
            tabIds,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            projectId,
            tabs: reordered.map(toProjectViewTabDto),
          },
        };
      });
    },

    async deleteProjectViewTab(
      actor: AuditActorContext,
      projectId: ProjectId,
      tabId: string,
      expectedVersion?: number,
    ): Promise<WorkUseCaseResult<DeleteProjectViewTabResponse>> {
      if (!isValidEntityId("prj", projectId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (!isValidEntityId("vtb", tabId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        expectedVersion !== undefined &&
        (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      return trackedUow.run(async (repos) => {
        const locked =
          await loadLockedWritableProject<DeleteProjectViewTabResponse>(
            repos,
            actor,
            projectId,
            "delete",
            tabId,
          );
        if (!locked.ok) {
          return locked.result;
        }
        const project = locked.project;
        const existing = await repos.projectViewTabs.findById(
          tabId as ProjectViewTabId,
        );
        if (!existing || existing.projectId !== projectId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (expectedVersion === undefined) return fail(400, "VALIDATION_ERROR", "error.validation");
        const deleted = await repos.projectViewTabs.deleteWithVersion({
          id: existing.id,
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        });
        if (!deleted.ok) {
          if (deleted.reason === "VERSION_CONFLICT") {
            return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
              currentVersion: deleted.currentVersion,
            });
          }
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId,
          eventType: "project.view_tab.deleted",
          action: "project.view_tab.delete",
          outcome: "succeeded",
          actor,
          targetType: "project_view_tab",
          targetId: deleted.record.id,
          reasonCode: null,
          payload: {
            projectId,
            tabId: deleted.record.id,
            tabVersion: deleted.record.version,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            tabId: deleted.record.id,
            deleted: true,
          },
        };
      });
    },
  };
}
