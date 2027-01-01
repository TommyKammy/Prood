import {
  CONTRACT_VERSION,
  type CreateScheduledJobRequest,
  type ScheduledJobConfigDto,
  type ScheduledJobDto,
  type ScheduledJobListResponse,
  type ScheduledJobResponse,
  type ScheduledJobRunDto,
  type ScheduledJobRunListResponse,
  type UpdateScheduledJobRequest,
} from "@prood/contracts";
import {
  canManageProject,
  canReadProject,
  canWriteProjectTasks,
  computeLatestCronFireAt,
  computeNextCronFireAt,
  dayNumberToIsoDate,
  DEFAULT_WORKSPACE_TIMEZONE,
  evaluateDueReminderTriggers,
  formatIssueKey,
  formatUtcMinuteSlot,
  getZonedDateTimeParts,
  isoDateToDayNumber,
  isValidEntityId,
  parseCronExpression,
  type AuditActorContext,
  type DueReminderTriggerKind,
  type ProjectId,
  type ScheduledJobId,
  type ScheduledJobKind,
  type ScheduleMisfirePolicy,
  type StatusId,
  type TaskPublicId,
  type UserId,
} from "@prood/domain";
import { extractAndValidateMarkdownImageRefsInTx } from "../attachments.js";
import type {
  ProjectRecord,
  ScheduledJobRecord,
  ScheduledJobRunRecord,
  TransactionRepositories,
} from "../persistence.js";

