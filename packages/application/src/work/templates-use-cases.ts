import {
  CONTRACT_VERSION,
  type ApplyProjectTemplateRequest,
  type ApplyProjectTemplateResponse,
  type ApplyTaskTemplateRequest,
  type ApplyTaskTemplateResponse,
  type CreateProjectTemplateRequest,
  type CreateTaskTemplateRequest,
  type DeleteProjectTemplateResponse,
  type DeleteTaskTemplateResponse,
  type ProjectTemplateDto,
  type ProjectTemplateListResponse,
  type ProjectTemplateResponse,
  type TaskDto,
  type TaskTemplateDto,
  type TaskTemplateListResponse,
  type TaskTemplateResponse,
  type UpdateProjectTemplateRequest,
  type UpdateTaskTemplateRequest,
} from "@prood/contracts";
import {
  addDaysToIsoDate,
  canManageProject,
  canReadProject,
  canWriteProjectTasks,
  canonicalizeIdempotencyPayload,
  compareSortOrder,
  DEFAULT_WORKSPACE_TIMEZONE,
  generateInitialSortOrders,
  getZonedDateTimeParts,
  isoDateToDayNumber,
  isProjectColor,
  isProjectHealthStatus,
  isValidEntityId,
  isValidIsoDate,
  isValidProjectIcon,
  isValidProjectVisibility,
  MAX_PROJECT_DESCRIPTION_LENGTH,
  MAX_PROJECT_NAME_LENGTH,
  MAX_PROJECT_TEMPLATE_TASKS,
  MAX_PROJECT_TEMPLATES_PER_WORKSPACE,
  MAX_TASK_TEMPLATES_PER_SCOPE,
  MAX_TEMPLATE_DESCRIPTION_LENGTH,
  MAX_TEMPLATE_NAME_LENGTH,
  MAX_TEMPLATE_OFFSET_DAYS,
  normalizeIdempotencyKey,
  validateProjectTemplatePayload,
  validateTaskTemplatePayload,
  type AuditActorContext,
  type ProjectColor,
  type ProjectHealthStatus,
  type ProjectId,
  type ProjectTemplateId,
  type ProjectTemplatePayload,
  type ProjectTemplateTaskSpec,
  type StatusId,
  type TaskPublicId,
  type TaskTemplateId,
  type TaskTemplatePayload,
  type WorkspaceId,
} from "@prood/domain";
import type {
  ProjectStatusRecord,
  ProjectTemplateRecord,
  TaskRecord,
  TaskTemplateRecord,
  TransactionRepositories,
} from "../persistence.js";
import {
  hydrateTasksCustomFieldsInTx,
  resolveActorProjectRole,
  resolveAssigneeDisplayNames,
  resolveTaskEffectiveProject,
  toTaskDto,
} from "../work-helpers.js";
import {
  fail,
  IdempotencyRaceRollbackError,
  isPlainObject,
  MAX_IDEMPOTENCY_RACE_RETRIES,
  RebalanceRequiredRetryError,
  RollbackWorkResultError,
  runWorkTx,
  toDevProjectSettingsDto,
  toProjectDto,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";
import type { CreateTaskInTxFn } from "./tasks-use-cases.js";

const CREATE_TASK_TEMPLATE_KEYS = new Set([
  "projectId",
  "name",
  "description",
  "payload",
]);
const UPDATE_TASK_TEMPLATE_KEYS = new Set([
  "name",
  "description",
  "payload",
  "expectedVersion",
]);
const APPLY_TASK_TEMPLATE_KEYS = new Set([
  "title",
  "sectionId",
  "statusId",
  "assigneeId",
  "parentTaskId",
  "baseDate",
  "idempotencyKey",
]);
const CREATE_PROJECT_TEMPLATE_KEYS = new Set([
  "name",
  "description",
  "payload",
  "sourceProjectId",
  "includeTasks",
]);
const UPDATE_PROJECT_TEMPLATE_KEYS = new Set([
  "name",
  "description",
  "payload",
  "expectedVersion",
]);
const APPLY_PROJECT_TEMPLATE_KEYS = new Set([
  "name",
  "description",
  "visibility",
  "color",
  "icon",
  "projectStatus",
  "baseDate",
]);
const DELETE_TEMPLATE_KEYS = new Set(["expectedVersion"]);

function hasUnknownKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): boolean {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) return true;
  }
  return false;
}

function parseOptionalExpectedVersion(
  value: unknown,
): { ok: true; value: number | undefined } | { ok: false } {
  if (value === undefined) return { ok: true, value: undefined };
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1
  ) {
    return { ok: false };
  }
  return { ok: true, value };
}

