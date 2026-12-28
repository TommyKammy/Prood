import { checkOrder } from "./display-version.js";
import { japanDate } from "@prood/domain";
import { pendingSources } from "./investments.js";
import {
  type InvestmentFlow, CONTRACT_VERSION,
  type CloneProjectRequest,
  type CreateProjectRequest,
  type DeleteProjectResponse,
  type ProjectLifecycleRequest,
  type ProjectListResponse,
  type MoveSidebarProjectRequest,
  type SidebarProjectOrderResponse,
  type ProjectResponse,
  type ProjectReusePreviewResponse,
  type ProjectViewTabFilterDto,
  type UpdateProjectRequest,
} from "@prood/contracts";
import {
  canManageProject,
  canReadProject,
  compareSortOrder,
  computeNextCronFireAt,
  DEFAULT_WORKSPACE_TIMEZONE,
  generateInitialSortOrders,
  isProjectColor,
  isProjectHealthStatus,
  isValidEntityId,
  isValidIsoDate,
  isValidProjectIcon,
  isValidProjectKind,
  isValidProjectVisibility,
  MAX_CLONE_PROJECT_TASKS,
  MAX_PROJECT_DESCRIPTION_LENGTH,
  MAX_PROJECT_NAME_LENGTH,
  type AuditActorContext,
  type EventChannel,
  type ProjectColor,
  type ProjectHealthStatus,
  type ProjectId,
  type ProjectReuseWarning,
  type ProjectRole,
  type SectionId,
  type StatusId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type {
  ProjectRecord,
  ProjectStatusRecord,
  TaskRecord,
  TransactionRepositories,
} from "../persistence.js";
import { resolveActorProjectRole } from "../work-helpers.js";
import { clearInvalidProjectLeadInTx } from "./planning.js";
import {
  applyRelativeOffsetDays,
  buildProjectReusePreviewInTx,
  captureProjectReuseExtrasInTx,
  computeRelativeOffsetDays,
  instantiateCustomFieldsInTx,
  instantiateDependenciesInTx,
  instantiatePausedAutomationsInTx,
  instantiateViewTabsAndSharedLayoutInTx,
  writeTaskCustomFieldValuesInTx,
} from "./project-reuse-helpers.js";
import {
  fail,
  isPlainObject,
  toDevProjectSettingsDto,
  toProjectDto,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";

const SIDEBAR_MOVE_KEYS = new Set(["projectId", "targetId", "placement", "scope", "expectedOrder"]);

const CREATE_PROJECT_KEYS = new Set([
  "name",
  "description",
  "kind",
  "visibility",
  "color",
  "icon",
  "projectStatus",
  "locale",
]);

const UPDATE_PROJECT_KEYS = new Set([
  "name",
  "description",
  "visibility",
  "color",
  "icon",
  "projectStatus",
  "expectedVersion",
]);

const LIFECYCLE_PROJECT_KEYS = new Set(["expectedVersion"]);

const CLONE_PROJECT_KEYS = new Set([
  "name",
  "description",
  "visibility",
  "includeSections",
  "includeTasks",
  "includeViewTabs",
  "includeCustomFields",
  "includeDependencies",
  "includeAutomations",
  "baseDate",
]);

function hasUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): boolean {
  return Object.keys(obj).some((key) => !allowed.has(key));
}

function parseOptionalExpectedVersion(
  value: unknown,
): { ok: true; value: number | undefined } | { ok: false } {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    return { ok: false };
  }
  return { ok: true, value };
}

function parseOptionalNullableColor(
  value: unknown,
): { ok: true; value: ProjectColor | null | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null) return { ok: true, value: null };
  if (isProjectColor(value)) return { ok: true, value };
  return { ok: false };
}

function parseOptionalNullableIcon(
  value: unknown,
): { ok: true; value: string | null | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null) return { ok: true, value: null };
  if (typeof value !== "string") return { ok: false };
  const trimmed = value.trim();
  if (!trimmed) return { ok: true, value: null };
  return isValidProjectIcon(trimmed)
    ? { ok: true, value: trimmed }
    : { ok: false };
}

function parseOptionalNullableProjectStatus(
  value: unknown,
): { ok: true; value: ProjectHealthStatus | null | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, value: undefined };
  if (value === null) return { ok: true, value: null };
  if (isProjectHealthStatus(value)) return { ok: true, value };
  return { ok: false };
}

function topologicallyOrderCloneTasks(tasks: readonly TaskRecord[]): TaskRecord[] {
  const byId = new Map<TaskPublicId, TaskRecord>(tasks.map((t) => [t.id, t]));
  const ordered: TaskRecord[] = [];
  const visiting = new Set<TaskPublicId>();
  const visited = new Set<TaskPublicId>();

  const visit = (task: TaskRecord) => {
    if (visited.has(task.id) || visiting.has(task.id)) return;
    visiting.add(task.id);
    if (task.parentTaskId) {
      const parent = byId.get(task.parentTaskId);
      if (parent) {
        visit(parent);
      }
    }
    visiting.delete(task.id);
    visited.add(task.id);
    ordered.push(task);
  };

  for (const task of tasks) {
    visit(task);
  }
  return ordered;
}

class CloneDestTaskWriteDeniedError extends Error {
  constructor(
    readonly info: {
      workspaceId: WorkspaceId;
      sourceProjectId: ProjectId;
      deniedByDualEnforcement: boolean;
      reasonCode?: string | null;
      policyRevision?: number | null;
    },
  ) {
    super("Clone destination task:write denied");
  }
}

export function defaultProjectStatusSeeds(locale?: string) {
  if (locale && /^ja(?:[-_]|$)/i.test(locale.trim())) {
    return [
      { name: "未着手", category: "todo" as const, position: 0 },
      { name: "進行中", category: "in_progress" as const, position: 1 },
      { name: "完了", category: "done" as const, position: 2 },
    ];
  }
  return [
    { name: "To Do", category: "todo" as const, position: 0 },
    { name: "In Progress", category: "in_progress" as const, position: 1 },
    { name: "Done", category: "done" as const, position: 2 },
  ];
}

/** Use the standard creator membership, statuses and project event in a caller-owned transaction. */
export async function insertProjectInTx(
  { deps, appendOutbox }: WorkRuntime, repos: TransactionRepositories, actor: AuditActorContext,
  workspaceId: WorkspaceId, fields: Pick<ProjectRecord, "kind" | "visibility" | "name" | "description"> &
    Partial<Pick<ProjectRecord, "color" | "icon" | "projectStatus">>,
  locale?: string,
) {
  const nowIso = deps.clock.now().toISOString();
  const project = await repos.projects.create({
    id: deps.idGenerator.next("prj"),
    workspaceId,
    ...fields,
    createdAt: nowIso,
  });

  await repos.projects.upsertMembership({
    id: deps.idGenerator.next("mbr"),
    projectId: project.id,
    userId: actor.userId!,
    role: "admin",
    createdAt: nowIso,
  });

  const defaultStatuses: ProjectStatusRecord[] = [];
  const seeds = defaultProjectStatusSeeds(locale);
  for (const seed of seeds) {
    defaultStatuses.push(
      await repos.statuses.create({
        id: deps.idGenerator.next("sts"),
        workspaceId,
        projectId: project.id,
        name: seed.name,
        category: seed.category,
        position: seed.position,
        createdAt: nowIso,
      }),
    );
  }

  await appendOutbox(repos, {
    workspaceId,
    projectId: project.id,
    eventType: "project.created",
    action: "project.create",
    outcome: "succeeded",
    actor,
    targetType: "project",
    targetId: project.id,
    reasonCode: null,
    payload: {
      projectId: project.id,
      kind: project.kind,
      visibility: project.visibility,
      name: project.name,
    },
  });

  return { project, defaultStatuses };
}

