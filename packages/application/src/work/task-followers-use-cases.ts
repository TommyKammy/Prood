import {
  CONTRACT_VERSION,
  type AddTaskFollowerRequest,
  type SetMyTaskFollowRequest,
  type TaskFollowerDto,
  type TaskFollowerListResponse,
  type TaskFollowerMutationResponse,
} from "@prood/contracts";
import {
  addDaysToIsoDate,
  canReadProject,
  canWriteProjectTasks,
  DEFAULT_IN_APP_NOTIFICATION_KINDS,
  DEFAULT_WORKSPACE_TIMEZONE,
  extractMentionIdentifiers,
  getZonedDateTimeParts,
  isValidEntityId,
  OUTBOX_SCHEMA_VERSION,
  resolveEffectiveProjectRole,
  type AuditActorContext,
  type EmailNotificationKind,
  type InboxItemKind,
  type ProjectId,
  type ProjectRole,
  type TaskApprovalId,
  type TaskCommentId,
  type TaskFollowerSource,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type { AuthorizationEvaluatorPort } from "../authz-port.js";
import type { IdGenerator } from "../id.js";
import type { Clock } from "../index.js";
import type {
  ProjectRecord,
  TaskRecord,
  TransactionRepositories,
  UnitOfWork,
} from "../persistence.js";
import type { RealtimeHub } from "../realtime.js";
import { REALTIME_EVENT_TYPES } from "../realtime.js";
import {
  evaluateProjectAuthzInTx,
  resolveActorProjectRole,
  resolveTaskEffectiveProject,
} from "../work-helpers.js";
import { enqueueEmailNotificationInTx } from "./notification-use-cases.js";
import {
  fail,
  isPlainObject,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";

const SYSTEM_DUE_SOON_ACTOR: AuditActorContext = {
  userId: null,
  actorType: "system",
  channel: "system",
};

function buildRecipientActor(userId: UserId): AuditActorContext {
  return {
    userId,
    actorType: "user",
    channel: "web",
  };
}

export function defaultEmailKindForInboxKind(
  kind: InboxItemKind,
): EmailNotificationKind | null {
  switch (kind) {
    case "mention":
    case "comment":
    case "approval_requested":
    case "approval_decided":
    case "task_assigned":
      return kind;
    case "due_soon":
      return "due_reminder";
    case "due_changed":
    case "task_completed":
    case "status_changed":
    case "project_message":
      return null;
  }
}

export async function autoFollowInTx(
  repos: TransactionRepositories,
  input: {
    taskId: TaskPublicId;
    workspaceId: WorkspaceId;
    userId: UserId | null | undefined;
    source: TaskFollowerSource;
    addedByUserId: UserId | null;
    nowIso: string;
  },
): Promise<boolean> {
  if (!input.userId) {
    return false;
  }
  return repos.taskFollowers.autoFollowIfAbsent({
    taskId: input.taskId,
    workspaceId: input.workspaceId,
    userId: input.userId,
    source: input.source,
    addedByUserId: input.addedByUserId,
    nowIso: input.nowIso,
  });
}

export async function isRecipientInAppKindEnabledInTx(
  repos: TransactionRepositories,
  workspaceId: WorkspaceId,
  recipientUserId: UserId,
  kind: InboxItemKind,
): Promise<boolean> {
  if (!repos.notifications) {
    return true;
  }
  const prefs = await repos.notifications.findPreferences(
    workspaceId,
    recipientUserId,
  );
  const inAppKinds = prefs?.inAppKinds ?? DEFAULT_IN_APP_NOTIFICATION_KINDS;
  return inAppKinds[kind] !== false;
}

export async function resolveReadableMentionedUsersInTx(
  repos: TransactionRepositories,
  workspaceId: WorkspaceId,
  project: ProjectRecord,
  body: string,
  options?: {
    task?: Pick<TaskRecord, "id" | "version">;
    authzEvaluator?: AuthorizationEvaluatorPort;
  },
): Promise<UserId[]> {
  if (project.deletedAt !== null) {
    return [];
  }
  const identifiers = extractMentionIdentifiers(body);
  if (identifiers.length === 0) {
    return [];
  }
  const identifierSet = new Set(identifiers);
  const [memberships, projectMemberships] = await Promise.all([
    repos.memberships.listByWorkspace(workspaceId),
    repos.projects.listMemberships(project.id),
  ]);
  if (memberships.length === 0) {
    return [];
  }
  const usersById = await repos.users.findByIds(
    memberships.map((membership) => membership.userId),
  );
  const projectRoleByUser = new Map<UserId, ProjectRole>();
  for (const membership of projectMemberships) {
    projectRoleByUser.set(membership.userId, membership.role);
  }

  const resolved: UserId[] = [];
  for (const membership of memberships) {
    const user = usersById.get(membership.userId);
    if (!user || user.disabledAt !== null) {
      continue;
    }
    const email = user.email.toLowerCase();
    const localPart = email.includes("@")
      ? email.slice(0, email.indexOf("@"))
      : email;
    const compactName = user.displayName.toLowerCase().replace(/\s+/g, "");
    const dottedName = user.displayName
      .toLowerCase()
      .trim()
      .replace(/\s+/g, ".");
    const candidates = new Set<string>([
      email,
      localPart,
      compactName,
      dottedName,
    ]);
    let matched = false;
    for (const identifier of identifierSet) {
      if (candidates.has(identifier)) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      continue;
    }
    const role = resolveEffectiveProjectRole({
      workspaceRole: membership.role,
      projectVisibility: project.visibility,
      projectMembershipRole: projectRoleByUser.get(user.id) ?? null,
    });
    if (!canReadProject(role)) {
      continue;
    }
    if (options?.task && options.authzEvaluator) {
      const decision = await evaluateProjectAuthzInTx({
        evaluator: options.authzEvaluator,
        repos,
        actor: buildRecipientActor(user.id),
        project,
        resourceType: "task",
        resourceId: options.task.id,
        resourceVersion: options.task.version,
        action: "read",
        legacyAllowed: true,
        entryPoint: "system",
      });
      if (!decision.allowed) {
        continue;
      }
    }
    resolved.push(user.id);
  }
  return resolved;
}

export async function canUserReadTaskInTx(
  repos: TransactionRepositories,
  deps: { authzEvaluator?: AuthorizationEvaluatorPort },
  userId: UserId,
  project: ProjectRecord,
  task: { id: TaskPublicId; version: number },
  entryPoint: "web" | "api" | "worker" | "system" | "list",
): Promise<boolean> {
  if (project.deletedAt !== null) {
    return false;
  }
  const user = await repos.users.findById(userId);
  if (!user || user.disabledAt !== null) {
    return false;
  }
  const role = await resolveActorProjectRole(repos, userId, project);
  const legacyAllowed = canReadProject(role);
  if (!legacyAllowed && !deps.authzEvaluator) {
    return false;
  }
  const decision = await evaluateProjectAuthzInTx({
    evaluator: deps.authzEvaluator,
    repos,
    actor: buildRecipientActor(userId),
    project,
    resourceType: "task",
    resourceId: task.id,
    resourceVersion: task.version,
    action: "read",
    legacyAllowed,
    entryPoint,
  });
  return decision.allowed;
}

export async function notifyTaskRecipientsInTx(
  repos: TransactionRepositories,
  deps: {
    idGenerator: IdGenerator;
    clock: Clock;
    authzEvaluator?: AuthorizationEvaluatorPort;
  },
  params: {
    workspaceId: WorkspaceId;
    project: ProjectRecord;
    task: { id: TaskPublicId; version: number; title: string; dueOn?: string | null };
    actor: AuditActorContext;
    kind: InboxItemKind;
    emailKind?: EmailNotificationKind | null;
    recipientUserIds: readonly UserId[];
    excludeUserIds?: ReadonlySet<UserId>;
    title: string;
    bodyPreview: string;
    commentId?: TaskCommentId | null;
    approvalId?: TaskApprovalId | null;
    approvalDecision?: "approved" | "rejected";
    sourceEventId?: string | null;
    dedupeKeyForUser?: (userId: UserId) => string | null;
    entryPoint?: "web" | "api" | "worker" | "system";
    appendOutbox?: WorkRuntime["appendOutbox"];
  },
): Promise<{ createdInboxCount: number; notifiedUserIds: UserId[] }> {
  const nowIso = deps.clock.now().toISOString();
  const seen = new Set<UserId>();
  const notifiedUserIds: UserId[] = [];
  let createdInboxCount = 0;

  const emailKind =
    params.emailKind === undefined
      ? defaultEmailKindForInboxKind(params.kind)
      : params.emailKind;

  for (const recipientUserId of params.recipientUserIds) {
    if (seen.has(recipientUserId)) continue;
    seen.add(recipientUserId);
    if (params.actor.userId !== null && recipientUserId === params.actor.userId) {
      continue;
    }
    if (params.excludeUserIds?.has(recipientUserId)) {
      continue;
    }

    const canRead = await canUserReadTaskInTx(
      repos,
      deps,
      recipientUserId,
      params.project,
      params.task,
      params.entryPoint ?? "system",
    );
    if (!canRead) {
      continue;
    }

    const dedupeKey = params.dedupeKeyForUser
      ? params.dedupeKeyForUser(recipientUserId)
      : null;
    const inAppEnabled = await isRecipientInAppKindEnabledInTx(
      repos,
      params.workspaceId,
      recipientUserId,
      params.kind,
    );

    let insertedEventId: string | null = null;
    if (inAppEnabled) {
      const record = await repos.inboxItems.createIfAbsent({
        id: deps.idGenerator.next("ibx"),
        workspaceId: params.workspaceId,
        recipientUserId,
        kind: params.kind,
        actorUserId: params.actor.userId,
        projectId: params.project.id,
        taskId: params.task.id,
        commentId: params.commentId ?? null,
        approvalId: params.approvalId ?? null,
        title: params.title,
        bodyPreview: params.bodyPreview,
        dedupeKey,
        createdAt: nowIso,
      });
      if (record) {
        createdInboxCount += 1;
        notifiedUserIds.push(recipientUserId);
        const inboxPayload = {
          inboxItemId: record.id,
          recipientUserId: record.recipientUserId,
          kind: record.kind,
          taskId: record.taskId,
          commentId: record.commentId,
          approvalId: record.approvalId,
        };
        if (params.appendOutbox) {
          const ev = await params.appendOutbox(repos, {
            workspaceId: params.workspaceId,
            projectId: params.project.id,
            eventType: "inbox.created",
            action: "inbox.create",
            outcome: "succeeded",
            actor: params.actor,
            targetType: "inbox",
            targetId: record.id,
            reasonCode: null,
            payload: inboxPayload,
          });
          insertedEventId = ev.eventId;
        } else {
          const eventId = deps.idGenerator.next("evt");
          insertedEventId = eventId;
          const appended = await repos.outbox.append({
            id: deps.idGenerator.next("out"),
            eventId,
            schemaVersion: OUTBOX_SCHEMA_VERSION,
            workspaceId: params.workspaceId,
            projectId: params.project.id,
            eventType: "inbox.created",
            action: "inbox.create",
            outcome: "succeeded",
            actorUserId: params.actor.userId,
            actorType: params.actor.actorType,
            channel: params.actor.channel,
            targetType: "inbox",
            targetId: record.id,
            reasonCode: null,
            payload: {
              schemaVersion: OUTBOX_SCHEMA_VERSION,
              workspaceId: params.workspaceId,
              projectId: params.project.id,
              ...(params.actor.userId ? { actorUserId: params.actor.userId } : {}),
              ...inboxPayload,
            },
            occurredAt: nowIso,
          });
          if (REALTIME_EVENT_TYPES.has("inbox.created")) {
            await repos.realtimeEvents.append({
              workspaceId: params.workspaceId,
              projectId: params.project.id,
              eventId: appended.eventId,
              eventType: "inbox.created",
              targetType: "inbox",
              targetId: record.id,
              payload: appended.payload,
              occurredAt: appended.occurredAt,
              createdAt: appended.createdAt,
            });
          }
        }
      }
    }

    if (
      emailKind !== null &&
      (!inAppEnabled || dedupeKey === null || insertedEventId !== null)
    ) {
      const sourceEventId =
        insertedEventId ??
        params.sourceEventId ??
        deps.idGenerator.next("evt");
      await enqueueEmailNotificationInTx(repos, deps, {
        workspaceId: params.workspaceId,
        projectId: params.project.id,
        recipientUserId,
        kind: emailKind,
        sourceEventId,
        taskId: params.task.id,
        taskVersion: params.task.version,
        commentId: params.commentId ?? null,
        approvalId: params.approvalId ?? null,
        ...(params.task.dueOn !== undefined ? { dueOn: params.task.dueOn } : {}),
        ...(params.approvalDecision !== undefined
          ? { approvalDecision: params.approvalDecision }
          : {}),
        ...(dedupeKey !== null ? { dedupeKeyOverride: dedupeKey } : {}),
      });
    }
  }

  return { createdInboxCount, notifiedUserIds };
}

export async function notifyTaskFollowersInTx(
  repos: TransactionRepositories,
  deps: {
    idGenerator: IdGenerator;
    clock: Clock;
    authzEvaluator?: AuthorizationEvaluatorPort;
  },
  params: Omit<
    Parameters<typeof notifyTaskRecipientsInTx>[2],
    "recipientUserIds"
  > & { extraRecipientUserIds?: readonly UserId[] },
): Promise<{ createdInboxCount: number; notifiedUserIds: UserId[] }> {
  const followerIds = await repos.taskFollowers.listFollowingUserIdsByTask(
    params.task.id,
  );
  const recipients =
    params.extraRecipientUserIds && params.extraRecipientUserIds.length > 0
      ? [...followerIds, ...params.extraRecipientUserIds]
      : followerIds;
  if (recipients.length === 0) {
    return { createdInboxCount: 0, notifiedUserIds: [] };
  }
  return notifyTaskRecipientsInTx(repos, deps, {
    ...params,
    recipientUserIds: recipients,
  });
}

async function hydrateFollowersResponse(
  repos: TransactionRepositories,
  deps: { authzEvaluator?: AuthorizationEvaluatorPort },
  project: ProjectRecord,
  task: { id: TaskPublicId; version: number },
  actorUserId: UserId,
): Promise<{ isFollowing: boolean; followers: TaskFollowerDto[] }> {
  if (project.deletedAt !== null) {
    return { isFollowing: false, followers: [] };
  }
  const [records, wsMemberships, projectMemberships] = await Promise.all([
    repos.taskFollowers.listByTask(task.id),
    repos.memberships.listByWorkspace(project.workspaceId),
    repos.projects.listMemberships(project.id),
  ]);
  const wsRoleByUser = new Map(wsMemberships.map((m) => [m.userId, m.role]));
  const projectRoleByUser = new Map(
    projectMemberships.map((m) => [m.userId, m.role]),
  );
  const usersById = await repos.users.findByIds(
    records.map((record) => record.userId),
  );
  const followers: TaskFollowerDto[] = [];
  let isFollowing = false;
  for (const record of records) {
    const user = usersById.get(record.userId);
    if (!user || user.disabledAt !== null) {
      continue;
    }
    const wsRole = wsRoleByUser.get(record.userId);
    if (!wsRole) {
      continue;
    }
    const pmRole = projectRoleByUser.get(record.userId) ?? null;
    const effectiveRole = resolveEffectiveProjectRole({
      workspaceRole: wsRole,
      projectVisibility: project.visibility,
      projectMembershipRole: pmRole,
    });
    const legacyAllowed = canReadProject(effectiveRole);
    if (!legacyAllowed && !deps.authzEvaluator) {
      continue;
    }
    if (deps.authzEvaluator) {
      const authz = await evaluateProjectAuthzInTx({
        evaluator: deps.authzEvaluator,
        repos,
        actor: buildRecipientActor(record.userId),
        project,
        resourceType: "task",
        resourceId: task.id,
        resourceVersion: task.version,
        action: "read",
        legacyAllowed,
        entryPoint: "list",
        preloadedContext: {
          actorActive: true,
          workspaceRole: wsRole,
          projectMembershipRole: pmRole,
        },
      });
      if (!authz.allowed) {
        continue;
      }
    }
    if (record.userId === actorUserId) {
      isFollowing = true;
    }
    followers.push({
      taskId: record.taskId,
      userId: record.userId,
      displayName: user.displayName,
      email: user.email,
      source: record.source,
      createdAt: record.createdAt,
    });
  }
  return { isFollowing, followers };
}

export async function notifyTaskTransitionInTx(
  repos: TransactionRepositories,
  deps: {
    idGenerator: IdGenerator;
    clock: Clock;
    authzEvaluator?: AuthorizationEvaluatorPort;
  },
  input: {
    workspaceId: WorkspaceId;
    project: ProjectRecord;
    before: Pick<TaskRecord, "id" | "version" | "title" | "statusId" | "assigneeId" | "dueOn">;
    after: Pick<TaskRecord, "id" | "version" | "title" | "statusId" | "assigneeId" | "dueOn">;
    wasCompleted: boolean;
    isNowCompleted: boolean;
    nextStatusName?: string | null;
    actor: AuditActorContext;
    sourceEventId: string;
    nowIso: string;
    entryPoint?: "system" | "web" | "api" | "worker";
    appendOutbox: WorkRuntime["appendOutbox"];
  },
): Promise<void> {
  const { project, before, after, actor, sourceEventId, nowIso, appendOutbox } = input;
  const entryPoint = input.entryPoint ?? "api";

  if (after.assigneeId && after.assigneeId !== before.assigneeId) {
    await autoFollowInTx(repos, {
      taskId: after.id,
      workspaceId: input.workspaceId,
      userId: after.assigneeId,
      source: "assignee",
      addedByUserId: actor.userId,
      nowIso,
    });
    if (after.assigneeId !== actor.userId) {
      await notifyTaskRecipientsInTx(repos, deps, {
        workspaceId: input.workspaceId,
        project,
        task: {
          id: after.id,
          version: after.version,
          title: after.title,
          dueOn: after.dueOn,
        },
        actor,
        kind: "task_assigned",
        emailKind: "task_assigned",
        recipientUserIds: [after.assigneeId],
        title: `Assigned: ${after.title}`,
        bodyPreview: after.title,
        sourceEventId,
        entryPoint,
        appendOutbox,
      });
    }
  }

  if (!input.wasCompleted && input.isNowCompleted) {
    await notifyTaskFollowersInTx(repos, deps, {
      workspaceId: input.workspaceId,
      project,
      task: {
        id: after.id,
        version: after.version,
        title: after.title,
        dueOn: after.dueOn,
      },
      actor,
      kind: "task_completed",
      emailKind: null,
      title: `Completed: ${after.title}`,
      bodyPreview: input.nextStatusName ?? "",
      sourceEventId,
      entryPoint,
      appendOutbox,
    });
  } else if (after.statusId !== before.statusId) {
    await notifyTaskFollowersInTx(repos, deps, {
      workspaceId: input.workspaceId,
      project,
      task: {
        id: after.id,
        version: after.version,
        title: after.title,
        dueOn: after.dueOn,
      },
      actor,
      kind: "status_changed",
      emailKind: null,
      title: `Status changed: ${after.title}`,
      bodyPreview: input.nextStatusName ?? "",
      sourceEventId,
      entryPoint,
      appendOutbox,
    });
  }

  if (after.dueOn !== before.dueOn) {
    await notifyTaskFollowersInTx(repos, deps, {
      workspaceId: input.workspaceId,
      project,
      task: {
        id: after.id,
        version: after.version,
        title: after.title,
        dueOn: after.dueOn,
      },
      actor,
      kind: "due_changed",
      emailKind: null,
      title: `Due date changed: ${after.title}`,
      bodyPreview: after.dueOn ?? "",
      sourceEventId,
      entryPoint,
      appendOutbox,
    });
  }
}

export function createTaskFollowersUseCases(runtime: WorkRuntime) {
  const {
    deps,
    trackedUow,
    resolveTaskRefInTx,
    evaluateProjectAuthz,
    appendOutbox,
  } = runtime;

  async function emitFollowersUpdated(
    repos: TransactionRepositories,
    params: {
      workspaceId: WorkspaceId;
      projectId: ProjectId;
      actor: AuditActorContext;
      taskId: TaskPublicId;
      targetUserId: UserId;
      state: "following" | "unfollowed";
    },
  ): Promise<void> {
    await appendOutbox(repos, {
      workspaceId: params.workspaceId,
      projectId: params.projectId,
      eventType: "task.followers.updated",
      action: "task.followers.update",
      outcome: "succeeded",
      actor: params.actor,
      targetType: "task",
      targetId: params.taskId,
      reasonCode: null,
      payload: {
        taskId: params.taskId,
        targetUserId: params.targetUserId,
        state: params.state,
      },
    });
  }

  async function resolveReadableTask(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    taskRef: string,
    workspaceFilter?: WorkspaceId,
    lockForWrite = false,
  ) {
    if (!actor.userId) {
      return {
        ok: false as const,
        result: fail<never>(401, "UNAUTHORIZED", "error.unauthorized") as Extract<
          WorkUseCaseResult<never>,
          { ok: false }
        >,
      };
    }
    const resolved = await resolveTaskRefInTx<never>(repos, actor, taskRef, {
      ...(workspaceFilter ? { workspaceId: workspaceFilter } : {}),
      lockForWrite,
    });
    if (!resolved.found) {
      return {
        ok: false as const,
        result: resolved.failure as Extract<
          WorkUseCaseResult<never>,
          { ok: false }
        >,
      };
    }
    const authz = await evaluateProjectAuthz(
      repos,
      actor,
      resolved.ctx.effectiveProject,
      {
        resourceType: "task",
        resourceId: resolved.ctx.task.id,
        resourceVersion: resolved.ctx.task.version,
        action: "read",
        legacyAllowed: canReadProject(resolved.ctx.role),
      },
    );
    if (!authz.allowed) {
      return {
        ok: false as const,
        result: fail<never>(404, "NOT_FOUND", "error.notFound") as Extract<
          WorkUseCaseResult<never>,
          { ok: false }
        >,
      };
    }
    return { ok: true as const, ctx: resolved.ctx };
  }

  return {
    async listTaskFollowers(
      actor: AuditActorContext,
      taskRef: string,
      options?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<TaskFollowerListResponse>> {
      return trackedUow.runReadOnly(async (repos) => {
        const resolved = await resolveReadableTask(
          repos,
          actor,
          taskRef,
          options?.workspaceId,
        );
        if (!resolved.ok) return resolved.result;
        const { isFollowing, followers } = await hydrateFollowersResponse(
          repos,
          deps,
          resolved.ctx.effectiveProject,
          resolved.ctx.task,
          actor.userId!,
        );
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            taskId: resolved.ctx.task.id,
            isFollowing,
            followers,
          },
        };
      });
    },

    async setMyTaskFollow(
      actor: AuditActorContext,
      taskRef: string,
      input: SetMyTaskFollowRequest & Record<string, unknown>,
      options?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<TaskFollowerMutationResponse>> {
      if (!isPlainObject(input) || typeof input.following !== "boolean") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      return trackedUow.run(async (repos) => {
        const resolved = await resolveReadableTask(
          repos,
          actor,
          taskRef,
          options?.workspaceId,
          true,
        );
        if (!resolved.ok) return resolved.result;
        const { task, effectiveProject: project } = resolved.ctx;
        const nowIso = deps.clock.now().toISOString();
        const existingFollow = await repos.taskFollowers.find(task.id, actor.userId!);
        const desiredState = input.following ? "following" : "unfollowed";
        if (existingFollow?.state !== desiredState) {
          if (input.following) {
            await repos.taskFollowers.upsertFollow({
              taskId: task.id,
              workspaceId: project.workspaceId,
              userId: actor.userId!,
              source: "manual",
              addedByUserId: actor.userId!,
              nowIso,
            });
          } else {
            await repos.taskFollowers.setUnfollowed({
              taskId: task.id,
              workspaceId: project.workspaceId,
              userId: actor.userId!,
              addedByUserId: actor.userId!,
              nowIso,
            });
          }
          await emitFollowersUpdated(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            actor,
            taskId: task.id,
            targetUserId: actor.userId!,
            state: desiredState,
          });
        }
        const { isFollowing, followers } = await hydrateFollowersResponse(
          repos,
          deps,
          project,
          task,
          actor.userId!,
        );
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            taskId: task.id,
            isFollowing,
            followers,
          },
        };
      });
    },

    async addTaskFollower(
      actor: AuditActorContext,
      taskRef: string,
      input: AddTaskFollowerRequest & Record<string, unknown>,
      options?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<TaskFollowerMutationResponse>> {
      if (
        !isPlainObject(input) ||
        typeof input.userId !== "string" ||
        !isValidEntityId("usr", input.userId)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const targetUserId = input.userId as UserId;
      return trackedUow.run(async (repos) => {
        const resolved = await resolveReadableTask(
          repos,
          actor,
          taskRef,
          options?.workspaceId,
          true,
        );
        if (!resolved.ok) return resolved.result;
        const { task, effectiveProject: project, role } = resolved.ctx;

        const writeAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "task",
          resourceId: task.id,
          resourceVersion: task.version,
          action: "write",
          legacyAllowed: canWriteProjectTasks(role),
        });
        if (!writeAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId, projectId: project.id, actor,
            eventType: "task.follower.add.denied", action: "task.follower.add",
            outcome: "denied", targetType: "task", targetId: task.id,
            reasonCode: writeAuthz.deniedByDualEnforcement ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN", payload: {},
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const targetMembership = await repos.memberships.findByWorkspaceAndUser(
          project.workspaceId,
          targetUserId,
        );
        if (!targetMembership) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const targetCanRead = await canUserReadTaskInTx(
          repos,
          deps,
          targetUserId,
          project,
          task,
          "system",
        );
        if (!targetCanRead) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId, projectId: project.id, actor,
            eventType: "task.follower.add.denied", action: "task.follower.add",
            outcome: "denied", targetType: "task", targetId: task.id,
            reasonCode: "FORBIDDEN", payload: {},
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const nowIso = deps.clock.now().toISOString();
        const existingFollow = await repos.taskFollowers.find(task.id, targetUserId);
        if (existingFollow?.state !== "following") {
          await repos.taskFollowers.upsertFollow({
            taskId: task.id,
            workspaceId: project.workspaceId,
            userId: targetUserId,
            source: "manual",
            addedByUserId: actor.userId!,
            nowIso,
          });
          await emitFollowersUpdated(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            actor,
            taskId: task.id,
            targetUserId,
            state: "following",
          });
        }
        const { isFollowing, followers } = await hydrateFollowersResponse(
          repos,
          deps,
          project,
          task,
          actor.userId!,
        );
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            taskId: task.id,
            isFollowing,
            followers,
          },
        };
      });
    },

    async removeTaskFollower(
      actor: AuditActorContext,
      taskRef: string,
      targetUserIdRaw: string,
      options?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<TaskFollowerMutationResponse>> {
      if (!isValidEntityId("usr", targetUserIdRaw)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const targetUserId = targetUserIdRaw as UserId;
      return trackedUow.run(async (repos) => {
        const resolved = await resolveReadableTask(
          repos,
          actor,
          taskRef,
          options?.workspaceId,
          true,
        );
        if (!resolved.ok) return resolved.result;
        const { task, effectiveProject: project, role } = resolved.ctx;

        if (targetUserId !== actor.userId) {
          const writeAuthz = await evaluateProjectAuthz(repos, actor, project, {
            resourceType: "task",
            resourceId: task.id,
            resourceVersion: task.version,
            action: "write",
            legacyAllowed: canWriteProjectTasks(role),
          });
          if (!writeAuthz.allowed) {
            await appendOutbox(repos, {
              workspaceId: project.workspaceId, projectId: project.id, actor,
              eventType: "task.follower.remove.denied", action: "task.follower.remove",
              outcome: "denied", targetType: "task", targetId: task.id,
              reasonCode: writeAuthz.deniedByDualEnforcement ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN", payload: {},
            });
            return fail(403, "FORBIDDEN", "error.forbidden");
          }
        }

        const [targetMembership, existingFollow] = await Promise.all([
          repos.memberships.findByWorkspaceAndUser(
            project.workspaceId,
            targetUserId,
          ),
          repos.taskFollowers.find(task.id, targetUserId),
        ]);
        if (!targetMembership && !existingFollow) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const nowIso = deps.clock.now().toISOString();
        if (
          (targetUserId === actor.userId || existingFollow !== null) &&
          existingFollow?.state !== "unfollowed"
        ) {
          await repos.taskFollowers.setUnfollowed({
            taskId: task.id,
            workspaceId: project.workspaceId,
            userId: targetUserId,
            addedByUserId: actor.userId!,
            nowIso,
          });
          await emitFollowersUpdated(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            actor,
            taskId: task.id,
            targetUserId,
            state: "unfollowed",
          });
        }
        const { isFollowing, followers } = await hydrateFollowersResponse(
          repos,
          deps,
          project,
          task,
          actor.userId!,
        );
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            taskId: task.id,
            isFollowing,
            followers,
          },
        };
      });
    },
  };
}