function toTaskTemplateDto(record: TaskTemplateRecord): TaskTemplateDto {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    name: record.name,
    description: record.description,
    payload: JSON.parse(record.payloadJson) as TaskTemplatePayload,
    version: record.version,
    createdByUserId: record.createdByUserId,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function toProjectTemplateDto(
  record: ProjectTemplateRecord,
): ProjectTemplateDto {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    name: record.name,
    description: record.description,
    payload: JSON.parse(record.payloadJson) as ProjectTemplatePayload,
    version: record.version,
    createdByUserId: record.createdByUserId,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function clampOffsetDays(
  targetIsoDate: string | null,
  baseIsoDate: string,
): number | null {
  if (!targetIsoDate || !isValidIsoDate(targetIsoDate)) {
    return null;
  }
  const diff = isoDateToDayNumber(targetIsoDate) - isoDateToDayNumber(baseIsoDate);
  if (diff < -MAX_TEMPLATE_OFFSET_DAYS || diff > MAX_TEMPLATE_OFFSET_DAYS) {
    return null;
  }
  return diff;
}

/**
 * Use cases for reusable Task & Project templates (schema v37).
 * Template application always routes task/subtask creation through shared
 * `createTaskInTx` so issue keys, authorization, notifications, and audit/outbox contracts hold uniformly.
 */
export function createTemplateUseCases(
  runtime: WorkRuntime,
  createTaskInTx: CreateTaskInTxFn,
) {
  const {
    deps,
    trackedUow,
    appendOutbox,
    rebalanceSiblingsInOwnTx,
    evaluateProjectAuthz,
    checkAuditBackpressure,
  } = runtime;

  async function resolveBaseIsoDateInTx(
    repos: TransactionRepositories,
    workspaceId: WorkspaceId,
    explicitBaseDate?: unknown,
  ): Promise<{ ok: true; value: string } | { ok: false }> {
    if (explicitBaseDate !== undefined) {
      if (typeof explicitBaseDate !== "string" || !isValidIsoDate(explicitBaseDate)) {
        return { ok: false };
      }
      return { ok: true, value: explicitBaseDate };
    }
    const settings = await repos.workspaceSettings.findByWorkspaceId(workspaceId);
    const timeZone = settings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE;
    return {
      ok: true,
      value: getZonedDateTimeParts(deps.clock.now(), timeZone).isoDate,
    };
  }

  return {
    async listTaskTemplates(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      options?: { projectId?: ProjectId },
    ): Promise<WorkUseCaseResult<TaskTemplateListResponse>> {
      if (!isValidEntityId("wks", workspaceId)) {
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      if (
        options?.projectId !== undefined &&
        !isValidEntityId("prj", options.projectId)
      ) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const runRead = trackedUow.runReadOnly ?? trackedUow.run;
      return runRead(async (repos) => {
        const wsMembership = actor.userId
          ? await repos.memberships.findByWorkspaceAndUser(workspaceId, actor.userId)
          : null;
        if (!wsMembership) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (options?.projectId) {
          const project = await repos.projects.findById(options.projectId);
          if (!project || project.workspaceId !== workspaceId) {
            return fail(404, "NOT_FOUND", "error.notFound");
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
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          const tplListAuthz = await evaluateProjectAuthz(repos, actor, project, {
            resourceType: "template",
            resourceId: project.id,
            resourceVersion: project.version,
            action: "list",
            legacyAllowed: canReadProject(role),
            entryPoint: "list",
          });
          if (!tplListAuthz.allowed) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          const rows = await repos.taskTemplates.listForProjectContext(
            workspaceId,
            project.id,
          );
          return {
            ok: true,
            data: {
              contractVersion: CONTRACT_VERSION,
              templates: rows.map(toTaskTemplateDto),
            },
          };
        }
        const rows = await repos.taskTemplates.listWorkspaceScoped(workspaceId);
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            templates: rows.map(toTaskTemplateDto),
          },
        };
      });
    },

    async createTaskTemplate(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      input: CreateTaskTemplateRequest,
    ): Promise<WorkUseCaseResult<TaskTemplateResponse>> {
      if (!isValidEntityId("wks", workspaceId)) {
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      if (
        !isPlainObject(input) ||
        hasUnknownKeys(input, CREATE_TASK_TEMPLATE_KEYS)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (!name || name.length > MAX_TEMPLATE_NAME_LENGTH) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (input.description !== undefined && typeof input.description !== "string") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const description =
        typeof input.description === "string" ? input.description.trim() : "";
      if (description.length > MAX_TEMPLATE_DESCRIPTION_LENGTH) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      let projectId: ProjectId | null = null;
      if (input.projectId !== undefined && input.projectId !== null) {
        if (
          typeof input.projectId !== "string" ||
          !isValidEntityId("prj", input.projectId)
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        projectId = input.projectId;
      }
      const payloadParsed = validateTaskTemplatePayload(input.payload);
      if (!payloadParsed.ok) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      return trackedUow.run(async (repos) => {
        const wsMembership = actor.userId
          ? await repos.memberships.findByWorkspaceAndUser(workspaceId, actor.userId)
          : null;
        if (!wsMembership) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (projectId) {
          const project = await repos.projects.findById(projectId);
          if (!project || project.workspaceId !== workspaceId) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          const role = await resolveActorProjectRole(repos, actor.userId, project);
          const prjReadAuthz = await evaluateProjectAuthz(repos, actor, project, {
            resourceType: "project",
            resourceId: project.id,
            resourceVersion: project.version,
            action: "read",
            legacyAllowed: canReadProject(role),
          });
          if (!prjReadAuthz.allowed) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          const tplWriteAuthz = await evaluateProjectAuthz(
            repos,
            actor,
            project,
            {
              resourceType: "template",
              resourceId: project.id,
              resourceVersion: project.version,
              action: "write",
              legacyAllowed: canWriteProjectTasks(role),
            },
          );
          if (!tplWriteAuthz.allowed) {
            return fail(403, "FORBIDDEN", "error.forbidden");
          }
        } else if (wsMembership.role === "viewer") {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const existingCount = await repos.taskTemplates.countByScope(
          workspaceId,
          projectId,
        );
        if (existingCount >= MAX_TASK_TEMPLATES_PER_SCOPE) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }

        const nowIso = deps.clock.now().toISOString();
        const created = await repos.taskTemplates.create({
          id: deps.idGenerator.next("ttm"),
          workspaceId,
          projectId,
          name,
          description,
          payloadJson: JSON.stringify(payloadParsed.value),
          createdByUserId: actor.userId,
          createdAt: nowIso,
        });

        await appendOutbox(repos, {
          workspaceId,
          projectId,
          eventType: "task_template.created",
          action: "task_template.create",
          outcome: "succeeded",
          actor,
          targetType: "task_template",
          targetId: created.id,
          reasonCode: null,
          payload: { templateId: created.id, name: created.name, projectId },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            template: toTaskTemplateDto(created),
          },
        };
      });
    },

    async updateTaskTemplate(
      actor: AuditActorContext,
      templateId: TaskTemplateId,
      input: UpdateTaskTemplateRequest,
    ): Promise<WorkUseCaseResult<TaskTemplateResponse>> {
      if (!isValidEntityId("ttm", templateId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        !isPlainObject(input) ||
        hasUnknownKeys(input, UPDATE_TASK_TEMPLATE_KEYS)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const expectedVersion = parseOptionalExpectedVersion(input.expectedVersion);
      if (!expectedVersion.ok) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.name === undefined &&
        input.description === undefined &&
        input.payload === undefined
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      let nextName: string | undefined;
      if (input.name !== undefined) {
        if (typeof input.name !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        nextName = input.name.trim();
        if (!nextName || nextName.length > MAX_TEMPLATE_NAME_LENGTH) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }
      let nextDescription: string | undefined;
      if (input.description !== undefined) {
        if (typeof input.description !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        nextDescription = input.description.trim();
        if (nextDescription.length > MAX_TEMPLATE_DESCRIPTION_LENGTH) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }
      let nextPayloadJson: string | undefined;
      if (input.payload !== undefined) {
        const parsed = validateTaskTemplatePayload(input.payload);
        if (!parsed.ok) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        nextPayloadJson = JSON.stringify(parsed.value);
      }

      return trackedUow.run(async (repos) => {
        const existing = await repos.taskTemplates.findByIdForUpdate(templateId);
        if (!existing) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const wsMembership = actor.userId
          ? await repos.memberships.findByWorkspaceAndUser(
              existing.workspaceId,
              actor.userId,
            )
          : null;
        if (!wsMembership) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (existing.projectId) {
          const project = await repos.projects.findById(existing.projectId);
          if (!project || project.workspaceId !== existing.workspaceId) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          const role = await resolveActorProjectRole(repos, actor.userId, project);
          const prjReadAuthz = await evaluateProjectAuthz(repos, actor, project, {
            resourceType: "project",
            resourceId: project.id,
            resourceVersion: project.version,
            action: "read",
            legacyAllowed: canReadProject(role),
          });
          if (!prjReadAuthz.allowed) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          const isCreatorEditor =
            canWriteProjectTasks(role) &&
            actor.userId !== null &&
            existing.createdByUserId === actor.userId;
          if (!canManageProject(role) && !isCreatorEditor) {
            return fail(403, "FORBIDDEN", "error.forbidden");
          }
          const tplWriteAuthz = await evaluateProjectAuthz(
            repos,
            actor,
            project,
            {
              resourceType: "template",
              resourceId: existing.id,
              resourceVersion: existing.version,
              action: "write",
              legacyAllowed: true,
            },
          );
          if (!tplWriteAuthz.allowed) {
            return fail(403, "FORBIDDEN", "error.forbidden");
          }
        } else {
          const isCreatorEditor =
            wsMembership.role !== "viewer" &&
            actor.userId !== null &&
            existing.createdByUserId === actor.userId;
          if (wsMembership.role !== "admin" && !isCreatorEditor) {
            return fail(403, "FORBIDDEN", "error.forbidden");
          }
        }

        if (
          expectedVersion.value !== undefined &&
          existing.version !== expectedVersion.value
        ) {
          return fail(409, "VERSION_CONFLICT", "error.conflict", {
            currentVersion: existing.version,
          });
        }

        const nowIso = deps.clock.now().toISOString();
        const upd = await repos.taskTemplates.updateWithVersion({
          id: existing.id,
          expectedVersion: existing.version,
          ...(nextName !== undefined ? { name: nextName } : {}),
          ...(nextDescription !== undefined
            ? { description: nextDescription }
            : {}),
          ...(nextPayloadJson !== undefined
            ? { payloadJson: nextPayloadJson }
            : {}),
          updatedAt: nowIso,
        });
        if (!upd.ok) {
          return upd.reason === "NOT_FOUND"
            ? fail(404, "NOT_FOUND", "error.notFound")
            : fail(409, "VERSION_CONFLICT", "error.conflict", {
                currentVersion: upd.currentVersion,
              });
        }

        await appendOutbox(repos, {
          workspaceId: existing.workspaceId,
          projectId: existing.projectId,
          eventType: "task_template.updated",
          action: "task_template.update",
          outcome: "succeeded",
          actor,
          targetType: "task_template",
          targetId: existing.id,
          reasonCode: null,
          payload: { templateId: existing.id, version: upd.record.version },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            template: toTaskTemplateDto(upd.record),
          },
        };
      });
    },

    async deleteTaskTemplate(
      actor: AuditActorContext,
      templateId: TaskTemplateId,
      input?: { expectedVersion?: number },
    ): Promise<WorkUseCaseResult<DeleteTaskTemplateResponse>> {
      if (!isValidEntityId("ttm", templateId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        input !== undefined &&
        (!isPlainObject(input) || hasUnknownKeys(input, DELETE_TEMPLATE_KEYS))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const expectedVersion = parseOptionalExpectedVersion(input?.expectedVersion);
      if (!expectedVersion.ok) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      return trackedUow.run(async (repos) => {
        const existing = await repos.taskTemplates.findByIdForUpdate(templateId);
        if (!existing) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const wsMembership = actor.userId
          ? await repos.memberships.findByWorkspaceAndUser(
              existing.workspaceId,
              actor.userId,
            )
          : null;
        if (!wsMembership) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (existing.projectId) {
          const project = await repos.projects.findById(existing.projectId);
          if (!project || project.workspaceId !== existing.workspaceId) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          const role = await resolveActorProjectRole(repos, actor.userId, project);
          const prjReadAuthz = await evaluateProjectAuthz(repos, actor, project, {
            resourceType: "project",
            resourceId: project.id,
            resourceVersion: project.version,
            action: "read",
            legacyAllowed: canReadProject(role),
          });
          if (!prjReadAuthz.allowed) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          const isCreatorEditor =
            canWriteProjectTasks(role) &&
            actor.userId !== null &&
            existing.createdByUserId === actor.userId;
          if (!canManageProject(role) && !isCreatorEditor) {
            return fail(403, "FORBIDDEN", "error.forbidden");
          }
          const tplDeleteAuthz = await evaluateProjectAuthz(
            repos,
            actor,
            project,
            {
              resourceType: "template",
              resourceId: existing.id,
              resourceVersion: existing.version,
              action: "delete",
              legacyAllowed: true,
            },
          );
          if (!tplDeleteAuthz.allowed) {
            return fail(403, "FORBIDDEN", "error.forbidden");
          }
        } else {
          const isCreatorEditor =
            wsMembership.role !== "viewer" &&
            actor.userId !== null &&
            existing.createdByUserId === actor.userId;
          if (wsMembership.role !== "admin" && !isCreatorEditor) {
            return fail(403, "FORBIDDEN", "error.forbidden");
          }
        }

        if (
          expectedVersion.value !== undefined &&
          existing.version !== expectedVersion.value
        ) {
          return fail(409, "VERSION_CONFLICT", "error.conflict", {
            currentVersion: existing.version,
          });
        }

        const deleted = await repos.taskTemplates.deleteById(existing.id);
        await appendOutbox(repos, {
          workspaceId: existing.workspaceId,
          projectId: existing.projectId,
          eventType: "task_template.deleted",
          action: "task_template.delete",
          outcome: "succeeded",
          actor,
          targetType: "task_template",
          targetId: existing.id,
          reasonCode: null,
          payload: { templateId: existing.id },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            deleted,
            templateId: existing.id,
          },
        };
      });
    },

    async applyTaskTemplate(
      actor: AuditActorContext,
      projectId: ProjectId,
      templateId: TaskTemplateId,
      input: ApplyTaskTemplateRequest = {},
    ): Promise<WorkUseCaseResult<ApplyTaskTemplateResponse>> {
      if (
        !isValidEntityId("prj", projectId) ||
        !isValidEntityId("ttm", templateId)
      ) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        !isPlainObject(input) ||
        hasUnknownKeys(input, APPLY_TASK_TEMPLATE_KEYS)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const req = input as ApplyTaskTemplateRequest;
      if (req.title !== undefined && typeof req.title !== "string") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (req.title !== undefined && req.title.trim() === "") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      let idempotencyKey: string | null = null;
      if (req.idempotencyKey !== undefined) {
        if (typeof req.idempotencyKey !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        idempotencyKey = normalizeIdempotencyKey(req.idempotencyKey);
        if (!idempotencyKey) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }

      const TASK_TEMPLATE_APPLY_OPERATION = "task_template.apply";
      let didRebalance = false;

      for (let attempt = 0; attempt < MAX_IDEMPOTENCY_RACE_RETRIES + 2; attempt += 1) {
        try {
          return await runWorkTx<ApplyTaskTemplateResponse>(trackedUow, async (repos) => {
            const project = await repos.projects.findById(projectId);
            if (!project) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            const role = await resolveActorProjectRole(repos, actor.userId, project);
            const prjReadAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              project,
              {
                resourceType: "project",
                resourceId: project.id,
                resourceVersion: project.version,
                action: "read",
                legacyAllowed: canReadProject(role),
              },
            );
            if (!prjReadAuthz.allowed) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            const writeAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              project,
              {
                resourceType: "task",
                resourceId: project.id,
                resourceVersion: project.version,
                action: "write",
                legacyAllowed: canWriteProjectTasks(role),
              },
            );
            if (!writeAuthz.allowed) {
              await appendOutbox(repos, {
                workspaceId: project.workspaceId,
                projectId: project.id,
                eventType: "task.create.denied",
                action: "task.create",
                outcome: "denied",
                actor,
                targetType: "project",
                targetId: project.id,
                reasonCode: writeAuthz.deniedByDualEnforcement
                  ? "ACCESSKIT_DUAL_DENY"
                  : "FORBIDDEN",
                payload: {
                  templateId,
                  ...(writeAuthz.deniedByDualEnforcement
                    ? {
                        accessKitReasonCode: writeAuthz.reasonCode,
                        policyRevision: writeAuthz.policyRevision,
                      }
                    : {}),
                },
              });
              return fail(403, "FORBIDDEN", "error.forbidden");
            }

            const trimmedTitleOverride =
              req.title !== undefined ? req.title.trim() : undefined;
            const requestFingerprint =
              idempotencyKey !== null
                ? canonicalizeIdempotencyPayload({
                    projectId: project.id,
                    templateId,
                    ...(trimmedTitleOverride !== undefined
                      ? { title: trimmedTitleOverride }
                      : {}),
                    ...(req.sectionId !== undefined
                      ? { sectionId: req.sectionId }
                      : {}),
                    ...(req.statusId !== undefined
                      ? { statusId: req.statusId }
                      : {}),
                    ...(req.assigneeId !== undefined
                      ? { assigneeId: req.assigneeId }
                      : {}),
                    ...(req.parentTaskId !== undefined
                      ? { parentTaskId: req.parentTaskId }
                      : {}),
                    ...(req.baseDate !== undefined
                      ? { baseDate: req.baseDate }
                      : {}),
                  })
                : null;

            if (idempotencyKey !== null && actor.userId !== null) {
              const existing = await repos.idempotency.findByKey(
                actor.userId,
                TASK_TEMPLATE_APPLY_OPERATION,
                idempotencyKey,
              );
              if (existing) {
                if (existing.requestFingerprint !== requestFingerprint) {
                  return fail(409, "CONFLICT", "error.idempotencyConflict");
                }
                const rootTask = await repos.tasks.findById(
                  existing.targetId as TaskPublicId,
                );
                if (!rootTask || rootTask.deletedAt !== null) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                const resolvedLive = await resolveTaskEffectiveProject(
                  repos,
                  rootTask,
                );
                if (!resolvedLive) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                const liveProject = resolvedLive.project;
                const liveRole = await resolveActorProjectRole(
                  repos,
                  actor.userId,
                  liveProject,
                );
                const liveReadAuthz = await evaluateProjectAuthz(
                  repos,
                  actor,
                  liveProject,
                  {
                    resourceType: "task",
                    resourceId: rootTask.id,
                    resourceVersion: rootTask.version,
                    action: "read",
                    legacyAllowed: canReadProject(liveRole),
                  },
                );
                if (!liveReadAuthz.allowed) {
                  await appendOutbox(repos, {
                    workspaceId: liveProject.workspaceId,
                    projectId: liveProject.id,
                    eventType: "task.read.denied",
                    action: "task.read",
                    outcome: "denied",
                    actor,
                    targetType: "task",
                    targetId: rootTask.id,
                    reasonCode: liveReadAuthz.deniedByDualEnforcement
                      ? "ACCESSKIT_DUAL_DENY"
                      : "FORBIDDEN",
                    payload: {
                      taskId: rootTask.id,
                      projectId: liveProject.id,
                      ...(liveReadAuthz.deniedByDualEnforcement
                        ? {
                            accessKitReasonCode: liveReadAuthz.reasonCode,
                            policyRevision: liveReadAuthz.policyRevision,
                          }
                        : {}),
                    },
                  });
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                const rawChildren = await repos.tasks.listSubtasks(rootTask.id);
                const existingChildren: TaskRecord[] = [];
                for (const child of rawChildren) {
                  if (child.deletedAt !== null) continue;
                  const childEffective = await resolveTaskEffectiveProject(
                    repos,
                    child,
                  );
                  if (childEffective?.project.id === liveProject.id) {
                    const childReadAuthz = await evaluateProjectAuthz(
                      repos,
                      actor,
                      liveProject,
                      {
                        resourceType: "task",
                        resourceId: child.id,
                        resourceVersion: child.version,
                        action: "read",
                        legacyAllowed: true,
                      },
                    );
                    if (childReadAuthz.allowed) {
                      existingChildren.push(child);
                    }
                  }
                }
                const allTasks = [rootTask, ...existingChildren];
                const [
                  taskKeys,
                  activeNs,
                  assigneeNames,
                  approvalStatuses,
                  customFieldsByTaskId,
                ] = await Promise.all([
                  repos.issueKeys.findByTaskIds(allTasks.map((t) => t.id)),
                  repos.issueKeys.findNamespaceByProjectId(liveProject.id),
                  resolveAssigneeDisplayNames(repos, allTasks),
                  repos.taskApprovals.latestStatusByTaskIds(
                    liveProject.workspaceId,
                    allTasks.map((t) => t.id),
                  ),
                  hydrateTasksCustomFieldsInTx(
                    repos,
                    allTasks.map((t) => ({
                      id: t.id,
                      effectiveProjectId: liveProject.id,
                    })),
                  ),
                ]);
                const toLiveTaskDto = (taskRec: TaskRecord): TaskDto =>
                  toTaskDto(
                    taskRec,
                    liveProject.id,
                    taskKeys.get(taskRec.id) ?? null,
                    activeNs !== null,
                    taskRec.assigneeId
                      ? (assigneeNames.get(taskRec.assigneeId) ?? null)
                      : undefined,
                    approvalStatuses.get(taskRec.id),
                    customFieldsByTaskId.get(taskRec.id),
                  );
                return {
                  ok: true,
                  data: {
                    contractVersion: CONTRACT_VERSION,
                    task: toLiveTaskDto(rootTask),
                    subtasks: existingChildren.map(toLiveTaskDto),
                    idempotentReplay: true,
                  },
                };
              }
            }

            const template = await repos.taskTemplates.findById(templateId);
            if (
              !template ||
              template.workspaceId !== project.workspaceId ||
              (template.projectId !== null && template.projectId !== project.id)
            ) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            const baseDateRes = await resolveBaseIsoDateInTx(
              repos,
              project.workspaceId,
              req.baseDate,
            );
            if (!baseDateRes.ok) {
              return fail(400, "VALIDATION_ERROR", "error.validation");
            }
            const baseDate = baseDateRes.value;
            const payload = JSON.parse(
              template.payloadJson,
            ) as TaskTemplatePayload;

            let resolvedStatusId = req.statusId;
            if (resolvedStatusId === undefined && payload.statusCategory) {
              const statuses = await repos.statuses.listByProject(project.id);
              const matched = statuses.find(
                (s) => s.category === payload.statusCategory,
              );
              if (matched) {
                resolvedStatusId = matched.id;
              }
            }

            const rootTitle =
              trimmedTitleOverride !== undefined
                ? trimmedTitleOverride
                : payload.title;
            const startOn =
              payload.startOffsetDays !== null
                ? addDaysToIsoDate(baseDate, payload.startOffsetDays)
                : null;
            const dueOn =
              payload.dueOffsetDays !== null
                ? addDaysToIsoDate(baseDate, payload.dueOffsetDays)
                : null;

            const rootRes = await createTaskInTx(
              repos,
              actor,
              { kind: "projectId", projectId: project.id },
              {
                title: rootTitle,
                description: payload.description,
                taskKind: payload.taskKind,
                progress: payload.progress,
                ...(resolvedStatusId !== undefined
                  ? { statusId: resolvedStatusId }
                  : {}),
                ...(req.sectionId !== undefined
                  ? { sectionId: req.sectionId }
                  : {}),
                ...(req.assigneeId !== undefined
                  ? { assigneeId: req.assigneeId }
                  : {}),
                ...(req.parentTaskId !== undefined
                  ? { parentTaskId: req.parentTaskId }
                  : {}),
                startOn,
                dueOn,
              },
              { didRebalance, skipRequiredCustomFields: true },
            );
            if (!rootRes.ok) {
              return rootRes as WorkUseCaseResult<ApplyTaskTemplateResponse>;
            }

            const subtasks: TaskDto[] = [];
            for (const subSpec of payload.subtasks) {
              const subDueOn =
                subSpec.dueOffsetDays !== null
                  ? addDaysToIsoDate(baseDate, subSpec.dueOffsetDays)
                  : null;
              const subRes = await createTaskInTx(
                repos,
                actor,
                { kind: "projectId", projectId: project.id },
                {
                  parentTaskId: rootRes.data.task.id,
                  inheritParentProject: true,
                  title: subSpec.title,
                  description: subSpec.description,
                  taskKind: subSpec.taskKind,
                  dueOn: subDueOn,
                },
                { didRebalance, skipRequiredCustomFields: true },
              );
              if (!subRes.ok) {
                throw new RollbackWorkResultError(subRes);
              }
              subtasks.push(subRes.data.task);
            }

            await appendOutbox(repos, {
              workspaceId: project.workspaceId,
              projectId: project.id,
              eventType: "task_template.applied",
              action: "task_template.apply",
              outcome: "succeeded",
              actor,
              targetType: "task_template",
              targetId: template.id,
              reasonCode: null,
              payload: {
                templateId: template.id,
                taskId: rootRes.data.task.id,
                subtaskCount: subtasks.length,
              },
            });

            const responsePayload: ApplyTaskTemplateResponse = {
              contractVersion: CONTRACT_VERSION,
              task: rootRes.data.task,
              subtasks,
            };
            if (
              idempotencyKey !== null &&
              actor.userId !== null &&
              requestFingerprint !== null
            ) {
              const inserted = await repos.idempotency.createIfAbsent({
                actorUserId: actor.userId,
                operation: TASK_TEMPLATE_APPLY_OPERATION,
                idempotencyKey,
                requestFingerprint,
                workspaceId: project.workspaceId,
                projectId: project.id,
                targetType: "task",
                targetId: rootRes.data.task.id,
                responseJson: JSON.stringify(responsePayload),
                createdAt: rootRes.data.task.createdAt,
              });
              if (!inserted) {
                throw new IdempotencyRaceRollbackError();
              }
            }

            return {
              ok: true,
              data: {
                ...responsePayload,
                ...(idempotencyKey !== null ? { idempotentReplay: false } : {}),
              },
            };
          });
        } catch (error) {
          if (error instanceof IdempotencyRaceRollbackError) {
            continue;
          }
          if (error instanceof RebalanceRequiredRetryError) {
            didRebalance = true;
            await rebalanceSiblingsInOwnTx(error.projectId, error.parentTaskId);
            continue;
          }
          throw error;
        }
      }

      throw new Error("Template apply retry budget exceeded");
    },

    async listProjectTemplates(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
    ): Promise<WorkUseCaseResult<ProjectTemplateListResponse>> {
      if (!isValidEntityId("wks", workspaceId)) {
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      const runRead = trackedUow.runReadOnly ?? trackedUow.run;
      return runRead(async (repos) => {
        const wsMembership = actor.userId
          ? await repos.memberships.findByWorkspaceAndUser(workspaceId, actor.userId)
          : null;
        if (!wsMembership) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const rows = await repos.projectTemplates.listByWorkspace(workspaceId);
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            templates: rows.map(toProjectTemplateDto),
          },
        };
      });
    },

    async createProjectTemplate(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      input: CreateProjectTemplateRequest,
    ): Promise<WorkUseCaseResult<ProjectTemplateResponse>> {
      if (!isValidEntityId("wks", workspaceId)) {
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      if (
        !isPlainObject(input) ||
        hasUnknownKeys(input, CREATE_PROJECT_TEMPLATE_KEYS)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (!name || name.length > MAX_TEMPLATE_NAME_LENGTH) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (input.description !== undefined && typeof input.description !== "string") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const description =
        typeof input.description === "string" ? input.description.trim() : "";
      if (description.length > MAX_TEMPLATE_DESCRIPTION_LENGTH) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const hasPayload = input.payload !== undefined;
      const hasSource = input.sourceProjectId !== undefined;
      if (hasPayload === hasSource) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.includeTasks !== undefined &&
        typeof input.includeTasks !== "boolean"
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        hasSource &&
        (typeof input.sourceProjectId !== "string" ||
          !isValidEntityId("prj", input.sourceProjectId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      let normalizedPayload: ProjectTemplatePayload | null = null;
      if (hasPayload) {
        const parsed = validateProjectTemplatePayload(input.payload);
        if (!parsed.ok) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        normalizedPayload = parsed.value;
      }

      return trackedUow.run(async (repos) => {
        const wsMembership = actor.userId
          ? await repos.memberships.findByWorkspaceAndUser(workspaceId, actor.userId)
          : null;
        if (!wsMembership) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (wsMembership.role === "viewer") {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const existingCount =
          await repos.projectTemplates.countByWorkspace(workspaceId);
        if (existingCount >= MAX_PROJECT_TEMPLATES_PER_WORKSPACE) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }

        const nowDate = deps.clock.now();
        const nowIso = nowDate.toISOString();

        if (!normalizedPayload && input.sourceProjectId) {
          const sourceProject = await repos.projects.findById(
            input.sourceProjectId,
          );
          if (!sourceProject || sourceProject.workspaceId !== workspaceId) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          const sourceRole = await resolveActorProjectRole(
            repos,
            actor.userId,
            sourceProject,
          );
          const sourcePrjReadAuthz = await evaluateProjectAuthz(
            repos,
            actor,
            sourceProject,
            {
              resourceType: "project",
              resourceId: sourceProject.id,
              resourceVersion: sourceProject.version,
              action: "read",
              legacyAllowed: canReadProject(sourceRole),
            },
          );
          if (!sourcePrjReadAuthz.allowed) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }

          const allStatuses = await repos.statuses.listByProject(sourceProject.id);
          const allSections = (
            await repos.sections.listByProject(sourceProject.id)
          )
            .filter((s) => s.deletedAt === null)
            .sort((a, b) => compareSortOrder(a.sortOrder, b.sortOrder));
          const dedupedStatuses: ProjectStatusRecord[] = [];
          const seenStatusLower = new Set<string>();
          const canonicalStatusById = new Map<string, ProjectStatusRecord>();
          const firstStatusByLower = new Map<string, ProjectStatusRecord>();
          for (const st of allStatuses) {
            const lower = st.name.trim().toLowerCase();
            if (!seenStatusLower.has(lower)) {
              seenStatusLower.add(lower);
              dedupedStatuses.push(st);
              firstStatusByLower.set(lower, st);
            }
            canonicalStatusById.set(st.id, firstStatusByLower.get(lower)!);
          }
          const openFallbackStatus =
            dedupedStatuses.find((s) => s.category !== "done") ?? null;

          const dedupedSections: typeof allSections = [];
          const seenSectionLower = new Set<string>();
          const canonicalSectionById = new Map<string, (typeof allSections)[number]>();
          const firstSectionByLower = new Map<string, (typeof allSections)[number]>();
          for (const sec of allSections) {
            const lower = sec.name.trim().toLowerCase();
            if (!seenSectionLower.has(lower)) {
              seenSectionLower.add(lower);
              dedupedSections.push(sec);
              firstSectionByLower.set(lower, sec);
            }
            canonicalSectionById.set(sec.id, firstSectionByLower.get(lower)!);
          }

          const taskSpecs: ProjectTemplateTaskSpec[] = [];
          if (input.includeTasks) {
            const sourceTaskReadAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              sourceProject,
              {
                resourceType: "task",
                resourceId: sourceProject.id,
                resourceVersion: sourceProject.version,
                action: "read",
                legacyAllowed: true,
              },
            );
            if (!sourceTaskReadAuthz.allowed) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            const wsSettings = await repos.workspaceSettings.findByWorkspaceId(
              workspaceId,
            );
            const timeZone = wsSettings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE;
            const baseDate = getZonedDateTimeParts(nowDate, timeZone).isoDate;
            const allTasks = await runtime.collectProjectTasksInTx(
              repos,
              sourceProject.id,
            );
            const activeTasks = allTasks.filter((t) => t.deletedAt === null);
            if (activeTasks.length > MAX_PROJECT_TEMPLATE_TASKS) {
              return fail(400, "VALIDATION_ERROR", "error.validation");
            }
            const topLevel = activeTasks
              .filter((t) => t.parentTaskId === null)
              .sort((a, b) => compareSortOrder(a.sortOrder, b.sortOrder));
            const childrenByParent = new Map<string, TaskRecord[]>();
            for (const task of activeTasks) {
              if (task.parentTaskId) {
                const list = childrenByParent.get(task.parentTaskId) ?? [];
                list.push(task);
                childrenByParent.set(task.parentTaskId, list);
              }
            }
            let serializedCount = 0;
            for (const task of topLevel) {
              const rawSt = task.statusId
                ? canonicalStatusById.get(task.statusId)
                : undefined;
              const effectiveSt =
                rawSt?.category === "done" ? openFallbackStatus : rawSt;
              const sec = task.sectionId
                ? canonicalSectionById.get(task.sectionId)
                : undefined;
              const children = (childrenByParent.get(task.id) ?? []).sort((a, b) =>
                compareSortOrder(a.sortOrder, b.sortOrder),
              );
              if (children.some((child) => childrenByParent.has(child.id))) {
                return fail(400, "VALIDATION_ERROR", "error.validation");
              }
              serializedCount += 1 + children.length;
              const startOffset = clampOffsetDays(task.startOn, baseDate);
              const dueOffset = clampOffsetDays(task.dueOn, baseDate);
              taskSpecs.push({
                title: task.title,
                description: task.description,
                sectionName: sec ? sec.name : null,
                statusName: effectiveSt ? effectiveSt.name : null,
                statusCategory: effectiveSt
                  ? effectiveSt.category
                  : rawSt?.category === "done"
                    ? "todo"
                    : null,
                taskKind: task.taskKind,
                progress: 0,
                startOffsetDays:
                  startOffset !== null &&
                  dueOffset !== null &&
                  startOffset > dueOffset
                    ? dueOffset
                    : startOffset,
                dueOffsetDays: dueOffset,
                subtasks: children.map((child) => ({
                  title: child.title,
                  description: child.description,
                  taskKind: child.taskKind,
                  dueOffsetDays: clampOffsetDays(child.dueOn, baseDate),
                })),
              });
            }
            if (serializedCount !== activeTasks.length) {
              return fail(400, "VALIDATION_ERROR", "error.validation");
            }
          }

          const built = validateProjectTemplatePayload({
            kind: "general",
            visibility: sourceProject.visibility,
            description: sourceProject.description,
            color: sourceProject.color,
            icon: sourceProject.icon,
            projectStatus: sourceProject.projectStatus,
            statuses: dedupedStatuses.map((s) => ({
              name: s.name,
              category: s.category,
            })),
            sections: dedupedSections.map((s) => ({ name: s.name })),
            tasks: taskSpecs,
          });
          if (!built.ok) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          normalizedPayload = built.value;
        }

        const created = await repos.projectTemplates.create({
          id: deps.idGenerator.next("ptm"),
          workspaceId,
          name,
          description,
          payloadJson: JSON.stringify(normalizedPayload!),
          createdByUserId: actor.userId,
          createdAt: nowIso,
        });

        await appendOutbox(repos, {
          workspaceId,
          projectId: null,
          eventType: "project_template.created",
          action: "project_template.create",
          outcome: "succeeded",
          actor,
          targetType: "project_template",
          targetId: created.id,
          reasonCode: null,
          payload: {
            templateId: created.id,
            name: created.name,
            sourceProjectId: input.sourceProjectId ?? null,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            template: toProjectTemplateDto(created),
          },
        };
      });
    },

    async updateProjectTemplate(
      actor: AuditActorContext,
      templateId: ProjectTemplateId,
      input: UpdateProjectTemplateRequest,
    ): Promise<WorkUseCaseResult<ProjectTemplateResponse>> {
      if (!isValidEntityId("ptm", templateId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        !isPlainObject(input) ||
        hasUnknownKeys(input, UPDATE_PROJECT_TEMPLATE_KEYS)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const expectedVersion = parseOptionalExpectedVersion(input.expectedVersion);
      if (!expectedVersion.ok) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.name === undefined &&
        input.description === undefined &&
        input.payload === undefined
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      let nextName: string | undefined;
      if (input.name !== undefined) {
        if (typeof input.name !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        nextName = input.name.trim();
        if (!nextName || nextName.length > MAX_TEMPLATE_NAME_LENGTH) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }
      let nextDescription: string | undefined;
      if (input.description !== undefined) {
        if (typeof input.description !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        nextDescription = input.description.trim();
        if (nextDescription.length > MAX_TEMPLATE_DESCRIPTION_LENGTH) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }
      let nextPayloadJson: string | undefined;
      if (input.payload !== undefined) {
        const parsed = validateProjectTemplatePayload(input.payload);
        if (!parsed.ok) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        nextPayloadJson = JSON.stringify(parsed.value);
      }

      return trackedUow.run(async (repos) => {
        const existing = await repos.projectTemplates.findByIdForUpdate(
          templateId,
        );
        if (!existing) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const wsMembership = actor.userId
          ? await repos.memberships.findByWorkspaceAndUser(
              existing.workspaceId,
              actor.userId,
            )
          : null;
        if (!wsMembership) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const isCreatorEditor =
          wsMembership.role !== "viewer" &&
          actor.userId !== null &&
          existing.createdByUserId === actor.userId;
        if (wsMembership.role !== "admin" && !isCreatorEditor) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (
          expectedVersion.value !== undefined &&
          existing.version !== expectedVersion.value
        ) {
          return fail(409, "VERSION_CONFLICT", "error.conflict", {
            currentVersion: existing.version,
          });
        }

        const nowIso = deps.clock.now().toISOString();
        const upd = await repos.projectTemplates.updateWithVersion({
          id: existing.id,
          expectedVersion: existing.version,
          ...(nextName !== undefined ? { name: nextName } : {}),
          ...(nextDescription !== undefined
            ? { description: nextDescription }
            : {}),
          ...(nextPayloadJson !== undefined
            ? { payloadJson: nextPayloadJson }
            : {}),
          updatedAt: nowIso,
        });
        if (!upd.ok) {
          return upd.reason === "NOT_FOUND"
            ? fail(404, "NOT_FOUND", "error.notFound")
            : fail(409, "VERSION_CONFLICT", "error.conflict", {
                currentVersion: upd.currentVersion,
              });
        }

        await appendOutbox(repos, {
          workspaceId: existing.workspaceId,
          projectId: null,
          eventType: "project_template.updated",
          action: "project_template.update",
          outcome: "succeeded",
          actor,
          targetType: "project_template",
          targetId: existing.id,
          reasonCode: null,
          payload: { templateId: existing.id, version: upd.record.version },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            template: toProjectTemplateDto(upd.record),
          },
        };
      });
    },

    async deleteProjectTemplate(
      actor: AuditActorContext,
      templateId: ProjectTemplateId,
      input?: { expectedVersion?: number },
    ): Promise<WorkUseCaseResult<DeleteProjectTemplateResponse>> {
      if (!isValidEntityId("ptm", templateId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        input !== undefined &&
        (!isPlainObject(input) || hasUnknownKeys(input, DELETE_TEMPLATE_KEYS))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const expectedVersion = parseOptionalExpectedVersion(input?.expectedVersion);
      if (!expectedVersion.ok) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      return trackedUow.run(async (repos) => {
        const existing = await repos.projectTemplates.findByIdForUpdate(
          templateId,
        );
        if (!existing) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const wsMembership = actor.userId
          ? await repos.memberships.findByWorkspaceAndUser(
              existing.workspaceId,
              actor.userId,
            )
          : null;
        if (!wsMembership) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const isCreatorEditor =
          wsMembership.role !== "viewer" &&
          actor.userId !== null &&
          existing.createdByUserId === actor.userId;
        if (wsMembership.role !== "admin" && !isCreatorEditor) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (
          expectedVersion.value !== undefined &&
          existing.version !== expectedVersion.value
        ) {
          return fail(409, "VERSION_CONFLICT", "error.conflict", {
            currentVersion: existing.version,
          });
        }

        const deleted = await repos.projectTemplates.deleteById(existing.id);
        await appendOutbox(repos, {
          workspaceId: existing.workspaceId,
          projectId: null,
          eventType: "project_template.deleted",
          action: "project_template.delete",
          outcome: "succeeded",
          actor,
          targetType: "project_template",
          targetId: existing.id,
          reasonCode: null,
          payload: { templateId: existing.id },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            deleted,
            templateId: existing.id,
          },
        };
      });
    },

    async applyProjectTemplate(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      templateId: ProjectTemplateId,
      input: ApplyProjectTemplateRequest,
    ): Promise<WorkUseCaseResult<ApplyProjectTemplateResponse>> {
      if (!isValidEntityId("wks", workspaceId)) {
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      if (!isValidEntityId("ptm", templateId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        !isPlainObject(input) ||
        hasUnknownKeys(input, APPLY_PROJECT_TEMPLATE_KEYS)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (!name || name.length > MAX_PROJECT_NAME_LENGTH) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (input.description !== undefined && typeof input.description !== "string") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.description !== undefined &&
        input.description.trim().length > MAX_PROJECT_DESCRIPTION_LENGTH
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.visibility !== undefined &&
        (typeof input.visibility !== "string" ||
          !isValidProjectVisibility(input.visibility))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      let overrideColor: ProjectColor | null | undefined;
      if (input.color !== undefined) {
        if (input.color === null || (input.color as string) === "") {
          overrideColor = null;
        } else if (!isProjectColor(input.color)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        } else {
          overrideColor = input.color;
        }
      }
      let overrideIcon: string | null | undefined;
      if (input.icon !== undefined) {
        if (input.icon === null) {
          overrideIcon = null;
        } else if (typeof input.icon !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        } else {
          const trimmedIcon = input.icon.trim();
          if (trimmedIcon === "") {
            overrideIcon = null;
          } else if (!isValidProjectIcon(trimmedIcon)) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          } else {
            overrideIcon = trimmedIcon;
          }
        }
      }
      let overrideStatus: ProjectHealthStatus | null | undefined;
      if (input.projectStatus !== undefined) {
        if (
          input.projectStatus === null ||
          (input.projectStatus as string) === ""
        ) {
          overrideStatus = null;
        } else if (!isProjectHealthStatus(input.projectStatus)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        } else {
          overrideStatus = input.projectStatus;
        }
      }

      const blocked = await checkAuditBackpressure<ApplyProjectTemplateResponse>(
        "project.template.apply",
      );
      if (blocked) return blocked;

      let didRebalance = false;

      for (let attempt = 0; attempt < MAX_IDEMPOTENCY_RACE_RETRIES + 2; attempt += 1) {
        try {
          return await runWorkTx(trackedUow, async (repos) => {
            const wsMembership = actor.userId
              ? await repos.memberships.findByWorkspaceAndUser(
                  workspaceId,
                  actor.userId,
                )
              : null;
            if (!wsMembership) {
              return fail(403, "FORBIDDEN", "error.forbidden");
            }
            if (wsMembership.role === "viewer") {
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
                payload: { name, templateId },
              });
              return fail(403, "FORBIDDEN", "error.forbidden");
            }

            const template = await repos.projectTemplates.findById(templateId);
            if (!template || template.workspaceId !== workspaceId) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            const baseDateRes = await resolveBaseIsoDateInTx(
              repos,
              workspaceId,
              input.baseDate,
            );
            if (!baseDateRes.ok) {
              return fail(400, "VALIDATION_ERROR", "error.validation");
            }
            const baseDate = baseDateRes.value;
            const payload = JSON.parse(
              template.payloadJson,
            ) as ProjectTemplatePayload;

            const nowIso = deps.clock.now().toISOString();
            const createdProject = await repos.projects.create({
              id: deps.idGenerator.next("prj"),
              workspaceId,
              kind: "general",
              visibility: input.visibility ?? payload.visibility,
              name,
              description:
                input.description !== undefined
                  ? input.description.trim()
                  : payload.description,
              color:
                overrideColor !== undefined ? overrideColor : payload.color,
              icon: overrideIcon !== undefined ? overrideIcon : payload.icon,
              projectStatus:
                overrideStatus !== undefined
                  ? overrideStatus
                  : payload.projectStatus,
              createdAt: nowIso,
            });

            await repos.projects.upsertMembership({
              id: deps.idGenerator.next("mbr"),
              projectId: createdProject.id,
              userId: actor.userId!,
              role: "admin",
              createdAt: nowIso,
            });

            const statusSpecs =
              payload.statuses.length > 0
                ? payload.statuses
                : [
                    { name: "To Do", category: "todo" as const },
                    { name: "In Progress", category: "in_progress" as const },
                    { name: "Done", category: "done" as const },
                  ];
            const createdStatuses: ProjectStatusRecord[] = [];
            for (let i = 0; i < statusSpecs.length; i += 1) {
              const spec = statusSpecs[i]!;
              createdStatuses.push(
                await repos.statuses.create({
                  id: deps.idGenerator.next("sts"),
                  workspaceId,
                  projectId: createdProject.id,
                  name: spec.name,
                  category: spec.category,
                  position: i,
                  createdAt: nowIso,
                }),
              );
            }

            const statusByLowerName = new Map(
              createdStatuses.map((s) => [s.name.toLowerCase(), s]),
            );

            const sectionIdByLowerName = new Map<string, string>();
            if (payload.sections.length > 0) {
              const sortOrders = generateInitialSortOrders(
                payload.sections.length,
              );
              for (let i = 0; i < payload.sections.length; i += 1) {
                const secSpec = payload.sections[i]!;
                const createdSec = await repos.sections.create({
                  id: deps.idGenerator.next("sec"),
                  workspaceId,
                  projectId: createdProject.id,
                  name: secSpec.name,
                  sortOrder: sortOrders[i]!,
                  createdBy: actor.userId,
                  createdAt: nowIso,
                });
                sectionIdByLowerName.set(
                  secSpec.name.toLowerCase(),
                  createdSec.id,
                );
              }
            }

            await appendOutbox(repos, {
              workspaceId,
              projectId: createdProject.id,
              eventType: "project.created",
              action: "project.create",
              outcome: "succeeded",
              actor,
              targetType: "project",
              targetId: createdProject.id,
              reasonCode: null,
              payload: {
                name: createdProject.name,
                kind: createdProject.kind,
                visibility: createdProject.visibility,
                templateId: template.id,
              },
            });

            let createdTaskCount = 0;
            if (payload.tasks.length > 0) {
              const destTaskWriteAuthz = await evaluateProjectAuthz(
                repos,
                actor,
                createdProject,
                {
                  resourceType: "task",
                  resourceId: createdProject.id,
                  resourceVersion: createdProject.version,
                  action: "write",
                  legacyAllowed: true,
                },
              );
              if (!destTaskWriteAuthz.allowed) {
                throw new RollbackWorkResultError(
                  fail(403, "FORBIDDEN", "error.forbidden"),
                );
              }
            }
            for (const taskSpec of payload.tasks) {
              let mappedStatusId: StatusId | null = null;
              if (taskSpec.statusName) {
                const byName = statusByLowerName.get(
                  taskSpec.statusName.toLowerCase(),
                );
                if (byName) mappedStatusId = byName.id;
              }
              if (!mappedStatusId && taskSpec.statusCategory) {
                const byCat = createdStatuses.find(
                  (s) => s.category === taskSpec.statusCategory,
                );
                if (byCat) mappedStatusId = byCat.id;
              }
              if (!mappedStatusId) {
                mappedStatusId = createdStatuses[0]?.id ?? null;
              }
              const mappedSectionId = taskSpec.sectionName
                ? (sectionIdByLowerName.get(
                    taskSpec.sectionName.toLowerCase(),
                  ) ?? null)
                : null;
              const startOn =
                taskSpec.startOffsetDays !== null
                  ? addDaysToIsoDate(baseDate, taskSpec.startOffsetDays)
                  : null;
              const dueOn =
                taskSpec.dueOffsetDays !== null
                  ? addDaysToIsoDate(baseDate, taskSpec.dueOffsetDays)
                  : null;

              const rootRes = await createTaskInTx(
                repos,
                actor,
                { kind: "projectId", projectId: createdProject.id },
                {
                  title: taskSpec.title,
                  description: taskSpec.description,
                  statusId: mappedStatusId,
                  sectionId: mappedSectionId as never,
                  taskKind: taskSpec.taskKind,
                  progress: taskSpec.progress,
                  startOn,
                  dueOn,
                },
                { didRebalance, skipRequiredCustomFields: true },
              );
              if (!rootRes.ok) {
                throw new RollbackWorkResultError(rootRes);
              }
              createdTaskCount += 1;

              for (const subSpec of taskSpec.subtasks) {
                const subDueOn =
                  subSpec.dueOffsetDays !== null
                    ? addDaysToIsoDate(baseDate, subSpec.dueOffsetDays)
                    : null;
                const subRes = await createTaskInTx(
                  repos,
                  actor,
                  { kind: "projectId", projectId: createdProject.id },
                  {
                    parentTaskId: rootRes.data.task.id,
                    inheritParentProject: true,
                    title: subSpec.title,
                    description: subSpec.description,
                    taskKind: subSpec.taskKind,
                    dueOn: subDueOn,
                  },
                  { didRebalance, skipRequiredCustomFields: true },
                );
                if (!subRes.ok) {
                  throw new RollbackWorkResultError(subRes);
                }
                createdTaskCount += 1;
              }
            }

            await appendOutbox(repos, {
              workspaceId,
              projectId: createdProject.id,
              eventType: "project_template.applied",
              action: "project_template.apply",
              outcome: "succeeded",
              actor,
              targetType: "project_template",
              targetId: template.id,
              reasonCode: null,
              payload: {
                templateId: template.id,
                projectId: createdProject.id,
                createdSectionCount: payload.sections.length,
                createdTaskCount,
              },
            });

            const ns = await repos.issueKeys.findNamespaceByProjectId(
              createdProject.id,
            );
            const prefixes = ns
              ? await repos.issueKeys.listPrefixesByNamespace(ns.id)
              : [];

            return {
              ok: true,
              data: {
                contractVersion: CONTRACT_VERSION,
                project: toProjectDto(
                  createdProject,
                  createdStatuses,
                  ns ? toDevProjectSettingsDto(ns, prefixes) : null,
                  "admin",
                ),
                createdSectionCount: payload.sections.length,
                createdTaskCount,
              },
            };
          });
        } catch (error) {
          if (error instanceof RebalanceRequiredRetryError) {
            didRebalance = true;
            await rebalanceSiblingsInOwnTx(error.projectId, error.parentTaskId);
            continue;
          }
          throw error;
        }
      }

      throw new Error("Project template apply retry budget exceeded");
    },
  };
}