function isUniqueViolationError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return (
    code === "UNIQUE_VIOLATION" ||
    code === "23505" ||
    code === "SQLITE_CONSTRAINT_UNIQUE"
  );
}
import {
  resolveActorProjectRole,
  resolveTaskEffectiveProject,
} from "../work-helpers.js";
import type { IssueKeyHelpers } from "./issue-keys-use-cases.js";
import { enqueueEmailNotificationInTx } from "./notification-use-cases.js";
import {
  autoFollowInTx,
  notifyTaskRecipientsInTx,
} from "./task-followers-use-cases.js";
import {
  fail,
  isPlainObject,
  RebalanceRequiredRetryError,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";

const VALID_KINDS = new Set<ScheduledJobKind>([
  "cron_rule",
  "due_reminder",
  "stalled_task",
  "recurring_task",
]);
const VALID_MISFIRE_POLICIES = new Set<ScheduleMisfirePolicy>([
  "fire_once",
  "skip",
]);
const VALID_DUE_TRIGGER_KINDS = new Set<DueReminderTriggerKind>([
  "due_before_1h",
  "due_today",
  "due_overdue",
]);
const RULE_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

const DEFAULT_CRON_BY_KIND: Partial<Record<ScheduledJobKind, string>> = {
  due_reminder: "* * * * *",
  stalled_task: "0 * * * *",
};

const DUE_TRIGGER_EVENT_MAP: Readonly<Record<DueReminderTriggerKind, string>> = {
  due_before_1h: "task.due.before_1h",
  due_today: "task.due.today",
  due_overdue: "task.due.overdue",
};

class ScheduledJobLeaseLostError extends Error {
  constructor() {
    super("Scheduled job lease or version was lost before commit");
  }
}

async function finishLeaseOrThrow(
  repos: TransactionRepositories,
  input: {
    id: ScheduledJobId;
    leaseToken: string;
    expectedVersion: number;
    nextRunAt: string | null;
    lastRunAt: string;
    updatedAt: string;
  },
): Promise<void> {
  const updated = await repos.schedules.finishJobLease(input);
  if (!updated) {
    throw new ScheduledJobLeaseLostError();
  }
}

function toScheduledJobDto(record: ScheduledJobRecord): ScheduledJobDto {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    name: record.name,
    kind: record.kind,
    enabled: record.enabled,
    cronExpr: record.cronExpr,
    misfirePolicy: record.misfirePolicy,
    config: JSON.parse(record.configJson) as ScheduledJobConfigDto,
    actorUserId: record.actorUserId,
    nextRunAt: record.nextRunAt,
    lastRunAt: record.lastRunAt,
    version: record.version,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function toScheduledJobRunDto(record: ScheduledJobRunRecord): ScheduledJobRunDto {
  return {
    id: record.id,
    jobId: record.jobId,
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    slotKey: record.slotKey,
    scheduledFor: record.scheduledFor,
    status: record.status,
    workerId: record.workerId,
    result: JSON.parse(record.resultJson) as Record<string, unknown>,
    startedAt: record.startedAt,
    finishedAt: record.finishedAt,
  };
}

async function parseAndValidateConfig(
  repos: TransactionRepositories,
  project: ProjectRecord,
  kind: ScheduledJobKind,
  rawConfig: unknown,
): Promise<ScheduledJobConfigDto | null> {
  if (!isPlainObject(rawConfig)) {
    return null;
  }
  if (kind === "cron_rule") {
    const allowedKeys = new Set(["kind", "ruleId", "targetTaskId", "eventLabel"]);
    if (Object.keys(rawConfig).some((k) => !allowedKeys.has(k))) return null;
    let ruleId: string | undefined;
    if (rawConfig.ruleId !== undefined) {
      if (typeof rawConfig.ruleId !== "string" || !RULE_ID_PATTERN.test(rawConfig.ruleId)) {
        return null;
      }
      ruleId = rawConfig.ruleId;
    }
    let targetTaskId: TaskPublicId | null | undefined;
    if (rawConfig.targetTaskId !== undefined) {
      if (rawConfig.targetTaskId !== null) {
        if (
          typeof rawConfig.targetTaskId !== "string" ||
          !isValidEntityId("tsk", rawConfig.targetTaskId)
        ) {
          return null;
        }
        const task = await repos.tasks.findById(rawConfig.targetTaskId, true);
        const resolved = task && (await resolveTaskEffectiveProject(repos, task));
        if (!task || !resolved || resolved.project.id !== project.id) {
          return null;
        }
        targetTaskId = task.id;
      } else {
        targetTaskId = null;
      }
    }
    let eventLabel: string | undefined;
    if (rawConfig.eventLabel !== undefined) {
      if (typeof rawConfig.eventLabel !== "string") return null;
      const trimmed = rawConfig.eventLabel.trim();
      if (!trimmed || trimmed.length > 120) return null;
      eventLabel = trimmed;
    }
    return {
      kind: "cron_rule",
      ...(ruleId !== undefined ? { ruleId } : {}),
      ...(targetTaskId !== undefined ? { targetTaskId } : {}),
      ...(eventLabel !== undefined ? { eventLabel } : {}),
    };
  }

  if (kind === "due_reminder") {
    const allowedKeys = new Set(["kind", "triggerKinds", "cutoffHour", "notifyHour"]);
    if (Object.keys(rawConfig).some((k) => !allowedKeys.has(k))) return null;
    if (!Array.isArray(rawConfig.triggerKinds) || rawConfig.triggerKinds.length === 0) {
      return null;
    }
    const triggerKinds: DueReminderTriggerKind[] = [];
    for (const item of rawConfig.triggerKinds) {
      if (
        typeof item !== "string" ||
        !VALID_DUE_TRIGGER_KINDS.has(item as DueReminderTriggerKind)
      ) {
        return null;
      }
      if (!triggerKinds.includes(item as DueReminderTriggerKind)) {
        triggerKinds.push(item as DueReminderTriggerKind);
      }
    }
    let cutoffHour: number | undefined;
    if (rawConfig.cutoffHour !== undefined) {
      if (
        typeof rawConfig.cutoffHour !== "number" ||
        !Number.isInteger(rawConfig.cutoffHour) ||
        rawConfig.cutoffHour < 1 ||
        rawConfig.cutoffHour > 24
      ) {
        return null;
      }
      cutoffHour = rawConfig.cutoffHour;
    }
    let notifyHour: number | undefined;
    if (rawConfig.notifyHour !== undefined) {
      if (
        typeof rawConfig.notifyHour !== "number" ||
        !Number.isInteger(rawConfig.notifyHour) ||
        rawConfig.notifyHour < 0 ||
        rawConfig.notifyHour > 23
      ) {
        return null;
      }
      notifyHour = rawConfig.notifyHour;
    }
    const effectiveCutoffHour = cutoffHour ?? 24;
    if (notifyHour !== undefined && notifyHour >= effectiveCutoffHour) {
      return null;
    }
    return {
      kind: "due_reminder",
      triggerKinds,
      ...(cutoffHour !== undefined ? { cutoffHour } : {}),
      ...(notifyHour !== undefined ? { notifyHour } : {}),
    };
  }

  if (kind === "stalled_task") {
    const allowedKeys = new Set(["kind", "inactiveDays", "statusIds"]);
    if (Object.keys(rawConfig).some((k) => !allowedKeys.has(k))) return null;
    if (
      typeof rawConfig.inactiveDays !== "number" ||
      !Number.isInteger(rawConfig.inactiveDays) ||
      rawConfig.inactiveDays < 1 ||
      rawConfig.inactiveDays > 365
    ) {
      return null;
    }
    let statusIds: StatusId[] | undefined;
    if (rawConfig.statusIds !== undefined) {
      if (!Array.isArray(rawConfig.statusIds) || rawConfig.statusIds.length > 50) {
        return null;
      }
      statusIds = [];
      for (const rawId of rawConfig.statusIds) {
        if (typeof rawId !== "string" || !isValidEntityId("sts", rawId)) {
          return null;
        }
        const status = await repos.statuses.findById(rawId);
        if (!status || status.projectId !== project.id) {
          return null;
        }
        if (!statusIds.includes(rawId)) {
          statusIds.push(rawId);
        }
      }
    }
    return {
      kind: "stalled_task",
      inactiveDays: rawConfig.inactiveDays,
      ...(statusIds && statusIds.length > 0 ? { statusIds } : {}),
    };
  }

  if (kind === "recurring_task") {
    const allowedKeys = new Set([
      "kind",
      "title",
      "description",
      "statusId",
      "assigneeId",
      "dueOffsetDays",
    ]);
    if (Object.keys(rawConfig).some((k) => !allowedKeys.has(k))) return null;
    if (typeof rawConfig.title !== "string") return null;
    const title = rawConfig.title.trim();
    if (!title || title.length > 240) return null;

    let description: string | undefined;
    if (rawConfig.description !== undefined) {
      if (typeof rawConfig.description !== "string" || rawConfig.description.length > 4000) {
        return null;
      }
      description = rawConfig.description;
    }
    let statusId: StatusId | null | undefined;
    if (rawConfig.statusId !== undefined) {
      if (rawConfig.statusId !== null) {
        if (
          typeof rawConfig.statusId !== "string" ||
          !isValidEntityId("sts", rawConfig.statusId)
        ) {
          return null;
        }
        const st = await repos.statuses.findById(rawConfig.statusId);
        if (!st || st.projectId !== project.id) return null;
        statusId = st.id;
      } else {
        statusId = null;
      }
    }
    let assigneeId: UserId | null | undefined;
    if (rawConfig.assigneeId !== undefined) {
      if (rawConfig.assigneeId !== null) {
        if (
          typeof rawConfig.assigneeId !== "string" ||
          !isValidEntityId("usr", rawConfig.assigneeId)
        ) {
          return null;
        }
        const assigneeRole = await resolveActorProjectRole(
          repos,
          rawConfig.assigneeId,
          project,
        );
        if (!canReadProject(assigneeRole)) return null;
        assigneeId = rawConfig.assigneeId;
      } else {
        assigneeId = null;
      }
    }
    let dueOffsetDays: number | null | undefined;
    if (rawConfig.dueOffsetDays !== undefined) {
      if (rawConfig.dueOffsetDays !== null) {
        if (
          typeof rawConfig.dueOffsetDays !== "number" ||
          !Number.isInteger(rawConfig.dueOffsetDays) ||
          rawConfig.dueOffsetDays < 0 ||
          rawConfig.dueOffsetDays > 365
        ) {
          return null;
        }
        dueOffsetDays = rawConfig.dueOffsetDays;
      } else {
        dueOffsetDays = null;
      }
    }
    return {
      kind: "recurring_task",
      title,
      ...(description !== undefined ? { description } : {}),
      ...(statusId !== undefined ? { statusId } : {}),
      ...(assigneeId !== undefined ? { assigneeId } : {}),
      ...(dueOffsetDays !== undefined ? { dueOffsetDays } : {}),
    };
  }

  return null;
}

export interface RunDueScheduledJobInput {
  workerId: string;
  leaseMs?: number;
}

export interface RunDueScheduledJobResult {
  claimed: boolean;
  jobId?: ScheduledJobId;
  status?: "succeeded" | "skipped" | "denied" | "lease_lost" | "failed";
  emittedCount?: number;
}

export function createScheduleUseCases(
  runtime: WorkRuntime,
  issueKeys: IssueKeyHelpers,
) {
  const {
    deps,
    trackedUow,
    appendOutbox,
    collectProjectTasksInTx,
    rebalanceSiblingsInOwnTx,
    evaluateProjectAuthz,
    checkAuditBackpressure,
  } = runtime;

  // Only the project is resolved at this point. Never log an unchecked job ID or config.
  async function recordScheduleDenial(
    repos: TransactionRepositories, actor: AuditActorContext, project: ProjectRecord,
    action: "schedule.create" | "schedule.update" | "schedule.delete", dualDenied: boolean,
  ) {
    await appendOutbox(repos, {
      workspaceId: project.workspaceId, projectId: project.id,
      eventType: "schedule.job.denied", action, actor, outcome: "denied",
      targetType: "project", targetId: project.id,
      reasonCode: dualDenied ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN", payload: {},
    });
  }

  async function resolveWorkspaceTimezoneInTx(
    repos: TransactionRepositories,
    workspaceId: ProjectRecord["workspaceId"],
  ): Promise<string> {
    const settings = await repos.workspaceSettings.findByWorkspaceId(workspaceId);
    return settings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE;
  }

  return {
    async listScheduledJobs(
      actor: AuditActorContext,
      projectId: ProjectId,
    ): Promise<WorkUseCaseResult<ScheduledJobListResponse>> {
      const runRead = trackedUow.runReadOnly ?? trackedUow.run;
      return runRead(async (repos) => {
        const project = await repos.projects.findById(projectId);
        if (!project) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const role = await resolveActorProjectRole(repos, actor.userId, project);
        const readAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "read",
          legacyAllowed: canReadProject(role),
          entryPoint: "list",
        });
        if (!readAuthz.allowed) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const jobs = await repos.schedules.listByProject(projectId);
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            jobs: jobs.map(toScheduledJobDto),
          },
        };
      });
    },

    async createScheduledJob(
      actor: AuditActorContext,
      projectId: ProjectId,
      input: CreateScheduledJobRequest,
    ): Promise<WorkUseCaseResult<ScheduledJobResponse>> {
      if (
        !isPlainObject(input) ||
        typeof input.name !== "string" ||
        typeof input.kind !== "string" ||
        !VALID_KINDS.has(input.kind as ScheduledJobKind)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const trimmedName = input.name.trim();
      if (!trimmedName || trimmedName.length > 120) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const kind = input.kind as ScheduledJobKind;
      const enabled = input.enabled !== undefined ? Boolean(input.enabled) : true;
      const misfirePolicy: ScheduleMisfirePolicy =
        input.misfirePolicy !== undefined
          ? input.misfirePolicy
          : "fire_once";
      if (!VALID_MISFIRE_POLICIES.has(misfirePolicy)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      const rawCron =
        input.cronExpr !== undefined
          ? input.cronExpr
          : DEFAULT_CRON_BY_KIND[kind];
      const parsedCron =
        typeof rawCron === "string" ? parseCronExpression(rawCron) : null;
      if (!parsedCron) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const blocked = await checkAuditBackpressure<ScheduledJobResponse>(
        "schedule.job.create",
      );
      if (blocked) return blocked;

      return trackedUow.run(async (repos) => {
        const project = await repos.projects.findById(projectId);
        if (!project) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const role = await resolveActorProjectRole(repos, actor.userId, project);
        const readAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "read",
          legacyAllowed: canReadProject(role),
        });
        if (!readAuthz.allowed) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const adminAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "admin",
          legacyAllowed: Boolean(actor.userId && canManageProject(role)),
        });
        if (!actor.userId || !adminAuthz.allowed) {
          await recordScheduleDenial(repos, actor, project, "schedule.create", adminAuthz.deniedByDualEnforcement);
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const lockedProject = await repos.projects.findByIdForUpdate(projectId);
        if (!lockedProject) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const existingJobs = await repos.schedules.listByProject(projectId);
        if (existingJobs.length >= 50) {
          return fail(409, "CONFLICT", "error.conflict");
        }
        const existing = await repos.schedules.findByProjectAndName(
          projectId,
          trimmedName,
        );
        if (existing) {
          return fail(409, "CONFLICT", "error.conflict");
        }

        const config = await parseAndValidateConfig(
          repos,
          project,
          kind,
          input.config,
        );
        if (!config) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (config.kind === "recurring_task" && config.description) {
          const mediaViolation = await extractAndValidateMarkdownImageRefsInTx(
            repos,
            actor,
            project.workspaceId,
            "",
            config.description,
            deps.authzEvaluator,
          );
          if (mediaViolation) {
            return fail(422, "INVALID_MEDIA_REFERENCE", "error.invalidMediaReference", {
              details: { reason: mediaViolation },
            });
          }
        }

        const now = deps.clock.now();
        const nowIso = now.toISOString();
        const timeZone = await resolveWorkspaceTimezoneInTx(
          repos,
          project.workspaceId,
        );
        const computedNextRun = computeNextCronFireAt(
          parsedCron.raw,
          now,
          timeZone,
        );
        if (!computedNextRun) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const nextRunDate = enabled ? computedNextRun : null;

        let created: ScheduledJobRecord;
        try {
          created = await repos.schedules.create({
            id: deps.idGenerator.next("sch"),
            workspaceId: project.workspaceId,
            projectId: project.id,
            name: trimmedName,
            kind,
            enabled,
            cronExpr: parsedCron.raw,
            misfirePolicy,
            configJson: JSON.stringify(config),
            actorUserId: actor.userId,
            nextRunAt: nextRunDate ? nextRunDate.toISOString() : null,
            createdAt: nowIso,
          });
        } catch (error) {
          if (isUniqueViolationError(error)) {
            return fail(409, "CONFLICT", "error.conflict");
          }
          throw error;
        }

        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "schedule.job.created",
          action: "schedule.create",
          outcome: "succeeded",
          actor,
          targetType: "scheduled_job",
          targetId: created.id,
          reasonCode: null,
          payload: {
            jobId: created.id,
            name: created.name,
            kind: created.kind,
            cronExpr: created.cronExpr,
            enabled: created.enabled,
            nextRunAt: created.nextRunAt,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            job: toScheduledJobDto(created),
          },
        };
      });
    },

    async updateScheduledJob(
      actor: AuditActorContext,
      projectId: ProjectId,
      jobId: ScheduledJobId,
      input: UpdateScheduledJobRequest,
    ): Promise<WorkUseCaseResult<ScheduledJobResponse>> {
      if (
        !isPlainObject(input) ||
        typeof input.expectedVersion !== "number" ||
        !Number.isSafeInteger(input.expectedVersion) ||
        input.expectedVersion < 1
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const blocked = await checkAuditBackpressure<ScheduledJobResponse>(
        "schedule.job.update",
      );
      if (blocked) return blocked;

      return trackedUow.run(async (repos) => {
        const project = await repos.projects.findById(projectId);
        if (!project) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const role = await resolveActorProjectRole(repos, actor.userId, project);
        const readAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "read",
          legacyAllowed: canReadProject(role),
        });
        if (!readAuthz.allowed) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const adminAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "admin",
          legacyAllowed: Boolean(actor.userId && canManageProject(role)),
        });
        if (!actor.userId || !adminAuthz.allowed) {
          await recordScheduleDenial(repos, actor, project, "schedule.update", adminAuthz.deniedByDualEnforcement);
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const existing = await repos.schedules.findById(jobId);
        if (!existing || existing.projectId !== projectId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        let nextName = existing.name;
        if (input.name !== undefined) {
          if (typeof input.name !== "string") {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          const trimmed = input.name.trim();
          if (!trimmed || trimmed.length > 120) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          if (trimmed !== existing.name) {
            const dup = await repos.schedules.findByProjectAndName(
              projectId,
              trimmed,
            );
            if (dup && dup.id !== existing.id) {
              return fail(409, "CONFLICT", "error.conflict");
            }
          }
          nextName = trimmed;
        }

        const nextEnabled =
          input.enabled !== undefined ? Boolean(input.enabled) : existing.enabled;

        let nextCronExpr = existing.cronExpr;
        if (input.cronExpr !== undefined) {
          const parsed =
            typeof input.cronExpr === "string"
              ? parseCronExpression(input.cronExpr)
              : null;
          if (!parsed) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          nextCronExpr = parsed.raw;
        }

        let nextMisfire = existing.misfirePolicy;
        if (input.misfirePolicy !== undefined) {
          if (!VALID_MISFIRE_POLICIES.has(input.misfirePolicy)) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          nextMisfire = input.misfirePolicy;
        }

        let nextConfigJson = existing.configJson;
        if (input.config !== undefined) {
          const validatedConfig = await parseAndValidateConfig(
            repos,
            project,
            existing.kind,
            input.config,
          );
          if (!validatedConfig) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          if (
            validatedConfig.kind === "recurring_task" &&
            validatedConfig.description
          ) {
            let prevDescription = "";
            try {
              const prevParsed = JSON.parse(existing.configJson) as {
                description?: unknown;
              };
              if (typeof prevParsed.description === "string") {
                prevDescription = prevParsed.description;
              }
            } catch {
              prevDescription = "";
            }
            const mediaViolation = await extractAndValidateMarkdownImageRefsInTx(
              repos,
              actor,
              project.workspaceId,
              prevDescription,
              validatedConfig.description,
              deps.authzEvaluator,
            );
            if (mediaViolation) {
              return fail(422, "INVALID_MEDIA_REFERENCE", "error.invalidMediaReference", {
                details: { reason: mediaViolation },
              });
            }
          }
          nextConfigJson = JSON.stringify(validatedConfig);
        }

        const now = deps.clock.now();
        const nowIso = now.toISOString();
        let nextRunAt = existing.nextRunAt;
        if (!nextEnabled) {
          nextRunAt = null;
        } else if (
          !existing.enabled ||
          nextCronExpr !== existing.cronExpr ||
          existing.nextRunAt === null
        ) {
          const tz = await resolveWorkspaceTimezoneInTx(repos, project.workspaceId);
          const computed = computeNextCronFireAt(nextCronExpr, now, tz);
          if (!computed) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          nextRunAt = computed.toISOString();
        }

        let updated: Awaited<ReturnType<typeof repos.schedules.updateWithVersion>>;
        try {
          updated = await repos.schedules.updateWithVersion({
            id: existing.id,
            expectedVersion: input.expectedVersion,
            name: nextName,
            enabled: nextEnabled,
            cronExpr: nextCronExpr,
            misfirePolicy: nextMisfire,
            configJson: nextConfigJson,
            actorUserId: actor.userId,
            nextRunAt,
            updatedAt: nowIso,
          });
        } catch (error) {
          if (isUniqueViolationError(error)) {
            return fail(409, "CONFLICT", "error.conflict");
          }
          throw error;
        }
        if (!updated.ok) {
          if (updated.reason === "VERSION_CONFLICT") {
            return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
              currentVersion: updated.currentVersion,
            });
          }
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "schedule.job.updated",
          action: "schedule.update",
          outcome: "succeeded",
          actor,
          targetType: "scheduled_job",
          targetId: updated.record.id,
          reasonCode: null,
          payload: {
            jobId: updated.record.id,
            name: updated.record.name,
            enabled: updated.record.enabled,
            cronExpr: updated.record.cronExpr,
            actorUserId: updated.record.actorUserId,
            nextRunAt: updated.record.nextRunAt,
            version: updated.record.version,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            job: toScheduledJobDto(updated.record),
          },
        };
      });
    },

    async deleteScheduledJob(
      actor: AuditActorContext,
      projectId: ProjectId,
      jobId: ScheduledJobId,
      expectedVersion: number,
    ): Promise<WorkUseCaseResult<{ deleted: true }>> {
      const blocked = await checkAuditBackpressure<{ deleted: true }>(
        "schedule.job.delete",
      );
      if (blocked) return blocked;
      return trackedUow.run(async (repos) => {
        const project = await repos.projects.findById(projectId);
        if (!project) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const role = await resolveActorProjectRole(repos, actor.userId, project);
        const readAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "read",
          legacyAllowed: canReadProject(role),
        });
        if (!readAuthz.allowed) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const adminAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "admin",
          legacyAllowed: Boolean(actor.userId && canManageProject(role)),
        });
        if (!actor.userId || !adminAuthz.allowed) {
          await recordScheduleDenial(repos, actor, project, "schedule.delete", adminAuthz.deniedByDualEnforcement);
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const existing = await repos.schedules.findById(jobId);
        if (!existing || existing.projectId !== projectId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (existing.version !== expectedVersion || !(await repos.schedules.deleteById(jobId, expectedVersion))) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict");
        }
        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "schedule.job.deleted",
          action: "schedule.delete",
          outcome: "succeeded",
          actor,
          targetType: "scheduled_job",
          targetId: jobId,
          reasonCode: null,
          payload: { jobId, name: existing.name },
        });
        return { ok: true, data: { deleted: true } };
      });
    },

    async listScheduledJobRuns(
      actor: AuditActorContext,
      projectId: ProjectId,
      jobId: ScheduledJobId,
      limit = 50,
    ): Promise<WorkUseCaseResult<ScheduledJobRunListResponse>> {
      const runRead = trackedUow.runReadOnly ?? trackedUow.run;
      return runRead(async (repos) => {
        const project = await repos.projects.findById(projectId);
        if (!project) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const role = await resolveActorProjectRole(repos, actor.userId, project);
        const readAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "read",
          legacyAllowed: canReadProject(role),
          entryPoint: "list",
        });
        if (!readAuthz.allowed) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const job = await repos.schedules.findById(jobId);
        if (!job || job.projectId !== projectId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const runs = await repos.schedules.listRunsByJob(jobId, limit);
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            runs: runs.map(toScheduledJobRunDto),
          },
        };
      });
    },

    /**
     * Claims and atomically executes at most one due scheduled job.
     * Safe for concurrent multi-worker execution on PostgreSQL (`FOR UPDATE SKIP LOCKED`)
     * and embedded single-process execution on SQLite (`BEGIN IMMEDIATE`), with hard
     * `UNIQUE (job_id, slot_key)` slot idempotency across misfire recoveries and lease expiries.
     */
    async runDueScheduledJobOnce(
      input: RunDueScheduledJobInput,
    ): Promise<RunDueScheduledJobResult> {
      const leaseMs = input.leaseMs ?? 30_000;
      const claimNow = deps.clock.now();
      const claimNowIso = claimNow.toISOString();
      const leaseToken = deps.idGenerator.next("out");
      const leaseExpiresAt = new Date(claimNow.getTime() + leaseMs).toISOString();

      const claimed = await trackedUow.run((repos) =>
        repos.schedules.claimNextDueJob({
          workerId: input.workerId,
          leaseToken,
          nowIso: claimNowIso,
          leaseExpiresAt,
        }),
      );
      if (!claimed) {
        return { claimed: false };
      }

      try {
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            return await trackedUow.run<RunDueScheduledJobResult>(async (repos) => {
              const job = await repos.schedules.findByIdForUpdate(claimed.id);
              if (
                !job ||
                !job.enabled ||
                job.leaseToken !== leaseToken ||
                job.version !== claimed.version
              ) {
                return { claimed: true, jobId: claimed.id, status: "lease_lost" };
              }
              const project = await repos.projects.findById(job.projectId);
              if (!project || project.workspaceId !== job.workspaceId) {
                await finishLeaseOrThrow(repos, {
                  id: job.id,
                  leaseToken,
                  expectedVersion: job.version,
                  nextRunAt: null,
                  lastRunAt: claimNowIso,
                  updatedAt: claimNowIso,
                });
                return { claimed: true, jobId: job.id, status: "skipped", emittedCount: 0 };
              }

              const now = deps.clock.now();
              const nowIso = now.toISOString();
              const timeZone = await resolveWorkspaceTimezoneInTx(
                repos,
                job.workspaceId,
              );
              const scheduledAt = job.nextRunAt ? new Date(job.nextRunAt) : now;
              const nextRunDate = computeNextCronFireAt(job.cronExpr, now, timeZone);
              const nextRunAtIso = nextRunDate ? nextRunDate.toISOString() : null;

              const isDelayedFromOriginal =
                now.getTime() - scheduledAt.getTime() >= 60_000;
              const latestMissed = isDelayedFromOriginal
                ? computeLatestCronFireAt(job.cronExpr, now, scheduledAt, timeZone)
                : null;
              const effectiveSlotDate = latestMissed ?? scheduledAt;
              // For `misfirePolicy === "skip"`, only skip when the latest slot
              // itself is stale (>= 60s old). If recovery lands within the
              // current on-time slot's 60s grace window, execute that slot.
              const isEffectiveSlotStale =
                now.getTime() - effectiveSlotDate.getTime() >= 60_000;

              // Misfire policy: skip missed slots and advance cleanly to next future occurrence
              if (isEffectiveSlotStale && job.misfirePolicy === "skip") {
                const skipSlotKey = `skip:${formatUtcMinuteSlot(effectiveSlotDate)}`;
                const insertedSkip = await repos.schedules.insertRunSlotIfAbsent({
                  id: deps.idGenerator.next("sjr"),
                  jobId: job.id,
                  workspaceId: job.workspaceId,
                  projectId: job.projectId,
                  slotKey: skipSlotKey,
                  scheduledFor: effectiveSlotDate.toISOString(),
                  status: "skipped",
                  workerId: input.workerId,
                  resultJson: JSON.stringify({
                    misfire: "skip",
                    originalNextRunAt: job.nextRunAt,
                    recoveredAt: nowIso,
                  }),
                  startedAt: nowIso,
                  finishedAt: nowIso,
                });
                if (insertedSkip) {
                  await appendOutbox(repos, {
                    workspaceId: job.workspaceId,
                    projectId: job.projectId,
                    eventType: "schedule.job.skipped",
                    action: "schedule.execute",
                    outcome: "succeeded",
                    actor: {
                      userId: job.actorUserId,
                      actorType: "user",
                      channel: "system",
                    },
                    targetType: "scheduled_job",
                    targetId: job.id,
                    reasonCode: "misfire_skip",
                    payload: {
                      jobId: job.id,
                      name: job.name,
                      kind: job.kind,
                      slotKey: skipSlotKey,
                      scheduledFor: effectiveSlotDate.toISOString(),
                      recoveredAt: nowIso,
                    },
                  });
                }
                await finishLeaseOrThrow(repos, {
                  id: job.id,
                  leaseToken,
                  expectedVersion: job.version,
                  nextRunAt: nextRunAtIso,
                  lastRunAt: nowIso,
                  updatedAt: nowIso,
                });
                return { claimed: true, jobId: job.id, status: "skipped", emittedCount: 0 };
              }

              // Re-authorize delegating actor at execution time (disabled/departed/demoted or AccessKit Dual denies immediately)
              const actorUser = await repos.users.findById(job.actorUserId);
              const actorRole = await resolveActorProjectRole(
                repos,
                job.actorUserId,
                project,
              );
              const schedActor: AuditActorContext = {
                userId: job.actorUserId,
                actorType: "user",
                channel: "system",
              };
              const schedWriteAuthz = await evaluateProjectAuthz(
                repos,
                schedActor,
                project,
                {
                  resourceType: "task",
                  resourceId: project.id,
                  resourceVersion: project.version,
                  action: "write",
                  legacyAllowed: canWriteProjectTasks(actorRole),
                  entryPoint: "worker",
                },
              );
              if (
                !actorUser ||
                actorUser.disabledAt !== null ||
                !schedWriteAuthz.allowed
              ) {
                const denySlotKey = `denied:${formatUtcMinuteSlot(effectiveSlotDate)}`;
                const insertedDeny = await repos.schedules.insertRunSlotIfAbsent({
                  id: deps.idGenerator.next("sjr"),
                  jobId: job.id,
                  workspaceId: job.workspaceId,
                  projectId: job.projectId,
                  slotKey: denySlotKey,
                  scheduledFor: effectiveSlotDate.toISOString(),
                  status: "denied",
                  workerId: input.workerId,
                  resultJson: JSON.stringify({
                    reason: schedWriteAuthz.deniedByDualEnforcement
                      ? "ACCESSKIT_DUAL_DENY"
                      : "permission",
                  }),
                  startedAt: nowIso,
                  finishedAt: nowIso,
                });
                if (insertedDeny) {
                  await appendOutbox(repos, {
                    workspaceId: job.workspaceId,
                    projectId: job.projectId,
                    eventType: "schedule.job.denied",
                    action: "schedule.execute",
                    outcome: "denied",
                    actor: schedActor,
                    targetType: "scheduled_job",
                    targetId: job.id,
                    reasonCode: schedWriteAuthz.deniedByDualEnforcement
                      ? "ACCESSKIT_DUAL_DENY"
                      : "permission",
                    payload: {
                      jobId: job.id,
                      name: job.name,
                      kind: job.kind,
                      slotKey: denySlotKey,
                      ...(schedWriteAuthz.deniedByDualEnforcement
                        ? {
                            accessKitReasonCode: schedWriteAuthz.reasonCode,
                            policyRevision: schedWriteAuthz.policyRevision,
                          }
                        : {}),
                    },
                  });
                }
                await finishLeaseOrThrow(repos, {
                  id: job.id,
                  leaseToken,
                  expectedVersion: job.version,
                  nextRunAt: nextRunAtIso,
                  lastRunAt: nowIso,
                  updatedAt: nowIso,
                });
                return { claimed: true, jobId: job.id, status: "denied", emittedCount: 0 };
              }

              const config = JSON.parse(job.configJson) as ScheduledJobConfigDto;
              const scheduleActor: AuditActorContext = {
                userId: job.actorUserId,
                actorType: "user",
                channel: "system",
              };
              let emittedCount = 0;

              if (config.kind === "cron_rule") {
                const slotKey = `cron:${formatUtcMinuteSlot(effectiveSlotDate)}`;
                const runRow = await repos.schedules.insertRunSlotIfAbsent({
                  id: deps.idGenerator.next("sjr"),
                  jobId: job.id,
                  workspaceId: job.workspaceId,
                  projectId: job.projectId,
                  slotKey,
                  scheduledFor: effectiveSlotDate.toISOString(),
                  status: "succeeded",
                  workerId: input.workerId,
                  resultJson: JSON.stringify({}),
                  startedAt: nowIso,
                  finishedAt: nowIso,
                });
                if (runRow) {
                  let routedManualEventId: string | null = null;
                  if (config.ruleId && config.targetTaskId) {
                    const targetTask = await repos.tasks.findById(
                      config.targetTaskId,
                      true,
                    );
                    const resolvedTarget =
                      targetTask &&
                      (await resolveTaskEffectiveProject(repos, targetTask));
                    const manualRule = (
                      await repos.automation.rules(project.id)
                    ).find(
                      (r) =>
                        r.rule === config.ruleId &&
                        r.enabled &&
                        r.definition.when === "manual",
                    );
                    if (
                      targetTask &&
                      resolvedTarget &&
                      resolvedTarget.project.id === project.id &&
                      manualRule
                    ) {
                      const routedEvent = await appendOutbox(
                        repos,
                        {
                          workspaceId: job.workspaceId,
                          projectId: project.id,
                          eventType: "task.manual",
                          action: "automation.start",
                          outcome: "succeeded",
                          actor: scheduleActor,
                          targetType: "task",
                          targetId: targetTask.id,
                          reasonCode: null,
                          payload: {
                            rule: manualRule.rule,
                            taskVersion: targetTask.version,
                            statusId: targetTask.statusId,
                            assigneeId: targetTask.assigneeId,
                            scheduledJobId: job.id,
                            slotKey,
                          },
                        },
                        manualRule,
                      );
                      routedManualEventId = routedEvent.eventId;
                    }
                  }
                  const triggeredEvent = await appendOutbox(repos, {
                    workspaceId: job.workspaceId,
                    projectId: project.id,
                    eventType: "schedule.cron.triggered",
                    action: "schedule.execute",
                    outcome: "succeeded",
                    actor: scheduleActor,
                    targetType: "scheduled_job",
                    targetId: job.id,
                    reasonCode: null,
                    payload: {
                      jobId: job.id,
                      name: job.name,
                      slotKey,
                      scheduledFor: effectiveSlotDate.toISOString(),
                      timeZone,
                      ...(config.eventLabel ? { eventLabel: config.eventLabel } : {}),
                      ...(config.ruleId ? { ruleId: config.ruleId } : {}),
                      ...(routedManualEventId
                        ? { routedManualEventId }
                        : {}),
                    },
                  });
                  await repos.schedules.updateRunResult({
                    id: runRow.id,
                    status: "succeeded",
                    resultJson: JSON.stringify({
                      eventId: triggeredEvent.eventId,
                      ...(routedManualEventId
                        ? { routedManualEventId }
                        : {}),
                    }),
                    finishedAt: deps.clock.now().toISOString(),
                  });
                  emittedCount = 1;
                }
              } else if (config.kind === "recurring_task") {
                await repos.projects.lockForTaskWrite(project.id);
                const slotKey = `recurring:${formatUtcMinuteSlot(effectiveSlotDate)}`;
                const runRow = await repos.schedules.insertRunSlotIfAbsent({
                  id: deps.idGenerator.next("sjr"),
                  jobId: job.id,
                  workspaceId: job.workspaceId,
                  projectId: job.projectId,
                  slotKey,
                  scheduledFor: effectiveSlotDate.toISOString(),
                  status: "succeeded",
                  workerId: input.workerId,
                  resultJson: JSON.stringify({}),
                  startedAt: nowIso,
                  finishedAt: nowIso,
                });
                if (runRow) {
                  let resolvedStatusId: StatusId | null = null;
                  if (config.statusId) {
                    const st = await repos.statuses.findById(config.statusId);
                    if (st && st.projectId === project.id) {
                      resolvedStatusId = st.id;
                    }
                  }
                  let resolvedAssigneeId: UserId | null = null;
                  if (config.assigneeId) {
                    const role = await resolveActorProjectRole(
                      repos,
                      config.assigneeId,
                      project,
                    );
                    if (canReadProject(role)) {
                      resolvedAssigneeId = config.assigneeId;
                    }
                  }
                  const slotLocalIso = getZonedDateTimeParts(
                    effectiveSlotDate,
                    timeZone,
                  ).isoDate;
                  const dueOn =
                    config.dueOffsetDays !== undefined &&
                    config.dueOffsetDays !== null
                      ? dayNumberToIsoDate(
                          isoDateToDayNumber(slotLocalIso) + config.dueOffsetDays,
                        )
                      : null;

                  const { task, issueKey } = await issueKeys.insertTaskAndIssueKeyInTx(
                    repos,
                    {
                      actor: scheduleActor,
                      effectiveProject: project,
                      storedProjectId: project.id,
                      parentTaskId: null,
                      statusId: resolvedStatusId,
                      title: config.title,
                      description: config.description ?? "",
                      assigneeId: resolvedAssigneeId,
                      dueOn,
                      creationKind: "create",
                      extraPayload: {
                        scheduledJobId: job.id,
                        slotKey,
                      },
                    },
                  );
                  if (task.assigneeId) {
                    await autoFollowInTx(repos, {
                      taskId: task.id,
                      workspaceId: project.workspaceId,
                      userId: task.assigneeId,
                      source: "assignee",
                      addedByUserId: scheduleActor.userId,
                      nowIso: task.createdAt,
                    });
                    await notifyTaskRecipientsInTx(repos, deps, {
                      workspaceId: project.workspaceId,
                      project,
                      task: {
                        id: task.id,
                        version: task.version,
                        title: task.title,
                        dueOn: task.dueOn,
                      },
                      actor: scheduleActor,
                      kind: "task_assigned",
                      emailKind: "task_assigned",
                      recipientUserIds: [task.assigneeId],
                      title: `Assigned: ${task.title}`,
                      bodyPreview: task.title,
                      sourceEventId: deps.idGenerator.next("evt"),
                      entryPoint: "system",
                    });
                  }
                  const formattedKey = issueKey
                    ? formatIssueKey(issueKey.currentPrefix, issueKey.issueNumber)
                    : null;
                  await repos.schedules.updateRunResult({
                    id: runRow.id,
                    status: "succeeded",
                    resultJson: JSON.stringify({
                      taskId: task.id,
                      ...(formattedKey ? { issueKey: formattedKey } : {}),
                      ...(dueOn ? { dueOn } : {}),
                    }),
                    finishedAt: deps.clock.now().toISOString(),
                  });
                  emittedCount = 1;
                }
              } else if (config.kind === "due_reminder") {
                const tasks = await collectProjectTasksInTx(repos, project.id);
                for (const task of tasks) {
                  if (
                    task.completedAt !== null ||
                    task.deletedAt !== null ||
                    task.dueOn === null
                  ) {
                    continue;
                  }
                  const evaluation = evaluateDueReminderTriggers({
                    dueOn: task.dueOn,
                    now,
                    timeZone,
                    ...(config.cutoffHour !== undefined
                      ? { cutoffHour: config.cutoffHour }
                      : {}),
                    ...(config.notifyHour !== undefined
                      ? { notifyHour: config.notifyHour }
                      : {}),
                  });
                  if (!evaluation) continue;

                  for (const triggerKind of evaluation.activeTriggers) {
                    if (!config.triggerKinds.includes(triggerKind)) {
                      continue;
                    }
                    const slotKey = `${triggerKind}:${task.id}:${task.dueOn}`;
                    const runRow = await repos.schedules.insertRunSlotIfAbsent({
                      id: deps.idGenerator.next("sjr"),
                      jobId: job.id,
                      workspaceId: job.workspaceId,
                      projectId: job.projectId,
                      slotKey,
                      scheduledFor:
                        triggerKind === "due_before_1h"
                          ? evaluation.oneHourBeforeUtc.toISOString()
                          : evaluation.deadlineUtc.toISOString(),
                      status: "succeeded",
                      workerId: input.workerId,
                      resultJson: JSON.stringify({
                        taskId: task.id,
                        dueOn: task.dueOn,
                        triggerKind,
                      }),
                      startedAt: nowIso,
                      finishedAt: nowIso,
                    });
                    if (!runRow) {
                      continue;
                    }
                    const ev = await appendOutbox(repos, {
                      workspaceId: job.workspaceId,
                      projectId: project.id,
                      eventType: DUE_TRIGGER_EVENT_MAP[triggerKind],
                      action: "schedule.due_reminder",
                      outcome: "succeeded",
                      actor: scheduleActor,
                      targetType: "task",
                      targetId: task.id,
                      reasonCode: null,
                      payload: {
                        taskId: task.id,
                        projectId: project.id,
                        taskVersion: task.version,
                        statusId: task.statusId,
                        title: task.title,
                        dueOn: task.dueOn,
                        assigneeId: task.assigneeId,
                        triggerKind,
                        timeZone,
                        scheduledJobId: job.id,
                        slotKey,
                      },
                    });
                    if (task.assigneeId) {
                      await enqueueEmailNotificationInTx(repos, deps, {
                        workspaceId: job.workspaceId,
                        projectId: project.id,
                        recipientUserId: task.assigneeId,
                        kind: "due_reminder",
                        sourceEventId: ev.eventId,
                        taskId: task.id,
                        slotKey,
                        triggerKind,
                        dueOn: task.dueOn,
                      });
                    }
                    await repos.schedules.updateRunResult({
                      id: runRow.id,
                      status: "succeeded",
                      resultJson: JSON.stringify({
                        taskId: task.id,
                        dueOn: task.dueOn,
                        triggerKind,
                        eventId: ev.eventId,
                      }),
                      finishedAt: deps.clock.now().toISOString(),
                    });
                    emittedCount += 1;
                  }
                }
              } else if (config.kind === "stalled_task") {
                const todayIso = getZonedDateTimeParts(now, timeZone).isoDate;
                const thresholdMs =
                  now.getTime() - config.inactiveDays * 86_400_000;
                const allowedStatusSet =
                  config.statusIds && config.statusIds.length > 0
                    ? new Set<StatusId>(config.statusIds)
                    : null;
                const tasks = await collectProjectTasksInTx(repos, project.id);
                for (const task of tasks) {
                  if (
                    task.completedAt !== null ||
                    task.deletedAt !== null
                  ) {
                    continue;
                  }
                  if (
                    allowedStatusSet &&
                    (task.statusId === null || !allowedStatusSet.has(task.statusId))
                  ) {
                    continue;
                  }
                  const updatedMs = Date.parse(task.updatedAt);
                  if (!Number.isFinite(updatedMs) || updatedMs > thresholdMs) {
                    continue;
                  }
                  const slotKey = `stalled:${task.id}:${todayIso}`;
                  const runRow = await repos.schedules.insertRunSlotIfAbsent({
                    id: deps.idGenerator.next("sjr"),
                    jobId: job.id,
                    workspaceId: job.workspaceId,
                    projectId: job.projectId,
                    slotKey,
                    scheduledFor: effectiveSlotDate.toISOString(),
                    status: "succeeded",
                    workerId: input.workerId,
                    resultJson: JSON.stringify({
                      taskId: task.id,
                      inactiveDays: config.inactiveDays,
                    }),
                    startedAt: nowIso,
                    finishedAt: nowIso,
                  });
                  if (!runRow) {
                    continue;
                  }
                  const ev = await appendOutbox(repos, {
                    workspaceId: job.workspaceId,
                    projectId: project.id,
                    eventType: "task.stalled.detected",
                    action: "schedule.stalled_task",
                    outcome: "succeeded",
                    actor: scheduleActor,
                    targetType: "task",
                    targetId: task.id,
                    reasonCode: null,
                    payload: {
                      taskId: task.id,
                      projectId: project.id,
                      title: task.title,
                      statusId: task.statusId,
                      assigneeId: task.assigneeId,
                      lastUpdatedAt: task.updatedAt,
                      inactiveDays: config.inactiveDays,
                      timeZone,
                      scheduledJobId: job.id,
                      slotKey,
                    },
                  });
                  await repos.schedules.updateRunResult({
                    id: runRow.id,
                    status: "succeeded",
                    resultJson: JSON.stringify({
                      taskId: task.id,
                      inactiveDays: config.inactiveDays,
                      eventId: ev.eventId,
                    }),
                    finishedAt: deps.clock.now().toISOString(),
                  });
                  emittedCount += 1;
                }
              }

              await finishLeaseOrThrow(repos, {
                id: job.id,
                leaseToken,
                expectedVersion: job.version,
                nextRunAt: nextRunAtIso,
                lastRunAt: nowIso,
                updatedAt: nowIso,
              });

              return {
                claimed: true,
                jobId: job.id,
                status: "succeeded",
                emittedCount,
              };
            });
          } catch (error) {
            if (error instanceof ScheduledJobLeaseLostError) {
              return { claimed: true, jobId: claimed.id, status: "lease_lost" };
            }
            if (error instanceof RebalanceRequiredRetryError && attempt === 0) {
              await rebalanceSiblingsInOwnTx(error.projectId, error.parentTaskId);
              continue;
            }
            throw error;
          }
        }
        return { claimed: true, jobId: claimed.id, status: "failed" };
      } catch (error) {
        // Defer the failing job for 60 s instead of clearing lease_expires_at
        // immediately so a poison-pill job cannot starve other workspaces'
        // scheduled jobs in a tight poll loop.
        const errNow = deps.clock.now();
        await trackedUow
          .run((repos) =>
            repos.schedules.releaseJobLease({
              id: claimed.id,
              leaseToken,
              deferUntilIso: new Date(errNow.getTime() + 60_000).toISOString(),
              updatedAt: errNow.toISOString(),
            }),
          )
          .catch(() => undefined);
        throw error;
      }
    },
  };
}