export interface DueSoonSweepResult {
  createdCount: number;
  scannedTasks: number;
}

/**
 * Periodically creates idempotent `due_soon` inbox notifications (and optional
 * `due_reminder` emails) for incomplete tasks due today or tomorrow in each
 * workspace's configured timezone.
 */
async function processDueSoonCandidateInTx(
  repos: TransactionRepositories,
  deps: {
    idGenerator: IdGenerator;
    clock: Clock;
    authzEvaluator?: AuthorizationEvaluatorPort;
  },
  workspaceId: WorkspaceId,
  candidate: {
    taskId: TaskPublicId;
    version: number;
    title: string;
    assigneeId: UserId | null;
    dueOn: string;
  },
): Promise<number> {
  const taskRecord = await repos.tasks.findById(candidate.taskId);
  if (
    !taskRecord ||
    taskRecord.deletedAt !== null ||
    taskRecord.completedAt !== null ||
    taskRecord.dueOn !== candidate.dueOn
  ) {
    return 0;
  }
  const resolved = await resolveTaskEffectiveProject(repos, taskRecord);
  if (!resolved || resolved.project.workspaceId !== workspaceId) {
    return 0;
  }
  if (
    resolved.project.deletedAt !== null ||
    resolved.project.archivedAt !== null
  ) {
    return 0;
  }
  const followerIds =
    await repos.taskFollowers.listFollowingUserIdsByTask(taskRecord.id);
  const recipients: UserId[] = [];
  if (taskRecord.assigneeId) {
    const assigneeFollow = await repos.taskFollowers.find(
      taskRecord.id,
      taskRecord.assigneeId,
    );
    if (assigneeFollow?.state !== "unfollowed") {
      recipients.push(taskRecord.assigneeId);
    }
  }
  recipients.push(...followerIds);
  if (recipients.length === 0) {
    return 0;
  }

  const res = await notifyTaskRecipientsInTx(repos, deps, {
    workspaceId,
    project: resolved.project,
    task: {
      id: taskRecord.id,
      version: taskRecord.version,
      title: taskRecord.title,
      dueOn: taskRecord.dueOn,
    },
    actor: SYSTEM_DUE_SOON_ACTOR,
    kind: "due_soon",
    emailKind: null,
    recipientUserIds: recipients,
    title: taskRecord.title,
    bodyPreview: taskRecord.dueOn,
    dedupeKeyForUser: (userId) =>
      `due_soon:${taskRecord.id}:${taskRecord.dueOn}:${userId}`,
    entryPoint: "worker",
  });
  return res.createdInboxCount;
}