export function createProjectUseCases(runtime: WorkRuntime) {
  const {
    deps,
    trackedUow,
    appendOutbox,
    resolveReadableProjectRefInTx,
    evaluateProjectAuthz,
    buildVisibleProjectDtosInTx,
    checkAuditBackpressure,
  } = runtime;

  async function listVisibleProjects(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    workspaceId: WorkspaceId,
    options?: { includeArchived?: boolean; includeDeleted?: boolean },
  ) {
    const allProjects = await repos.projects.listByWorkspace(workspaceId, {
      includeArchived: options?.includeArchived === true,
      includeDeleted: options?.includeDeleted === true,
    });
    const visibleProjects: Array<{ project: ProjectRecord; role: ProjectRole }> = [];
    for (const project of allProjects) {
      const role = await resolveActorProjectRole(repos, actor.userId, project);
      const legacyVisible =
        canReadProject(role) &&
        role !== null &&
        (project.deletedAt === null || canManageProject(role));
      const evalAllowed =
        project.deletedAt === null
          ? (
              await evaluateProjectAuthz(repos, actor, project, {
                resourceType: "project",
                resourceId: project.id,
                resourceVersion: project.version,
                action: "list",
                legacyAllowed: canReadProject(role) && role !== null,
                entryPoint: "list",
              })
            ).allowed && legacyVisible
          : legacyVisible;
      if (!evalAllowed || role === null) {
        continue;
      }
      visibleProjects.push({ project, role });
    }
    return visibleProjects;
  }

  return {
    async recordEntryAuthFailure(input: {
      channel: EventChannel;
      path: string;
      reasonCode: string;
      detail?: string;
    }): Promise<void> {
      await trackedUow.run(async (repos) => {
        await appendOutbox(repos, {
          workspaceId: null,
          projectId: null,
          eventType: "auth.failed",
          action: "auth.authenticate",
          outcome: "denied",
          actor: {
            userId: null,
            actorType: "anonymous",
            channel: input.channel,
          },
          targetType: "auth",
          targetId: input.path,
          reasonCode: input.reasonCode,
          payload: {
            path: input.path,
            reasonCode: input.reasonCode,
            ...(input.detail ? { detail: input.detail } : {}),
          },
        });
      });
    },

    async recordBreakGlassEvent(input: {
      outcome: "allowed" | "denied";
      path: string;
      reasonCode: string;
      userId?: UserId | null;
      detail?: string;
    }): Promise<void> {
      const eventOutcome =
        input.outcome === "allowed" ? ("succeeded" as const) : ("denied" as const);
      await trackedUow.run(async (repos) => {
        await appendOutbox(repos, {
          workspaceId: null,
          projectId: null,
          eventType:
            input.outcome === "allowed"
              ? "auth.break_glass.succeeded"
              : "auth.break_glass.denied",
          action: "auth.break_glass",
          outcome: eventOutcome,
          actor: {
            userId: input.userId ?? null,
            actorType: input.userId ? "user" : "anonymous",
            channel: "web",
          },
          targetType: "auth",
          targetId: input.path,
          reasonCode: input.reasonCode,
          payload: {
            path: input.path,
            reasonCode: input.reasonCode,
            ...(input.userId ? { userId: input.userId } : {}),
            ...(input.detail ? { detail: input.detail } : {}),
          },
        });
      });
    },

    async createProject(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      input: CreateProjectRequest,
    ): Promise<WorkUseCaseResult<ProjectResponse>> {
      if (!isPlainObject(input) || hasUnknownKeys(input, CREATE_PROJECT_KEYS)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (!name || name.length > MAX_PROJECT_NAME_LENGTH) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const kind = input.kind ?? "general";
      if (typeof kind !== "string" || !isValidProjectKind(kind)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const visibility = input.visibility ?? "workspace";
      if (typeof visibility !== "string" || !isValidProjectVisibility(visibility)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (input.description !== undefined && typeof input.description !== "string") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const description =
        typeof input.description === "string" ? input.description.trim() : "";
      if (description.length > MAX_PROJECT_DESCRIPTION_LENGTH) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      let locale: string | undefined;
      if (input.locale !== undefined) {
        if (typeof input.locale !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const trimmedLocale = input.locale.trim();
        if (
          !trimmedLocale ||
          trimmedLocale.length > 35 ||
          !/^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8})*$/.test(trimmedLocale)
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        locale = trimmedLocale;
      }
      const colorParsed = parseOptionalNullableColor(input.color);
      const iconParsed = parseOptionalNullableIcon(input.icon);
      const statusParsed = parseOptionalNullableProjectStatus(
        input.projectStatus,
      );
      if (!colorParsed.ok || !iconParsed.ok || !statusParsed.ok) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      return trackedUow.run(async (repos) => {
        const workspace = await repos.workspaces.findById(workspaceId);
        if (!workspace) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const wsMembership = actor.userId
          ? await repos.memberships.findByWorkspaceAndUser(workspaceId, actor.userId)
          : null;
        if (!wsMembership || wsMembership.role === "viewer") {
          await appendOutbox(repos, {
            workspaceId,
            projectId: null,
            eventType: "project.create.denied",
            action: "project.create",
            outcome: "denied",
            actor,
            targetType: "workspace",
            targetId: workspaceId,
            reasonCode: "FORBIDDEN",
            payload: { name, kind, visibility },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const { project, defaultStatuses } = await insertProjectInTx(runtime, repos, actor, workspaceId, {
          kind,
          visibility,
          name,
          description,
          ...(colorParsed.value !== undefined
            ? { color: colorParsed.value }
            : {}),
          ...(iconParsed.value !== undefined
            ? { icon: iconParsed.value }
            : {}),
          ...(statusParsed.value !== undefined
            ? { projectStatus: statusParsed.value }
            : {}),
        }, locale);

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            project: toProjectDto(project, defaultStatuses, null, "admin"),
          },
        };
      });
    },

    async listProjects(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      options?: { includeArchived?: boolean; includeDeleted?: boolean },
    ): Promise<WorkUseCaseResult<ProjectListResponse>> {
      return trackedUow.run(async (repos) => {
        const wsMembership = actor.userId
          ? await repos.memberships.findByWorkspaceAndUser(workspaceId, actor.userId)
          : null;
        if (!wsMembership) {
          await appendOutbox(repos, {
            workspaceId: null,
            projectId: null,
            eventType: "project.list.denied",
            action: "project.list",
            outcome: "denied",
            actor,
            targetType: "workspace",
            targetId: workspaceId,
            reasonCode: "FORBIDDEN",
            payload: { workspaceId },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const visibleProjects = await listVisibleProjects(repos, actor, workspaceId, options);
        const visible = await buildVisibleProjectDtosInTx(repos, visibleProjects);
        const stored = !options?.includeArchived && !options?.includeDeleted
          ? await repos.projects.listSidebarOrder(workspaceId, wsMembership.userId)
          : [];
        const ids = new Set(visible.map(p => p.id));
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            projects: visible,
            ...(stored.length
              ? { sidebarProjectIds: [...new Set([...stored, ...ids])].filter(id => ids.has(id)) }
              : {}),
          },
        };
      });
    },

    async moveSidebarProject(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      input: MoveSidebarProjectRequest,
    ): Promise<WorkUseCaseResult<SidebarProjectOrderResponse>> {
      const userId = actor.userId;
      if (!userId || !isValidEntityId("wks", workspaceId)) {
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      if (
        !isPlainObject(input) ||
        Object.keys(input).some(k => !SIDEBAR_MOVE_KEYS.has(k)) ||
        typeof input.projectId !== "string" || !isValidEntityId("prj", input.projectId) ||
        typeof input.targetId !== "string" || !isValidEntityId("prj", input.targetId) ||
        input.projectId === input.targetId ||
        (input.placement !== "before" && input.placement !== "after") ||
        (input.scope !== undefined && input.scope !== "projects" && input.scope !== "favorites")
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      return trackedUow.run(async (repos) => {
        // Serialize reads and moves for both personal lists.
        const member = await repos.memberships.findByWorkspaceAndUser(workspaceId, userId, true);
        if (!member) return fail(403, "FORBIDDEN", "error.forbidden");
        const projects = await listVisibleProjects(repos, actor, workspaceId);
        const visible = new Set(projects.map(({ project }) => project.id));
        const favorites = input.scope === "favorites"
          ? await repos.userFavorites.listByUserAndWorkspace(userId, workspaceId)
          : null;
        const order = favorites
          ? favorites.filter(row => row.targetType === "project").map(row => row.targetId as ProjectId)
          : [...new Set([...await repos.projects.listSidebarOrder(workspaceId, userId), ...visible])];
        const projectIds = order.filter(id => visible.has(id));
        const index = projectIds.indexOf(input.projectId);
        if (index < 0 || !projectIds.includes(input.targetId)) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const comparison = checkOrder(input.expectedOrder, projectIds);
        if (comparison === "invalid") return fail(400, "VALIDATION_ERROR", "error.validation");
        if (comparison === "conflict") return fail(409, "VERSION_CONFLICT", "error.versionConflict");
        projectIds.splice(index, 1);
        const offset = input.placement === "before" ? 0 : 1;
        projectIds.splice(projectIds.indexOf(input.targetId) + offset, 0, input.projectId);

        // Keep hidden or archived slots for future restoration without
        // exposing them to the client. Task favorites remain in their slots.
        let next = 0;
        const reordered = order.map(id => visible.has(id) ? projectIds[next++]! : id);
        if (favorites) {
          // Older concurrent inserts could allocate the same position. Resolve
          // ties in the existing display order so the move survives a reload.
          const positions = new Map<ProjectId | TaskPublicId, number>();
          let projectIndex = 0;
          let position = -1;
          for (const row of favorites) {
            const id = row.targetType === "project" ? reordered[projectIndex++]! : row.targetId;
            position = Math.max(position + 1, row.position);
            if (id !== row.targetId || position !== row.position) positions.set(id, position);
          }
          await repos.userFavorites.setPositions(workspaceId, userId, positions);
        } else {
          await repos.projects.saveSidebarOrder(workspaceId, userId, reordered);
        }
        return { ok: true, data: { contractVersion: CONTRACT_VERSION, projectIds } };
      });
    },

    async listAccessibleProjects(
      actor: AuditActorContext,
      options?: { workspaceId?: WorkspaceId; includeArchived?: boolean },
    ): Promise<WorkUseCaseResult<ProjectListResponse>> {
      const includeArchived = options?.includeArchived === true;
      if (options?.workspaceId !== undefined) {
        if (!isValidEntityId("wks", options.workspaceId)) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        return this.listProjects(actor, options.workspaceId, {
          includeArchived,
        });
      }

      return trackedUow.run(async (repos) => {
        const summaries = actor.userId
          ? await repos.memberships.listSummariesForUser(actor.userId)
          : [];
        const visibleProjects: Array<{ project: ProjectRecord; role: ProjectRole }> = [];
        for (const summary of summaries) {
          const projectsInWs = await repos.projects.listByWorkspace(
            summary.workspaceId,
            { includeArchived },
          );
          for (const project of projectsInWs) {
            const role = await resolveActorProjectRole(repos, actor.userId, project);
            const authz = await evaluateProjectAuthz(repos, actor, project, {
              resourceType: "project",
              resourceId: project.id,
              resourceVersion: project.version,
              action: "list",
              legacyAllowed: canReadProject(role) && role !== null,
              entryPoint: "list",
            });
            if (authz.allowed && role !== null) {
              visibleProjects.push({ project, role });
            }
          }
        }
        visibleProjects.sort((a, b) => {
          if (a.project.workspaceId !== b.project.workspaceId) {
            return a.project.workspaceId < b.project.workspaceId ? -1 : 1;
          }
          if (a.project.createdAt !== b.project.createdAt) {
            return a.project.createdAt < b.project.createdAt ? -1 : 1;
          }
          return a.project.id < b.project.id
            ? -1
            : a.project.id > b.project.id
              ? 1
              : 0;
        });

        const visible = await buildVisibleProjectDtosInTx(repos, visibleProjects);
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            projects: visible,
          },
        };
      });
    },

    async getProject(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      projectRef: string,
    ): Promise<WorkUseCaseResult<ProjectResponse>> {
      return this.getProjectByRef(actor, projectRef, { workspaceId });
    },

    async getProjectByRef(
      actor: AuditActorContext,
      projectRef: string,
      options?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<ProjectResponse>> {
      return trackedUow.run(async (repos) => {
        const resolved = await resolveReadableProjectRefInTx<ProjectResponse>(
          repos,
          actor,
          projectRef,
          options,
        );
        if (!resolved.found) {
          if (resolved.deniedProject) {
            await appendOutbox(repos, {
              workspaceId: resolved.deniedProject.workspaceId,
              projectId: resolved.deniedProject.id,
              eventType: "project.read.denied",
              action: "project.read",
              outcome: "denied",
              actor,
              targetType: "project",
              targetId: resolved.deniedProject.id,
              reasonCode: "FORBIDDEN",
              payload: { projectId: resolved.deniedProject.id },
            });
          }
          return resolved.failure;
        }

        const { project, role } = resolved;
        const statuses = await repos.statuses.listByProject(project.id);
        const ns = await repos.issueKeys.findNamespaceByProjectId(project.id);
        const prefixes = ns
          ? await repos.issueKeys.listPrefixesByNamespace(ns.id)
          : [];
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            project: toProjectDto(
              project,
              statuses,
              ns ? toDevProjectSettingsDto(ns, prefixes) : null,
              role,
            ),
          },
        };
      });
    },

    async updateProject(
      actor: AuditActorContext,
      projectId: ProjectId,
      input: UpdateProjectRequest,
    ): Promise<WorkUseCaseResult<ProjectResponse>> {
      if (!isValidEntityId("prj", projectId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (!isPlainObject(input) || hasUnknownKeys(input, UPDATE_PROJECT_KEYS)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const expectedVersionParsed = parseOptionalExpectedVersion(
        input.expectedVersion,
      );
      if (!expectedVersionParsed.ok || expectedVersionParsed.value === undefined) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const hasMutationField =
        input.name !== undefined ||
        input.description !== undefined ||
        input.visibility !== undefined ||
        input.color !== undefined ||
        input.icon !== undefined ||
        input.projectStatus !== undefined;
      if (!hasMutationField) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      let nextName: string | undefined;
      if (input.name !== undefined) {
        if (typeof input.name !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        nextName = input.name.trim();
        if (!nextName || nextName.length > MAX_PROJECT_NAME_LENGTH) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }
      let nextDescription: string | undefined;
      if (input.description !== undefined) {
        if (typeof input.description !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        nextDescription = input.description.trim();
        if (nextDescription.length > MAX_PROJECT_DESCRIPTION_LENGTH) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }
      let nextVisibility: ProjectRecord["visibility"] | undefined;
      if (input.visibility !== undefined) {
        if (
          typeof input.visibility !== "string" ||
          !isValidProjectVisibility(input.visibility)
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        nextVisibility = input.visibility;
      }
      const colorParsed = parseOptionalNullableColor(input.color);
      const iconParsed = parseOptionalNullableIcon(input.icon);
      const statusParsed = parseOptionalNullableProjectStatus(
        input.projectStatus,
      );
      if (!colorParsed.ok || !iconParsed.ok || !statusParsed.ok) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      return trackedUow.run(async (repos) => {
        const project = await repos.projects.findByIdIncludingLifecycle(
          projectId,
          true,
        );
        if (!project) {
          return fail(404, "NOT_FOUND", "error.notFound");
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
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.update.denied",
            action: "project.update",
            outcome: "denied",
            actor,
            targetType: "project",
            targetId: project.id,
            reasonCode: readAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: { projectId: project.id },
          });
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (project.deletedAt !== null) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const adminAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "admin",
          legacyAllowed: canManageProject(role),
        });
        if (!adminAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.update.denied",
            action: "project.update",
            outcome: "denied",
            actor,
            targetType: "project",
            targetId: project.id,
            reasonCode: adminAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: { projectId: project.id },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (project.archivedAt !== null) {
          return fail(409, "CONFLICT", "error.projectArchived");
        }
        if (expectedVersionParsed.value === undefined) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (project.version !== expectedVersionParsed.value) {
          return fail(409, "VERSION_CONFLICT", "error.conflict", {
            currentVersion: project.version,
          });
        }

        if (nextVisibility !== undefined && project.visibility !== nextVisibility) {
          const blocked = await checkAuditBackpressure<ProjectResponse>(
            "project.visibility.update",
            repos.outbox,
          );
          if (blocked) return blocked;
        }

        const nowIso = deps.clock.now().toISOString();
        const updated = await repos.projects.update(project.id, {
          ...(nextName !== undefined ? { name: nextName } : {}),
          ...(nextDescription !== undefined
            ? { description: nextDescription }
            : {}),
          ...(nextVisibility !== undefined
            ? { visibility: nextVisibility }
            : {}),
          ...(colorParsed.value !== undefined
            ? { color: colorParsed.value }
            : {}),
          ...(iconParsed.value !== undefined ? { icon: iconParsed.value } : {}),
          ...(statusParsed.value !== undefined
            ? { projectStatus: statusParsed.value }
            : {}),
          updatedAt: nowIso,
        });
        if (!updated) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const changes: string[] = [];
        if (nextName !== undefined && nextName !== project.name) changes.push("name");
        if (
          nextDescription !== undefined &&
          nextDescription !== project.description
        ) {
          changes.push("description");
        }
        if (
          nextVisibility !== undefined &&
          nextVisibility !== project.visibility
        ) {
          changes.push("visibility");
          const leadCleared = await clearInvalidProjectLeadInTx(repos, updated);
          if (leadCleared === "cleared") {
            changes.push("leadId");
          }
        }
        if (colorParsed.value !== undefined && colorParsed.value !== project.color) {
          changes.push("color");
        }
        if (iconParsed.value !== undefined && iconParsed.value !== project.icon) {
          changes.push("icon");
        }
        if (
          statusParsed.value !== undefined &&
          statusParsed.value !== project.projectStatus
        ) {
          changes.push("projectStatus");
        }

        await appendOutbox(repos, {
          workspaceId: updated.workspaceId,
          projectId: updated.id,
          eventType: "project.updated",
          action: "project.update",
          outcome: "succeeded",
          actor,
          targetType: "project",
          targetId: updated.id,
          reasonCode: null,
          payload: {
            projectId: updated.id,
            changes,
            version: updated.version,
            visibility: updated.visibility,
            color: updated.color,
            icon: updated.icon,
            projectStatus: updated.projectStatus,
          },
        });

        const statuses = await repos.statuses.listByProject(updated.id);
        const ns = await repos.issueKeys.findNamespaceByProjectId(updated.id);
        const prefixes = ns
          ? await repos.issueKeys.listPrefixesByNamespace(ns.id)
          : [];
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            project: toProjectDto(
              updated,
              statuses,
              ns ? toDevProjectSettingsDto(ns, prefixes) : null,
              role,
            ),
          },
        };
      });
    },

    async archiveProject(
      actor: AuditActorContext,
      projectId: ProjectId,
      input?: ProjectLifecycleRequest,
    ): Promise<WorkUseCaseResult<ProjectResponse>> {
      if (!isValidEntityId("prj", projectId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        input !== undefined &&
        (!isPlainObject(input) || hasUnknownKeys(input, LIFECYCLE_PROJECT_KEYS))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const expectedVersionParsed = parseOptionalExpectedVersion(
        input?.expectedVersion,
      );
      if (!expectedVersionParsed.ok) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const blocked =
        await checkAuditBackpressure<ProjectResponse>("project.archive");
      if (blocked) return blocked;

      return trackedUow.run(async (repos) => {
        const project = await repos.projects.findByIdIncludingLifecycle(
          projectId,
          true,
        );
        if (!project) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const role = await resolveActorProjectRole(repos, actor.userId, project);
        const archiveReadAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "read",
          legacyAllowed: canReadProject(role) && role !== null,
        });
        if (!archiveReadAuthz.allowed || role === null) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.archive.denied",
            action: "project.archive",
            outcome: "denied",
            actor,
            targetType: "project",
            targetId: project.id,
            reasonCode: archiveReadAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: {
              projectId: project.id,
              ...(archiveReadAuthz.deniedByDualEnforcement
                ? {
                    accessKitReasonCode: archiveReadAuthz.reasonCode,
                    policyRevision: archiveReadAuthz.policyRevision,
                  }
                : {}),
            },
          });
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (project.deletedAt !== null) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const archiveAdminAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "admin",
          legacyAllowed: canManageProject(role),
        });
        if (!archiveAdminAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.archive.denied",
            action: "project.archive",
            outcome: "denied",
            actor,
            targetType: "project",
            targetId: project.id,
            reasonCode: archiveAdminAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: {
              projectId: project.id,
              ...(archiveAdminAuthz.deniedByDualEnforcement
                ? {
                    accessKitReasonCode: archiveAdminAuthz.reasonCode,
                    policyRevision: archiveAdminAuthz.policyRevision,
                  }
                : {}),
            },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (expectedVersionParsed.value === undefined) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (project.version !== expectedVersionParsed.value) {
          return fail(409, "VERSION_CONFLICT", "error.conflict", {
            currentVersion: project.version,
          });
        }

        let target = project;
        if (project.archivedAt === null) {
          const nowIso = deps.clock.now().toISOString();
          const updated = await repos.projects.update(project.id, {
            archivedAt: nowIso,
            updatedAt: nowIso,
          });
          if (!updated) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          target = updated;
          await appendOutbox(repos, {
            workspaceId: updated.workspaceId,
            projectId: updated.id,
            eventType: "project.archived",
            action: "project.archive",
            outcome: "succeeded",
            actor,
            targetType: "project",
            targetId: updated.id,
            reasonCode: null,
            payload: {
              projectId: updated.id,
              archivedAt: updated.archivedAt,
              version: updated.version,
            },
          });
        }

        const statuses = await repos.statuses.listByProject(target.id);
        const ns = await repos.issueKeys.findNamespaceByProjectId(target.id);
        const prefixes = ns
          ? await repos.issueKeys.listPrefixesByNamespace(ns.id)
          : [];
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            project: toProjectDto(
              target,
              statuses,
              ns ? toDevProjectSettingsDto(ns, prefixes) : null,
              role,
            ),
          },
        };
      });
    },

    async restoreProject(
      actor: AuditActorContext,
      projectId: ProjectId,
      input?: ProjectLifecycleRequest,
    ): Promise<WorkUseCaseResult<ProjectResponse>> {
      if (!isValidEntityId("prj", projectId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        input !== undefined &&
        (!isPlainObject(input) || hasUnknownKeys(input, LIFECYCLE_PROJECT_KEYS))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const expectedVersionParsed = parseOptionalExpectedVersion(
        input?.expectedVersion,
      );
      if (!expectedVersionParsed.ok) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const blocked =
        await checkAuditBackpressure<ProjectResponse>("project.restore");
      if (blocked) return blocked;

      return trackedUow.run(async (repos) => {
        const project = await repos.projects.findByIdIncludingLifecycle(
          projectId,
          true,
        );
        if (!project) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const role = await resolveActorProjectRole(repos, actor.userId, project);
        if (project.deletedAt === null) {
          const restoreReadAuthz = await evaluateProjectAuthz(
            repos,
            actor,
            project,
            {
              resourceType: "project",
              resourceId: project.id,
              resourceVersion: project.version,
              action: "read",
              legacyAllowed: canReadProject(role) && role !== null,
            },
          );
          if (!restoreReadAuthz.allowed || role === null) {
            await appendOutbox(repos, {
              workspaceId: project.workspaceId,
              projectId: project.id,
              eventType: "project.restore.denied",
              action: "project.restore",
              outcome: "denied",
              actor,
              targetType: "project",
              targetId: project.id,
              reasonCode: restoreReadAuthz.deniedByDualEnforcement
                ? "ACCESSKIT_DUAL_DENY"
                : "FORBIDDEN",
              payload: {
                projectId: project.id,
                ...(restoreReadAuthz.deniedByDualEnforcement
                  ? {
                      accessKitReasonCode: restoreReadAuthz.reasonCode,
                      policyRevision: restoreReadAuthz.policyRevision,
                    }
                  : {}),
              },
            });
            return fail(404, "NOT_FOUND", "error.notFound");
          }
        } else if (
          !canReadProject(role) ||
          role === null ||
          !canManageProject(role)
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const adminTarget =
          project.deletedAt !== null ? { ...project, deletedAt: null } : project;
        const restoreAdminAuthz = await evaluateProjectAuthz(
          repos,
          actor,
          adminTarget,
          {
            resourceType: "project",
            resourceId: project.id,
            resourceVersion: project.version,
            action: "admin",
            legacyAllowed: canManageProject(role),
          },
        );
        if (!restoreAdminAuthz.allowed) {
          if (project.deletedAt !== null && !canManageProject(role)) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.restore.denied",
            action: "project.restore",
            outcome: "denied",
            actor,
            targetType: "project",
            targetId: project.id,
            reasonCode: restoreAdminAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: {
              projectId: project.id,
              ...(restoreAdminAuthz.deniedByDualEnforcement
                ? {
                    accessKitReasonCode: restoreAdminAuthz.reasonCode,
                    policyRevision: restoreAdminAuthz.policyRevision,
                  }
                : {}),
            },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (expectedVersionParsed.value === undefined) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (project.version !== expectedVersionParsed.value) {
          return fail(409, "VERSION_CONFLICT", "error.conflict", {
            currentVersion: project.version,
          });
        }

        let target = project;
        if (project.archivedAt !== null || project.deletedAt !== null) {
          const nowIso = deps.clock.now().toISOString();
          const updated = await repos.projects.update(project.id, {
            archivedAt: null,
            deletedAt: null,
            updatedAt: nowIso,
          });
          if (!updated) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          target = updated;
          // Resume any enabled scheduled jobs whose nextRunAt was cleared to null
          // by worker ticks while the project was archived or logically deleted.
          const projectJobs = await repos.schedules.listByProject(updated.id);
          const pausedEnabledJobs = projectJobs.filter(
            (job) => job.enabled && (job.nextRunAt === null || job.nextRunAt <= nowIso),
          );
          if (pausedEnabledJobs.length > 0) {
            const wsSettings = await repos.workspaceSettings.findByWorkspaceId(
              updated.workspaceId,
            );
            const timeZone = wsSettings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE;
            const nowDate = deps.clock.now();
            for (const job of pausedEnabledJobs) {
              const nextRunDate = computeNextCronFireAt(
                job.cronExpr,
                nowDate,
                timeZone,
              );
              if (nextRunDate) {
                await repos.schedules.updateWithVersion({
                  id: job.id,
                  expectedVersion: job.version,
                  nextRunAt: nextRunDate.toISOString(),
                  updatedAt: nowIso,
                });
              }
            }
          }
          await appendOutbox(repos, {
            workspaceId: updated.workspaceId,
            projectId: updated.id,
            eventType: "project.restored",
            action: "project.restore",
            outcome: "succeeded",
            actor,
            targetType: "project",
            targetId: updated.id,
            reasonCode: null,
            payload: {
              projectId: updated.id,
              version: updated.version,
            },
          });
        }

        const statuses = await repos.statuses.listByProject(target.id);
        const ns = await repos.issueKeys.findNamespaceByProjectId(target.id);
        const prefixes = ns
          ? await repos.issueKeys.listPrefixesByNamespace(ns.id)
          : [];
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            project: toProjectDto(
              target,
              statuses,
              ns ? toDevProjectSettingsDto(ns, prefixes) : null,
              role,
            ),
          },
        };
      });
    },

    async deleteProject(
      actor: AuditActorContext,
      projectId: ProjectId,
      input?: ProjectLifecycleRequest,
    ): Promise<WorkUseCaseResult<DeleteProjectResponse>> {
      if (!isValidEntityId("prj", projectId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        input !== undefined &&
        (!isPlainObject(input) || hasUnknownKeys(input, LIFECYCLE_PROJECT_KEYS))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const expectedVersionParsed = parseOptionalExpectedVersion(
        input?.expectedVersion,
      );
      if (!expectedVersionParsed.ok) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const blocked =
        await checkAuditBackpressure<DeleteProjectResponse>("project.delete");
      if (blocked) return blocked;

      return trackedUow.run(async (repos) => {
        const project = await repos.projects.findByIdIncludingLifecycle(
          projectId,
          true,
        );
        if (!project || project.deletedAt !== null) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const role = await resolveActorProjectRole(repos, actor.userId, project);
        const delReadAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "read",
          legacyAllowed: canReadProject(role) && role !== null,
        });
        if (!delReadAuthz.allowed || role === null) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.delete.denied",
            action: "project.delete",
            outcome: "denied",
            actor,
            targetType: "project",
            targetId: project.id,
            reasonCode: delReadAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: { projectId: project.id },
          });
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const delAdminAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "delete",
          legacyAllowed: canManageProject(role),
        });
        if (!delAdminAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.delete.denied",
            action: "project.delete",
            outcome: "denied",
            actor,
            targetType: "project",
            targetId: project.id,
            reasonCode: delAdminAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: {
              projectId: project.id,
              ...(delAdminAuthz.deniedByDualEnforcement
                ? {
                    accessKitReasonCode: delAdminAuthz.reasonCode,
                    policyRevision: delAdminAuthz.policyRevision,
                  }
                : {}),
            },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (expectedVersionParsed.value === undefined) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (project.version !== expectedVersionParsed.value) {
          return fail(409, "VERSION_CONFLICT", "error.conflict", {
            currentVersion: project.version,
          });
        }

        const flows = await repos.portfolios.investmentFlows(project.workspaceId,{ pending:true }) as InvestmentFlow[];
        for (const flow of flows) {
          if ((flow.stage === "review" || flow.stage === "decision" || flow.changes?.some(c=>!c.decision)) &&
              (await pendingSources(repos,flow)).has(project.id)) {
            return fail(409,"CONFLICT","wf.projectPending");
          }
        }
        const nowIso = deps.clock.now().toISOString();
        const updated = await repos.projects.update(project.id, {
          deletedAt: nowIso,
          updatedAt: nowIso,
        });
        if (!updated) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        await appendOutbox(repos, {
          workspaceId: updated.workspaceId,
          projectId: updated.id,
          eventType: "project.deleted",
          action: "project.delete",
          outcome: "succeeded",
          actor,
          targetType: "project",
          targetId: updated.id,
          reasonCode: null,
          payload: {
            projectId: updated.id,
            deletedAt: nowIso,
            version: updated.version,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            deletedProjectId: updated.id,
            deletedAt: nowIso,
          },
        };
      });
    },

    async previewCloneProject(
      actor: AuditActorContext,
      sourceProjectId: ProjectId,
    ): Promise<WorkUseCaseResult<ProjectReusePreviewResponse>> {
      if (!isValidEntityId("prj", sourceProjectId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const runRead = trackedUow.runReadOnly ?? trackedUow.run;
      return runRead(async (repos) => {
        const source = await repos.projects.findByIdIncludingLifecycle(
          sourceProjectId,
          false,
        );
        if (!source || source.deletedAt !== null) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const role = await resolveActorProjectRole(repos, actor.userId, source);
        const readAuthz = await evaluateProjectAuthz(repos, actor, source, {
          resourceType: "project",
          resourceId: source.id,
          resourceVersion: source.version,
          action: "read",
          legacyAllowed: canReadProject(role) && role !== null,
        });
        if (!readAuthz.allowed || role === null) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const wsMembership = actor.userId
          ? await repos.memberships.findByWorkspaceAndUser(
              source.workspaceId,
              actor.userId,
            )
          : null;
        if (!wsMembership || wsMembership.role === "viewer") {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const preview = await buildProjectReusePreviewInTx(
          repos,
          actor.userId,
          source.workspaceId,
          source.id,
          runtime.collectProjectTasksInTx,
        );
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            projectId: source.id,
            projectName: source.name,
            ...preview,
          },
        };
      });
    },

    async cloneProject(
      actor: AuditActorContext,
      sourceProjectId: ProjectId,
      input?: CloneProjectRequest,
    ): Promise<WorkUseCaseResult<ProjectResponse>> {
      if (!isValidEntityId("prj", sourceProjectId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        input !== undefined &&
        (!isPlainObject(input) || hasUnknownKeys(input, CLONE_PROJECT_KEYS))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      let customNameInput: string | undefined;
      if (input?.name !== undefined) {
        if (typeof input.name !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        customNameInput = input.name.trim();
        if (!customNameInput || customNameInput.length > MAX_PROJECT_NAME_LENGTH) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }
      let customDescriptionInput: string | undefined;
      if (input?.description !== undefined) {
        if (typeof input.description !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        customDescriptionInput = input.description.trim();
        if (customDescriptionInput.length > MAX_PROJECT_DESCRIPTION_LENGTH) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }
      let customVisibilityInput: ProjectRecord["visibility"] | undefined;
      if (input?.visibility !== undefined) {
        if (
          typeof input.visibility !== "string" ||
          !isValidProjectVisibility(input.visibility)
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        customVisibilityInput = input.visibility;
      }
      if (
        (input?.includeSections !== undefined &&
          typeof input.includeSections !== "boolean") ||
        (input?.includeTasks !== undefined &&
          typeof input.includeTasks !== "boolean") ||
        (input?.includeViewTabs !== undefined &&
          typeof input.includeViewTabs !== "boolean") ||
        (input?.includeCustomFields !== undefined &&
          typeof input.includeCustomFields !== "boolean") ||
        (input?.includeDependencies !== undefined &&
          typeof input.includeDependencies !== "boolean") ||
        (input?.includeAutomations !== undefined &&
          typeof input.includeAutomations !== "boolean")
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input?.baseDate !== undefined &&
        (typeof input.baseDate !== "string" || !isValidIsoDate(input.baseDate))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      const includeSections = input?.includeSections ?? true;
      const includeTasks = input?.includeTasks ?? false;
      const includeViewTabs = input?.includeViewTabs ?? true;
      const includeCustomFields = input?.includeCustomFields ?? true;
      const includeDependencies = (input?.includeDependencies ?? true) && includeTasks;
      const includeAutomations = input?.includeAutomations ?? false;
      const requestedBaseDate = input?.baseDate;
      const blocked =
        await checkAuditBackpressure<ProjectResponse>("project.clone");
      if (blocked) return blocked;

      try {
        return await trackedUow.run(async (repos) => {
        const source = await repos.projects.findByIdIncludingLifecycle(
          sourceProjectId,
          false,
        );
        if (!source || source.deletedAt !== null) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const role = await resolveActorProjectRole(repos, actor.userId, source);
        const cloneReadAuthz = await evaluateProjectAuthz(repos, actor, source, {
          resourceType: "project",
          resourceId: source.id,
          resourceVersion: source.version,
          action: "read",
          legacyAllowed: canReadProject(role) && role !== null,
        });
        if (!cloneReadAuthz.allowed || role === null) {
          await appendOutbox(repos, {
            workspaceId: source.workspaceId,
            projectId: source.id,
            eventType: "project.clone.denied",
            action: "project.clone",
            outcome: "denied",
            actor,
            targetType: "project",
            targetId: source.id,
            reasonCode: cloneReadAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: {
              projectId: source.id,
              ...(cloneReadAuthz.deniedByDualEnforcement
                ? {
                    accessKitReasonCode: cloneReadAuthz.reasonCode,
                    policyRevision: cloneReadAuthz.policyRevision,
                  }
                : {}),
            },
          });
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const wsMembership = actor.userId
          ? await repos.memberships.findByWorkspaceAndUser(
              source.workspaceId,
              actor.userId,
            )
          : null;
        if (!wsMembership || wsMembership.role === "viewer") {
          await appendOutbox(repos, {
            workspaceId: source.workspaceId,
            projectId: source.id,
            eventType: "project.clone.denied",
            action: "project.clone",
            outcome: "denied",
            actor,
            targetType: "project",
            targetId: source.id,
            reasonCode: "FORBIDDEN",
            payload: { projectId: source.id },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (source.archivedAt !== null) {
          return fail(409, "CONFLICT", "error.projectArchived");
        }
        const lockedSource = await repos.projects.lockForTaskWrite(source.id);
        if (!lockedSource) {
          const refreshed = await repos.projects.findByIdIncludingLifecycle(
            sourceProjectId,
            false,
          );
          if (!refreshed || refreshed.deletedAt !== null) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          if (refreshed.archivedAt !== null) {
            return fail(409, "CONFLICT", "error.projectArchived");
          }
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const clonedName =
          customNameInput ??
          `${source.name} (Copy)`.slice(0, MAX_PROJECT_NAME_LENGTH);
        if (clonedName.length > MAX_PROJECT_NAME_LENGTH) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const clonedDescription =
          customDescriptionInput !== undefined
            ? customDescriptionInput
            : source.description;
        if (clonedDescription.length > MAX_PROJECT_DESCRIPTION_LENGTH) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const clonedVisibility = customVisibilityInput ?? source.visibility;

        const sourceTasks = includeTasks
          ? await runtime.collectProjectTasksInTx(repos, source.id)
          : [];
        if (sourceTasks.length > MAX_CLONE_PROJECT_TASKS) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (includeTasks) {
          const cloneTaskScopeAuthz = await evaluateProjectAuthz(
            repos,
            actor,
            source,
            {
              resourceType: "task",
              resourceId: source.id,
              resourceVersion: source.version,
              action: "read",
              legacyAllowed: true,
            },
          );
          if (!cloneTaskScopeAuthz.allowed) {
            await appendOutbox(repos, {
              workspaceId: source.workspaceId,
              projectId: source.id,
              eventType: "project.clone.denied",
              action: "project.clone",
              outcome: "denied",
              actor,
              targetType: "project",
              targetId: source.id,
              reasonCode: cloneTaskScopeAuthz.deniedByDualEnforcement
                ? "ACCESSKIT_DUAL_DENY"
                : "FORBIDDEN",
              payload: {
                projectId: source.id,
                includeTasks: true,
                ...(cloneTaskScopeAuthz.deniedByDualEnforcement
                  ? {
                      accessKitReasonCode: cloneTaskScopeAuthz.reasonCode,
                      policyRevision: cloneTaskScopeAuthz.policyRevision,
                    }
                  : {}),
              },
            });
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          for (const srcTask of sourceTasks) {
            const taskReadAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              source,
              {
                resourceType: "task",
                resourceId: srcTask.id,
                resourceVersion: srcTask.version,
                action: "read",
                legacyAllowed: true,
              },
            );
            if (!taskReadAuthz.allowed) {
              await appendOutbox(repos, {
                workspaceId: source.workspaceId,
                projectId: source.id,
                eventType: "project.clone.denied",
                action: "project.clone",
                outcome: "denied",
                actor,
                targetType: "task",
                targetId: srcTask.id,
                reasonCode: taskReadAuthz.deniedByDualEnforcement
                  ? "ACCESSKIT_DUAL_DENY"
                  : "FORBIDDEN",
                payload: {
                  projectId: source.id,
                  taskId: srcTask.id,
                  includeTasks: true,
                  ...(taskReadAuthz.deniedByDualEnforcement
                    ? {
                        accessKitReasonCode: taskReadAuthz.reasonCode,
                        policyRevision: taskReadAuthz.policyRevision,
                      }
                    : {}),
                },
              });
              return fail(404, "NOT_FOUND", "error.notFound");
            }
          }
        }

        const nowIso = deps.clock.now().toISOString();
        const cloned = await repos.projects.create({
          id: deps.idGenerator.next("prj"),
          workspaceId: source.workspaceId,
          kind: "general",
          visibility: clonedVisibility,
          name: clonedName,
          description: clonedDescription,
          color: source.color,
          icon: source.icon,
          projectStatus: null,
          createdAt: nowIso,
        });

        await repos.projects.upsertMembership({
          id: deps.idGenerator.next("mbr"),
          projectId: cloned.id,
          userId: actor.userId!,
          role: "admin",
          createdAt: nowIso,
        });

        const sourceStatuses = await repos.statuses.listByProject(source.id);
        const clonedStatuses: ProjectStatusRecord[] = [];
        const statusMap = new Map<StatusId, StatusId>();
        for (const st of sourceStatuses) {
          const createdStatus = await repos.statuses.create({
            id: deps.idGenerator.next("sts"),
            workspaceId: source.workspaceId,
            projectId: cloned.id,
            name: st.name,
            category: st.category,
            color: st.color,
            position: st.position,
            createdAt: nowIso,
          });
          clonedStatuses.push(createdStatus);
          statusMap.set(st.id, createdStatus.id);
        }

        const sourceSectionsList = includeSections
          ? await repos.sections.listByProject(source.id)
          : [];
        const sectionMap = new Map<SectionId, SectionId>();
        if (includeSections) {
          for (const sec of sourceSectionsList) {
            const createdSection = await repos.sections.create({
              id: deps.idGenerator.next("sec"),
              workspaceId: source.workspaceId,
              projectId: cloned.id,
              name: sec.name,
              sortOrder: sec.sortOrder,
              createdBy: actor.userId,
              createdAt: nowIso,
            });
            sectionMap.set(sec.id, createdSection.id);
          }
        }

        const taskKeyBySourceId = new Map<string, string>();
        const activeSourceTasks = sourceTasks.filter((t) => t.deletedAt === null);
        for (let i = 0; i < activeSourceTasks.length; i += 1) {
          taskKeyBySourceId.set(activeSourceTasks[i]!.id, `t_${i + 1}`);
        }
        const reuseExtras = await captureProjectReuseExtrasInTx(
          repos,
          actor.userId,
          source.workspaceId,
          source.id,
          sourceStatuses,
          sourceSectionsList,
          activeSourceTasks,
          taskKeyBySourceId,
          requestedBaseDate ?? japanDate(new Date(nowIso)),
          {
            includeCustomFields,
            includeViewTabs,
            includeDependencies,
            includeAutomations,
            useUniqueSectionKeys: true,
            useUniqueStatusKeys: true,
          },
        );
        const warnings: ProjectReuseWarning[] = [...reuseExtras.warnings];

        const cfInst = includeCustomFields
          ? await instantiateCustomFieldsInTx(
              repos,
              deps.idGenerator,
              source.workspaceId,
              cloned.id,
              reuseExtras.customFields,
              nowIso,
            )
          : {
              fieldIdByKey: new Map(),
              optionIdByKey: new Map(),
              fieldTypeByKey: new Map(),
              createdCount: 0,
              linkedLibraryCount: 0,
              warnings: [],
            };
        warnings.push(...cfInst.warnings);

        const statusIdByKey = new Map<string, StatusId>();
        for (const [oldId, key] of reuseExtras.statusKeyById) {
          const nextId = statusMap.get(oldId as StatusId);
          if (nextId) statusIdByKey.set(key, nextId);
        }
        const sectionIdByKey = new Map<string, SectionId>();
        for (const [oldId, key] of reuseExtras.sectionKeyById) {
          const nextId = sectionMap.get(oldId as SectionId);
          if (nextId) sectionIdByKey.set(key, nextId);
        }

        let clonedTasksCount = 0;
        const clonedTaskIdByKey = new Map<string, TaskPublicId>();
        if (includeTasks && sourceTasks.length > 0) {
          const destTaskWriteAuthz = await evaluateProjectAuthz(
            repos,
            actor,
            cloned,
            {
              resourceType: "task",
              resourceId: cloned.id,
              resourceVersion: cloned.version,
              action: "write",
              legacyAllowed: true,
            },
          );
          if (!destTaskWriteAuthz.allowed) {
            throw new CloneDestTaskWriteDeniedError({
              workspaceId: source.workspaceId,
              sourceProjectId: source.id,
              deniedByDualEnforcement: destTaskWriteAuthz.deniedByDualEnforcement,
              reasonCode: destTaskWriteAuthz.reasonCode,
              policyRevision: destTaskWriteAuthz.policyRevision,
            });
          }
          const orderedTasks = topologicallyOrderCloneTasks(sourceTasks);
          const sourceIdSet = new Set<TaskPublicId>(orderedTasks.map((t) => t.id));
          const doneSourceStatusIds = new Set<StatusId>(
            sourceStatuses
              .filter((st) => st.category === "done")
              .map((st) => st.id),
          );
          const defaultOpenStatusId =
            clonedStatuses.find((st) => st.category === "todo")?.id ??
            clonedStatuses.find((st) => st.category !== "done")?.id ??
            null;

          const tasksBySourceParent = new Map<string, TaskRecord[]>();
          for (const task of orderedTasks) {
            const groupKey =
              task.parentTaskId && sourceIdSet.has(task.parentTaskId)
                ? task.parentTaskId
                : "__root__";
            const group = tasksBySourceParent.get(groupKey);
            if (group) {
              group.push(task);
            } else {
              tasksBySourceParent.set(groupKey, [task]);
            }
          }
          const freshSortOrderBySourceId = new Map<TaskPublicId, string>();
          for (const group of tasksBySourceParent.values()) {
            const sortedGroup = [...group].sort(
              (a, b) =>
                compareSortOrder(a.sortOrder, b.sortOrder) ||
                (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
            );
            const orders = generateInitialSortOrders(sortedGroup.length);
            for (let i = 0; i < sortedGroup.length; i += 1) {
              freshSortOrderBySourceId.set(sortedGroup[i]!.id, orders[i]!);
            }
          }

          const taskMap = new Map<TaskPublicId, TaskPublicId>();
          for (const task of orderedTasks) {
            const mappedParentId = task.parentTaskId
              ? (taskMap.get(task.parentTaskId) ?? null)
              : null;
            const mappedStatusId =
              task.statusId === null
                ? null
                : doneSourceStatusIds.has(task.statusId)
                  ? defaultOpenStatusId
                  : (statusMap.get(task.statusId) ?? null);
            const mappedSectionId = task.sectionId
              ? (sectionMap.get(task.sectionId) ?? null)
              : null;
            const shiftedStart = requestedBaseDate
              ? applyRelativeOffsetDays(
                  requestedBaseDate,
                  computeRelativeOffsetDays(task.startOn, reuseExtras.anchorDate),
                )
              : task.startOn;
            const shiftedDue = requestedBaseDate
              ? applyRelativeOffsetDays(
                  requestedBaseDate,
                  computeRelativeOffsetDays(task.dueOn, reuseExtras.anchorDate),
                )
              : task.dueOn;
            const createdTask = await repos.tasks.create({
              id: deps.idGenerator.next("tsk"),
              workspaceId: source.workspaceId,
              projectId:
                task.projectId !== null || mappedParentId === null
                  ? cloned.id
                  : null,
              parentTaskId: mappedParentId,
              statusId: mappedStatusId,
              sectionId: mappedSectionId,
              title: task.title,
              description: task.description,
              assigneeId: null,
              createdBy: actor.userId,
              estimateHours: task.estimateHours,
              startOn: shiftedStart,
              dueOn: shiftedDue,
              position: 0,
              sortOrder: freshSortOrderBySourceId.get(task.id) ?? task.sortOrder,
              taskKind: task.taskKind,
              progress: 0,
              createdAt: nowIso,
            });
            taskMap.set(task.id, createdTask.id);
            const tKey = taskKeyBySourceId.get(task.id);
            if (tKey) clonedTaskIdByKey.set(tKey, createdTask.id);
            if (includeCustomFields) {
              await writeTaskCustomFieldValuesInTx(
                repos,
                actor.userId,
                source.workspaceId,
                cloned.id,
                createdTask.id,
                reuseExtras.taskValuesByTaskId.get(task.id),
                cfInst.fieldIdByKey,
                cfInst.optionIdByKey,
                cfInst.fieldTypeByKey,
                nowIso,
              );
            }
            clonedTasksCount += 1;
          }
        }

        const depInst = includeDependencies
          ? await instantiateDependenciesInTx(
              repos,
              deps.idGenerator,
              actor.userId,
              source.workspaceId,
              clonedTaskIdByKey,
              reuseExtras.dependencies,
              nowIso,
            )
          : { createdCount: 0, skippedCount: 0, warnings: [] };
        warnings.push(...depInst.warnings);

        const viewInst = includeViewTabs
          ? await instantiateViewTabsAndSharedLayoutInTx(
              repos,
              deps.idGenerator,
              actor.userId,
              source.workspaceId,
              cloned.id,
              reuseExtras.viewTabs,
              reuseExtras.sharedTabLayout,
              {
                statusIdByKey,
                sectionIdByKey,
                fieldIdByKey: cfInst.fieldIdByKey,
                optionIdByKey: cfInst.optionIdByKey,
              },
              nowIso,
            )
          : { createdCount: 0, copiedSharedTabLayout: false };
        const clonedViewTabsCount = viewInst.createdCount;

        const autoInst = includeAutomations
          ? await instantiatePausedAutomationsInTx(
              repos,
              appendOutbox,
              actor,
              source.workspaceId,
              cloned.id,
              reuseExtras.automations,
              {
                statusIdByKey,
                sectionIdByKey,
                fieldIdByKey: cfInst.fieldIdByKey,
                optionIdByKey: cfInst.optionIdByKey,
              },
              nowIso,
            )
          : { createdCount: 0, pausedRuleIds: [], warnings: [] };
        warnings.push(...autoInst.warnings);

        await appendOutbox(repos, {
          workspaceId: source.workspaceId,
          projectId: cloned.id,
          eventType: "project.created",
          action: "project.clone",
          outcome: "succeeded",
          actor,
          targetType: "project",
          targetId: cloned.id,
          reasonCode: null,
          payload: {
            projectId: cloned.id,
            clonedFromProjectId: source.id,
            kind: cloned.kind,
            visibility: cloned.visibility,
            name: cloned.name,
            includedSectionsCount: sectionMap.size,
            includedTasksCount: clonedTasksCount,
            includedViewTabsCount: clonedViewTabsCount,
            includedCustomFieldsCount: cfInst.createdCount,
            includedDependenciesCount: depInst.createdCount,
            includedAutomationsCount: autoInst.createdCount,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            project: toProjectDto(cloned, clonedStatuses, null, "admin"),
            summary: {
              createdSectionCount: sectionMap.size,
              createdTaskCount: clonedTasksCount,
              createdDependencyCount: depInst.createdCount,
              skippedDependencyCount: depInst.skippedCount,
              createdViewTabCount: clonedViewTabsCount,
              copiedSharedTabLayout: viewInst.copiedSharedTabLayout,
              createdCustomFieldCount: cfInst.createdCount,
              linkedLibraryFieldCount: cfInst.linkedLibraryCount,
              createdAutomationRuleCount: autoInst.createdCount,
              pausedAutomationRuleIds: autoInst.pausedRuleIds,
              warnings,
            },
          },
        };
      });
      } catch (err) {
        if (err instanceof CloneDestTaskWriteDeniedError) {
          await deps.uow.run(async (repos) => {
            await appendOutbox(repos, {
              workspaceId: err.info.workspaceId,
              projectId: err.info.sourceProjectId,
              eventType: "project.clone.denied",
              action: "project.clone",
              outcome: "denied",
              actor,
              targetType: "project",
              targetId: err.info.sourceProjectId,
              reasonCode: err.info.deniedByDualEnforcement
                ? "ACCESSKIT_DUAL_DENY"
                : "FORBIDDEN",
              payload: {
                projectId: err.info.sourceProjectId,
                includeTasks: true,
                ...(err.info.deniedByDualEnforcement
                  ? {
                      accessKitReasonCode: err.info.reasonCode ?? undefined,
                      policyRevision: err.info.policyRevision ?? undefined,
                    }
                  : {}),
              },
            });
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        throw err;
      }
    },
  };
}
