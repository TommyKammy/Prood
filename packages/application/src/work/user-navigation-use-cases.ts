import {
  CONTRACT_VERSION,
  type DeleteUserFavoriteResponse,
  type RecordUserRecentRequest,
  type UpsertUserFavoriteRequest,
  type UserFavoriteItemDto,
  type UserFavoriteListResponse,
  type UserFavoriteResponse,
  type UserRecentItemDto,
  type UserRecentListResponse,
  type UserRecentResponse,
} from "@prood/contracts";
import {
  canReadProject,
  formatIssueKey,
  isUserFavoriteTargetType,
  isValidEntityId,
  MAX_USER_FAVORITES_PER_WORKSPACE,
  MAX_USER_RECENT_ITEMS_PER_WORKSPACE,
  type AuditActorContext,
  type ProjectId,
  type TaskPublicId,
  type UserFavoriteTargetType,
  type WorkspaceId,
} from "@prood/domain";
import type {
  TaskIssueKeyView,
  TransactionRepositories,
} from "../persistence.js";
import {
  resolveActorProjectRole,
  resolveTaskEffectiveProject,
} from "../work-helpers.js";
import {
  fail,
  isPlainObject,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";

const FAVORITE_KEYS = new Set(["targetType", "targetId"]);

interface ResolvedNavigationTarget {
  targetType: UserFavoriteTargetType;
  targetId: ProjectId | TaskPublicId;
  projectId: ProjectId;
  title: string;
  color: import("@prood/domain").ProjectColor | null;
  icon: string | null;
  projectStatus: import("@prood/domain").ProjectHealthStatus | null;
  issueKey: string | null;
}

function isValidTargetIdForType(
  targetType: UserFavoriteTargetType,
  targetId: unknown,
): targetId is ProjectId | TaskPublicId {
  if (typeof targetId !== "string") return false;
  return targetType === "project"
    ? isValidEntityId("prj", targetId)
    : isValidEntityId("tsk", targetId);
}

async function resolveReadableTargetInWorkspace(
  evaluateProjectAuthz: WorkRuntime["evaluateProjectAuthz"],
  repos: TransactionRepositories,
  actor: AuditActorContext,
  workspaceId: WorkspaceId,
  targetType: UserFavoriteTargetType,
  targetId: ProjectId | TaskPublicId,
  preloadedIssueKeys?: ReadonlyMap<TaskPublicId, TaskIssueKeyView>,
): Promise<ResolvedNavigationTarget | null> {
  if (targetType === "project") {
    const project = await repos.projects.findById(targetId as ProjectId);
    if (!project || project.workspaceId !== workspaceId) {
      return null;
    }
    const role = await resolveActorProjectRole(repos, actor.userId, project);
    const prjReadAuthz = await evaluateProjectAuthz(repos, actor, project, {
      resourceType: "project",
      resourceId: project.id,
      resourceVersion: project.version,
      action: "read",
      legacyAllowed: canReadProject(role),
      entryPoint: "list",
    });
    if (!prjReadAuthz.allowed) {
      return null;
    }
    return {
      targetType: "project",
      targetId: project.id,
      projectId: project.id,
      title: project.name,
      color: project.color,
      icon: project.icon,
      projectStatus: project.projectStatus,
      issueKey: null,
    };
  }

  const task = await repos.tasks.findById(targetId as TaskPublicId);
  if (!task || task.workspaceId !== workspaceId) {
    return null;
  }
  const effective = await resolveTaskEffectiveProject(repos, task);
  if (!effective || effective.project.workspaceId !== workspaceId) {
    return null;
  }
  const role = await resolveActorProjectRole(
    repos,
    actor.userId,
    effective.project,
  );
  const taskReadAuthz = await evaluateProjectAuthz(
    repos,
    actor,
    effective.project,
    {
      resourceType: "task",
      resourceId: task.id,
      resourceVersion: task.version,
      action: "read",
      legacyAllowed: canReadProject(role),
      entryPoint: "list",
    },
  );
  if (!taskReadAuthz.allowed) {
    return null;
  }
  const issueKeyView = preloadedIssueKeys
    ? preloadedIssueKeys.get(task.id)
    : await repos.issueKeys.findByTaskId(task.id);
  const issueKey = issueKeyView
    ? formatIssueKey(issueKeyView.currentPrefix, issueKeyView.issueNumber)
    : null;
  return {
    targetType: "task",
    targetId: task.id,
    projectId: effective.project.id,
    title: task.title,
    color: effective.project.color,
    icon: effective.project.icon,
    projectStatus: effective.project.projectStatus,
    issueKey,
  };
}

export function createUserNavigationUseCases(runtime: WorkRuntime) {
  const { deps, trackedUow, evaluateProjectAuthz } = runtime;

  return {
    async listUserFavorites(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
    ): Promise<WorkUseCaseResult<UserFavoriteListResponse>> {
      if (!isValidEntityId("wks", workspaceId)) {
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      return trackedUow.runReadOnly(async (repos) => {
        const wsMembership = actor.userId
          ? await repos.memberships.findByWorkspaceAndUser(
              workspaceId,
              actor.userId,
            )
          : null;
        if (!wsMembership || !actor.userId) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const rows = await repos.userFavorites.listByUserAndWorkspace(
          actor.userId,
          workspaceId,
        );
        const taskIds = rows
          .filter((r) => r.targetType === "task")
          .map((r) => r.targetId as TaskPublicId);
        const issueKeysByTaskId =
          taskIds.length > 0
            ? await repos.issueKeys.findByTaskIds(taskIds)
            : new Map<TaskPublicId, TaskIssueKeyView>();

        const favorites: UserFavoriteItemDto[] = [];
        for (const row of rows) {
          const resolved = await resolveReadableTargetInWorkspace(
            evaluateProjectAuthz,
            repos,
            actor,
            workspaceId,
            row.targetType,
            row.targetId,
            issueKeysByTaskId,
          );
          if (!resolved) {
            continue;
          }
          favorites.push({
            ...resolved,
            position: row.position,
            createdAt: row.createdAt,
          });
        }
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            workspaceId,
            favorites,
          },
        };
      });
    },

    async addUserFavorite(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      input: UpsertUserFavoriteRequest,
    ): Promise<WorkUseCaseResult<UserFavoriteResponse>> {
      if (!isValidEntityId("wks", workspaceId)) {
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      if (
        !isPlainObject(input) ||
        Object.keys(input).some((key) => !FAVORITE_KEYS.has(key)) ||
        !isUserFavoriteTargetType(input.targetType) ||
        !isValidTargetIdForType(input.targetType, input.targetId)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      return trackedUow.run(async (repos) => {
        const wsMembership = actor.userId
          ? await repos.memberships.findByWorkspaceAndUser(
              workspaceId,
              actor.userId,
              true,
            )
          : null;
        if (!wsMembership || !actor.userId) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const target = await resolveReadableTargetInWorkspace(
          evaluateProjectAuthz,
          repos,
          actor,
          workspaceId,
          input.targetType,
          input.targetId,
        );
        if (!target) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const existing = await repos.userFavorites.find(
          actor.userId,
          workspaceId,
          input.targetType,
          input.targetId,
        );
        let nextPosition = 0;
        if (!existing) {
          let currentCount = await repos.userFavorites.countByUserAndWorkspace(
            actor.userId,
            workspaceId,
          );
          if (currentCount >= MAX_USER_FAVORITES_PER_WORKSPACE) {
            const allFavorites = await repos.userFavorites.listByUserAndWorkspace(
              actor.userId,
              workspaceId,
            );
            for (const fav of allFavorites) {
              const readable = await resolveReadableTargetInWorkspace(
                evaluateProjectAuthz,
                repos,
                actor,
                workspaceId,
                fav.targetType,
                fav.targetId,
              );
              if (!readable) {
                const deleted = await repos.userFavorites.delete(
                  actor.userId,
                  workspaceId,
                  fav.targetType,
                  fav.targetId,
                );
                if (deleted) {
                  currentCount -= 1;
                }
              }
            }
            if (currentCount >= MAX_USER_FAVORITES_PER_WORKSPACE) {
              return fail(400, "VALIDATION_ERROR", "error.validation");
            }
          }
          nextPosition = repos.userFavorites.getMaxPosition
            ? (await repos.userFavorites.getMaxPosition(actor.userId, workspaceId)) +
              1
            : currentCount;
        }

        const nowIso = deps.clock.now().toISOString();
        const saved =
          existing ??
          (await repos.userFavorites.upsert({
            userId: actor.userId,
            workspaceId,
            targetType: input.targetType,
            targetId: input.targetId,
            position: nextPosition,
            createdAt: nowIso,
          }));

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            favorite: {
              ...target,
              position: saved.position,
              createdAt: saved.createdAt,
            },
          },
        };
      });
    },

    async removeUserFavorite(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      targetTypeRaw: string,
      targetIdRaw: string,
    ): Promise<WorkUseCaseResult<DeleteUserFavoriteResponse>> {
      if (!isValidEntityId("wks", workspaceId)) {
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      if (
        !isUserFavoriteTargetType(targetTypeRaw) ||
        !isValidTargetIdForType(targetTypeRaw, targetIdRaw)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      return trackedUow.run(async (repos) => {
        const wsMembership = actor.userId
          ? await repos.memberships.findByWorkspaceAndUser(
              workspaceId,
              actor.userId,
              true,
            )
          : null;
        if (!wsMembership || !actor.userId) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const removed = await repos.userFavorites.delete(
          actor.userId,
          workspaceId,
          targetTypeRaw,
          targetIdRaw,
        );
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            removed,
          },
        };
      });
    },

    async listUserRecents(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      options?: { limit?: number },
    ): Promise<WorkUseCaseResult<UserRecentListResponse>> {
      if (!isValidEntityId("wks", workspaceId)) {
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      const rawLimit = options?.limit;
      const requestedLimit =
        typeof rawLimit === "number" && Number.isFinite(rawLimit)
          ? rawLimit
          : 20;
      const limit = Math.max(
        1,
        Math.min(MAX_USER_RECENT_ITEMS_PER_WORKSPACE, Math.trunc(requestedLimit)),
      );

      return trackedUow.runReadOnly(async (repos) => {
        const wsMembership = actor.userId
          ? await repos.memberships.findByWorkspaceAndUser(
              workspaceId,
              actor.userId,
            )
          : null;
        if (!wsMembership || !actor.userId) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const rows = await repos.userRecentItems.listByUserAndWorkspace(
          actor.userId,
          workspaceId,
          MAX_USER_RECENT_ITEMS_PER_WORKSPACE,
        );
        const taskIds = rows
          .filter((r) => r.targetType === "task")
          .map((r) => r.targetId as TaskPublicId);
        const issueKeysByTaskId =
          taskIds.length > 0
            ? await repos.issueKeys.findByTaskIds(taskIds)
            : new Map<TaskPublicId, TaskIssueKeyView>();

        const recents: UserRecentItemDto[] = [];
        for (const row of rows) {
          const resolved = await resolveReadableTargetInWorkspace(
            evaluateProjectAuthz,
            repos,
            actor,
            workspaceId,
            row.targetType,
            row.targetId,
            issueKeysByTaskId,
          );
          if (!resolved) {
            continue;
          }
          recents.push({
            ...resolved,
            lastOpenedAt: row.lastOpenedAt,
          });
          if (recents.length >= limit) {
            break;
          }
        }
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            workspaceId,
            recents,
          },
        };
      });
    },

    async recordUserRecent(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      input: RecordUserRecentRequest,
    ): Promise<WorkUseCaseResult<UserRecentResponse>> {
      if (!isValidEntityId("wks", workspaceId)) {
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      if (
        !isPlainObject(input) ||
        Object.keys(input).some((key) => !FAVORITE_KEYS.has(key)) ||
        !isUserFavoriteTargetType(input.targetType) ||
        !isValidTargetIdForType(input.targetType, input.targetId)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      return trackedUow.run(async (repos) => {
        const wsMembership = actor.userId
          ? await repos.memberships.findByWorkspaceAndUser(
              workspaceId,
              actor.userId,
            )
          : null;
        if (!wsMembership || !actor.userId) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const target = await resolveReadableTargetInWorkspace(
          evaluateProjectAuthz,
          repos,
          actor,
          workspaceId,
          input.targetType,
          input.targetId,
        );
        if (!target) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const nowIso = deps.clock.now().toISOString();
        const saved = await repos.userRecentItems.upsert({
          userId: actor.userId,
          workspaceId,
          targetType: input.targetType,
          targetId: input.targetId,
          lastOpenedAt: nowIso,
        });
        await repos.userRecentItems.pruneOldest(
          actor.userId,
          workspaceId,
          MAX_USER_RECENT_ITEMS_PER_WORKSPACE,
        );

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            recent: {
              ...target,
              lastOpenedAt: saved.lastOpenedAt,
            },
          },
        };
      });
    },
  };
}