export async function runDueSoonNotifications(
  deps: {
    idGenerator: IdGenerator;
    clock: Clock;
    authzEvaluator?: AuthorizationEvaluatorPort;
    realtimeHub?: RealtimeHub;
    onWorkspaceError?: (workspaceId: WorkspaceId, err: unknown) => void;
  },
  uow: UnitOfWork,
): Promise<DueSoonSweepResult> {
  const BATCH_SIZE = 25;
  const now = deps.clock.now();
  let createdCount = 0;
  let scannedTasks = 0;

  const reportWorkspaceError = (workspaceId: WorkspaceId, err: unknown): void => {
    if (deps.onWorkspaceError) {
      deps.onWorkspaceError(workspaceId, err);
    } else {
      console.error(
        `[due-soon] Failed sweep for workspace ${workspaceId}:`,
        err,
      );
    }
  };

  const runRead = uow.runReadOnly ?? uow.run;
  const workspaces = await runRead((repos) =>
    repos.taskFollowers.listAllWorkspaceTimezones(),
  );

  for (const ws of workspaces) {
    try {
      let todayIso: string;
      try {
        const tz = ws.timezone || DEFAULT_WORKSPACE_TIMEZONE;
        todayIso = getZonedDateTimeParts(now, tz).isoDate;
      } catch {
        todayIso = getZonedDateTimeParts(now, DEFAULT_WORKSPACE_TIMEZONE).isoDate;
      }
      const tomorrowIso = addDaysToIsoDate(todayIso, 1);

      let after: { dueOn: string; taskId: TaskPublicId } | undefined;
      while (true) {
        const candidates = await runRead((repos) =>
          repos.taskFollowers.listDueSoonCandidateTasks(
            ws.workspaceId,
            [todayIso, tomorrowIso],
            { limit: BATCH_SIZE, ...(after ? { after } : {}) },
          ),
        );
        if (candidates.length === 0) {
          break;
        }
        const last = candidates[candidates.length - 1]!;
        const nextAfter =
          candidates.length === BATCH_SIZE
            ? { dueOn: last.dueOn, taskId: last.taskId }
            : undefined;

        let batchCreated = 0;
        try {
          batchCreated = await uow.run(async (repos) => {
            let wsCreated = 0;
            for (const candidate of candidates) {
              wsCreated += await processDueSoonCandidateInTx(
                repos,
                deps,
                ws.workspaceId,
                candidate,
              );
            }
            return wsCreated;
          });
        } catch (batchErr) {
          if (candidates.length === 1) {
            reportWorkspaceError(ws.workspaceId, batchErr);
          } else {
            // Isolate a persistently failing task by retrying each candidate in its own transaction.
            for (const candidate of candidates) {
              try {
                batchCreated += await uow.run((repos) =>
                  processDueSoonCandidateInTx(
                    repos,
                    deps,
                    ws.workspaceId,
                    candidate,
                  ),
                );
              } catch (taskErr) {
                reportWorkspaceError(ws.workspaceId, taskErr);
              }
            }
          }
        }

        scannedTasks += candidates.length;
        createdCount += batchCreated;
        if (batchCreated > 0 && deps.realtimeHub) {
          deps.realtimeHub.notify(ws.workspaceId);
        }
        if (!nextAfter) {
          break;
        }
        after = nextAfter;
      }
    } catch (err) {
      reportWorkspaceError(ws.workspaceId, err);
    }
  }

  return { createdCount, scannedTasks };
}

export type { ProjectId };
