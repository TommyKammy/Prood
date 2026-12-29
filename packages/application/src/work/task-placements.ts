import { CONTRACT_VERSION, type TaskMembershipDto, type TaskPlacementDto } from "@prood/contracts";
import {
  canReadProject,
  canWriteProjectTasks,
  isValidEntityId,
  type AuditActorContext,
  type ProjectId,
  type ResolvedTaskFilter,
  type TaskPublicId,
} from "@prood/domain";
import type { ProjectRecord, TransactionRepositories } from "../persistence.js";
import { resolveActorProjectContext, resolveAssigneeDisplayNames } from "../work-helpers.js";
import { fail, isPlainObject, runWorkTx, type WorkRuntime } from "./shared.js";

type Subject = { taskId: TaskPublicId; version: number };

export function taskPlacementOperations(runtime: WorkRuntime) {
  const { evaluateProjectAuthz, trackedUow, appendOutbox, deps } = runtime;

  // A placement is never a grant. Check both the collection and the concrete
  // source task. Do not disclose the existence of inaccessible placements.
  async function access(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    project: ProjectRecord,
  ) {
    if (project.archivedAt || project.deletedAt) return null;
    const context = await resolveActorProjectContext(repos, actor.userId, project);
    if (!context || !canReadProject(context.role)) return null;
    const { role, preloadedContext } = context;
    const check = async (action: "read" | "list" | "write", subject?: Subject) =>
      (await evaluateProjectAuthz(repos, actor, project, {
        preloadedContext,
        resourceType: "task",
        resourceId: subject?.taskId ?? project.id,
        resourceVersion: subject?.version ?? project.version,
        action,
        ...(action === "list" ? { entryPoint: "list" } : {}),
        legacyAllowed: action === "write" ? canWriteProjectTasks(role) : canReadProject(role),
      })).allowed;
    if (!(await check("list"))) return null;
    return {
      canRead: (subject: Subject) => check("read", subject),
      canWrite: async (subject?: Subject) => canWriteProjectTasks(role) && check("write", subject),
    };
  }

  async function listPlacements(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    target: ProjectRecord,
    filter?: ResolvedTaskFilter,
    search = false,
  ): Promise<TaskPlacementDto[]> {
    // Status, cycle and custom field definitions belong to the destination.
    if (filter?.status || filter?.cycle || filter?.customFields?.length) return [];
    const rows = await repos.tasks.listPlacements(target.id, filter);
    if (!rows.length) return [];
    const destination = await access(repos, actor, target);
    if (!destination) return [];
    const canRemove = !search && await destination.canWrite();
    const result: TaskPlacementDto[] = [];
    const sources = new Map<ProjectId, {
      project: ProjectRecord;
      permissions: NonNullable<Awaited<ReturnType<typeof access>>>;
    } | null>();
    for (const row of rows) {
      if (!sources.has(row.sourceProjectId)) {
        const project = await repos.projects.findById(row.sourceProjectId);
        const permissions = project && project.workspaceId === target.workspaceId
          ? await access(repos, actor, project) : null;
        sources.set(row.sourceProjectId, project && permissions ? { project, permissions } : null);
      }
      const source = sources.get(row.sourceProjectId);
      if (!source || !(await source.permissions.canRead(row))) continue;
      result.push({
        ...row,
        assigneeDisplayName: null,
        sourceProjectName: source.project.name,
        canRemove: canRemove && await source.permissions.canWrite(row),
      });
    }
    if (search) return result;
    if (result.length) {
      const tags = await repos.businessApps.sourceTags(target.workspaceId, result.map(item => item.taskId));
      for (const item of result) {
        if (tags.has(item.taskId)) Object.assign(item, {sourceTags: tags.get(item.taskId)});
      }
    }
    const names = await resolveAssigneeDisplayNames(repos, result);
    for (const item of result) {
      if (item.assigneeId) item.assigneeDisplayName = names.get(item.assigneeId) ?? null;
    }
    return result;
  }

  async function searchScope(repos: TransactionRepositories, actor: AuditActorContext, target: ProjectRecord) {
    const links = await listPlacements(repos, actor, target, undefined, true);
    const linked = new Map(links.map(link => [link.taskId, link.sourceProjectId]));
    const projects = new Set([target.id, ...linked.values()]);
    return {
      projects,
      placementScope: linked.size ? target.id : undefined,
      includes: (id: TaskPublicId, source: ProjectId) => source === target.id || linked.get(id) === source,
    };
  }

  async function listMemberships(repos: TransactionRepositories, actor: AuditActorContext,
    source: ProjectRecord, subject: Subject): Promise<TaskMembershipDto[]> {
    const rows = await repos.tasks.listTaskMemberships(subject.taskId);
    if (!rows.length) return [];
    const permissions = await access(repos, actor, source);
    if (!permissions || !(await permissions.canRead(subject))) return [];
    const writable = await permissions.canWrite(subject);
    const result: TaskMembershipDto[] = [];
    for (const row of rows) {
      if (row.sourceProjectId !== source.id) continue;
      const project = await repos.projects.findById(row.projectId);
      if (!project || project.workspaceId !== source.workspaceId) continue;
      const target = await access(repos, actor, project);
      if (target) result.push({
        projectId: project.id, projectName: project.name, sectionId: row.sectionId,
        sectionName: row.sectionName, createdAt: row.createdAt, canEdit: writable && await target.canWrite(),
      });
    }
    return result;
  }

  async function changeTaskPlacement(actor: AuditActorContext, taskId: string, input: unknown) {
    if (!actor.userId || actor.channel === "automation") return fail(403, "FORBIDDEN", "error.forbidden");
    if (!isValidEntityId("tsk", taskId)) return fail(404, "NOT_FOUND", "error.notFound");
    if (!isPlainObject(input)) return fail(400, "VALIDATION_ERROR", "error.validation");
    const { projectId, action, expectedVersion, sectionId, createdAt, previousSectionId } = input;
    if (
      typeof projectId !== "string" || !isValidEntityId("prj", projectId) ||
      !Number.isSafeInteger(expectedVersion) ||
      (action !== "add" && action !== "remove" && action !== "section") ||
      (action === "section" && sectionId === undefined) ||
      (action === "section" && previousSectionId !== null &&
        (typeof previousSectionId !== "string" || !isValidEntityId("sec", previousSectionId))) ||
      (action !== "add" && (typeof createdAt !== "string" || !createdAt)) ||
      (action !== "remove" && sectionId != null &&
        (typeof sectionId !== "string" || !isValidEntityId("sec", sectionId)))
    ) return fail(400, "VALIDATION_ERROR", "error.validation");

    return runWorkTx<{ contractVersion: typeof CONTRACT_VERSION; changed: boolean }>(
      trackedUow, async (repos) => {
        const initial = await repos.tasks.findById(taskId);
        if (!initial?.projectId || initial.parentTaskId || initial.projectId === projectId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        // Use the same project-before-task order as a primary project move.
        const projects = new Map<ProjectId, ProjectRecord>();
        for (const id of [initial.projectId, projectId].sort()) {
          const project = await repos.projects.findByIdForUpdate(id);
          if (!project || project.workspaceId !== initial.workspaceId) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          projects.set(id, project);
        }
        const task = await repos.tasks.findById(taskId, true);
        if (!task || task.projectId !== initial.projectId || task.parentTaskId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const subject = { taskId, version: task.version };
        const source = await access(repos, actor, projects.get(initial.projectId)!);
        const target = await access(repos, actor, projects.get(projectId)!);
        if (!source || !target || !(await source.canRead(subject))) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (!(await source.canWrite(subject)) || !(await target.canWrite())) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (expectedVersion !== task.version) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict", { currentVersion: task.version });
        }
        let changed: boolean;
        if (action !== "remove") {
          const section = typeof sectionId === "string" && isValidEntityId("sec", sectionId)
            ? await repos.sections.findById(sectionId) : null;
          if (sectionId != null && (!section || section.projectId !== projectId || section.deletedAt)) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          if (action === "section") {
            changed = await repos.tasks.changePlacementSection(taskId, projectId, String(createdAt),
              typeof previousSectionId === "string" && isValidEntityId("sec", previousSectionId)
                ? previousSectionId : null, section?.id ?? null);
            if (!changed) return fail(409, "VERSION_CONFLICT", "error.versionConflict");
          } else changed = await repos.tasks.addPlacement({
            taskId, sourceProjectId: task.projectId, projectId,
            sectionId: section?.id ?? null, createdAt: deps.clock.now().toISOString(),
          });
        } else {
          changed = await repos.tasks.removePlacement(taskId, projectId, String(createdAt));
        }
        if (changed) {
          // The destination stream may include users who cannot see the source.
          await appendOutbox(repos, {
            workspaceId: task.workspaceId, projectId,
            eventType: "project.placements.changed", action: `project.placement.${action}`,
            outcome: "succeeded", actor, targetType: "project", targetId: projectId,
            reasonCode: null, payload: {},
          });
        }
        return { ok: true, data: { contractVersion: CONTRACT_VERSION, changed } };
      },
    );
  }

  return { changeTaskPlacement, listPlacements, listMemberships, searchScope };
}
