import {
  CONTRACT_VERSION,
  type CreateProjectRequest,
  type ProjectListResponse,
  type ProjectResponse,
} from "@prood/contracts";
import {
  canReadProject,
  isValidEntityId,
  isValidProjectKind,
  isValidProjectVisibility,
  type AuditActorContext,
  type EventChannel,
  type ProjectId,
  type ProjectRole,
  type StatusCategory,
  type WorkspaceId,
} from "@prood/domain";
import type { ProjectRecord, ProjectStatusRecord } from "../persistence.js";
import { resolveActorProjectRole } from "../work-helpers.js";
import {
  fail,
  isPlainObject,
  toDevProjectSettingsDto,
  toProjectDto,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";

export function createProjectUseCases(runtime: WorkRuntime) {
  const {
    deps,
    trackedUow,
    appendOutbox,
    resolveReadableProjectRefInTx,
    buildVisibleProjectDtosInTx,
  } = runtime;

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

    async createProject(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      input: CreateProjectRequest,
    ): Promise<WorkUseCaseResult<ProjectResponse>> {
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (!name) {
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

        const nowIso = deps.clock.now().toISOString();
        const project = await repos.projects.create({
          id: deps.idGenerator.next("prj"),
          workspaceId,
          kind,
          visibility,
          name,
          description,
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
        const seeds = [
          { name: "To Do", category: "todo" as const, position: 0 },
          { name: "In Progress", category: "in_progress" as const, position: 1 },
          { name: "Done", category: "done" as const, position: 2 },
        ];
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

        const allProjects = await repos.projects.listByWorkspace(workspaceId);
        const visibleProjects: Array<{ project: ProjectRecord; role: ProjectRole }> = [];
        for (const project of allProjects) {
          const role = await resolveActorProjectRole(repos, actor.userId, project);
          if (canReadProject(role) && role !== null) {
            visibleProjects.push({ project, role });
          }
        }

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

    async listAccessibleProjects(
      actor: AuditActorContext,
      options?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<ProjectListResponse>> {
      if (options?.workspaceId !== undefined) {
        if (!isValidEntityId("wks", options.workspaceId)) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        return this.listProjects(actor, options.workspaceId);
      }

      return trackedUow.run(async (repos) => {
        const summaries = actor.userId
          ? await repos.memberships.listSummariesForUser(actor.userId)
          : [];
        const visibleProjects: Array<{ project: ProjectRecord; role: ProjectRole }> = [];
        for (const summary of summaries) {
          const projectsInWs = await repos.projects.listByWorkspace(
            summary.workspaceId,
          );
          for (const project of projectsInWs) {
            const role = await resolveActorProjectRole(repos, actor.userId, project);
            if (canReadProject(role) && role !== null) {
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
  };
}
