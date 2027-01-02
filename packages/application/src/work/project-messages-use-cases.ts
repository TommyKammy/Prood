import {
  CONTRACT_VERSION,
  type ConvertProjectMessageToTaskRequest,
  type ConvertProjectMessageToTaskResponse,
  type CreateProjectMessageReplyRequest,
  type CreateProjectMessageRequest,
  type DeleteProjectMessageReplyResponse,
  type DeleteProjectMessageResponse,
  type ListProjectMessagesResponse,
  type PinProjectMessageRequest,
  type ProjectMessageAuthorDto,
  type ProjectMessageConvertedTaskDto,
  type ProjectMessageDetailResponse,
  type ProjectMessageDto,
  type ProjectMessageReactionMutationResponse,
  type ProjectMessageReplyDto,
  type ProjectMessageReplyResponse,
  type ProjectMessageResponse,
  type TaskReactionSummaryDto,
  type UpdateProjectMessageReplyRequest,
  type UpdateProjectMessageRequest,
} from "@prood/contracts";
import {
  canReadProject,
  canWriteProjectTasks,
  canonicalizeIdempotencyPayload,
  isValidEntityId,
  isValidReactionEmoji,
  normalizeDevPrefix,
  REACTION_EMOJIS,
  stripMarkdownForSnippet,
  validateProjectMessageBody,
  validateProjectMessageReplyBody,
  validateProjectMessageTitle,
  type AuditActorContext,
  type ProjectId,
  type ProjectMessageId,
  type ProjectMessageReplyId,
  type ProjectRole,
  type ReactionEmoji,
  type SectionId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { extractAndValidateMarkdownImageRefsInTx } from "../attachments.js";
import type {
  ProjectMessageListCursor,
  ProjectMessageReactionUserRow,
  ProjectMessageRecord,
  ProjectMessageReplyReactionUserRow,
  ProjectMessageReplyRecord,
  ProjectRecord,
  TaskRecord,
  TransactionRepositories,
  UserRecord,
} from "../persistence.js";
import {
  hydrateTasksCustomFieldsInTx,
  MAX_PARENT_HOPS,
  resolveActorProjectRole,
  resolveAssigneeDisplayNames,
  toTaskDto,
} from "../work-helpers.js";
import {
  fail,
  IdempotencyRaceRollbackError,
  ISO_DATE_REGEX,
  MAX_IDEMPOTENCY_RACE_RETRIES,
  RebalanceRequiredRetryError,
  RollbackWorkResultError,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";
import {
  isRecipientInAppKindEnabledInTx,
  resolveReadableMentionedUsersInTx,
} from "./task-followers-use-cases.js";
import type { CreateTaskInTxFn } from "./tasks-use-cases.js";

const DEFAULT_PAGE_LIMIT = 25;
const MAX_PAGE_LIMIT = 100;
const MAX_SAMPLE_USERS = 5;
const SNIPPET_MAX_LEN = 180;
const MAX_QUERY_LEN = 200;
const CONVERT_OPERATION = "project.message.convert" as const;

const EMOJI_ORDER = new Map<ReactionEmoji, number>(
  REACTION_EMOJIS.map((emoji, index) => [emoji, index]),
);

function makeSnippet(markdown: string): string {
  const plain = stripMarkdownForSnippet(markdown);
  if (plain.length <= SNIPPET_MAX_LEN) {
    return plain;
  }
  return `${plain.slice(0, SNIPPET_MAX_LEN - 1)}…`;
}

function encodeMessageCursor(cursor: ProjectMessageListCursor): string {
  return [
    cursor.isPinned ? "1" : "0",
    cursor.pinnedAt ?? "",
    cursor.createdAt,
    cursor.id,
  ].join("|");
}

function decodeMessageCursor(raw: string | null | undefined): ProjectMessageListCursor | null {
  if (!raw || typeof raw !== "string") {
    return null;
  }
  const parts = raw.split("|");
  if (parts.length !== 4) {
    return null;
  }
  const [pinFlag, pinnedAt, createdAt, id] = parts;
  if ((pinFlag !== "0" && pinFlag !== "1") || !createdAt || !id || !isValidEntityId("msg", id)) {
    return null;
  }
  if (pinFlag === "1" && !pinnedAt) {
    return null;
  }
  return {
    isPinned: pinFlag === "1",
    pinnedAt: pinFlag === "1" ? pinnedAt! : null,
    createdAt,
    id: id as ProjectMessageId,
  };
}

function aggregateReactions(
  rows: ReadonlyArray<{
    userId: UserId;
    displayName: string;
    emoji: ReactionEmoji;
    createdAt: string;
  }>,
  actorUserId: UserId | null,
): TaskReactionSummaryDto[] {
  const byEmoji = new Map<
    ReactionEmoji,
    {
      count: number;
      reactedByMe: boolean;
      sampleUsers: Array<{ id: UserId; displayName: string }>;
    }
  >();

  for (const row of rows) {
    let bucket = byEmoji.get(row.emoji);
    if (!bucket) {
      bucket = { count: 0, reactedByMe: false, sampleUsers: [] };
      byEmoji.set(row.emoji, bucket);
    }
    bucket.count += 1;
    if (actorUserId && row.userId === actorUserId) {
      bucket.reactedByMe = true;
    }
    if (bucket.sampleUsers.length < MAX_SAMPLE_USERS) {
      bucket.sampleUsers.push({ id: row.userId, displayName: row.displayName });
    }
  }

  return Array.from(byEmoji.entries())
    .sort((a, b) => (EMOJI_ORDER.get(a[0]) ?? 999) - (EMOJI_ORDER.get(b[0]) ?? 999))
    .map(([emoji, bucket]) => ({
      emoji,
      count: bucket.count,
      reactedByMe: bucket.reactedByMe,
      sampleUsers: bucket.sampleUsers,
    }));
}

function toAuthorDto(
  userId: UserId,
  usersById: Map<UserId, UserRecord>,
): ProjectMessageAuthorDto {
  const user = usersById.get(userId);
  return {
    id: userId,
    displayName: user?.displayName ?? "Unknown",
    ...(user?.email ? { email: user.email } : {}),
  };
}

function groupMessageReactions(
  rows: readonly ProjectMessageReactionUserRow[],
  actorUserId: UserId | null,
): Map<ProjectMessageId, TaskReactionSummaryDto[]> {
  const buckets = new Map<ProjectMessageId, ProjectMessageReactionUserRow[]>();
  for (const row of rows) {
    let list = buckets.get(row.messageId);
    if (!list) {
      list = [];
      buckets.set(row.messageId, list);
    }
    list.push(row);
  }
  const out = new Map<ProjectMessageId, TaskReactionSummaryDto[]>();
  for (const [id, list] of buckets.entries()) {
    out.set(id, aggregateReactions(list, actorUserId));
  }
  return out;
}

function groupReplyReactions(
  rows: readonly ProjectMessageReplyReactionUserRow[],
  actorUserId: UserId | null,
): Map<ProjectMessageReplyId, TaskReactionSummaryDto[]> {
  const buckets = new Map<ProjectMessageReplyId, ProjectMessageReplyReactionUserRow[]>();
  for (const row of rows) {
    let list = buckets.get(row.replyId);
    if (!list) {
      list = [];
      buckets.set(row.replyId, list);
    }
    list.push(row);
  }
  const out = new Map<ProjectMessageReplyId, TaskReactionSummaryDto[]>();
  for (const [id, list] of buckets.entries()) {
    out.set(id, aggregateReactions(list, actorUserId));
  }
  return out;
}

export function createProjectMessagesUseCases(
  runtime: WorkRuntime,
  createTaskInTx: CreateTaskInTxFn,
) {
  const {
    deps,
    trackedUow,
    resolveReadableProjectRefInTx,
    evaluateProjectAuthz,
    loadTaskContextInTx,
    appendOutbox,
    checkAuditBackpressure,
    rebalanceSiblingsInOwnTx,
  } = runtime;

  type MessageWrite = "create" | "update" | "pin" | "delete" | "reply.create" | "reply.update" | "reply.delete"
    | "reaction.add" | "reaction.remove" | "reply.reaction.add" | "reply.reaction.remove" | "convert";

  async function denyMessageWrite(
    repos: TransactionRepositories, actor: AuditActorContext, project: ProjectRecord,
    operation: MessageWrite, reasonCode: "FORBIDDEN" | "ACCESSKIT_DUAL_DENY" | "NOT_AUTHOR",
    target?: { type: "project_message" | "project_message_reply"; id: string },
  ) {
    await appendOutbox(repos, {
      workspaceId: project.workspaceId, projectId: project.id, actor,
      eventType: "project.message.write.denied", action: "project.message." + operation,
      targetType: target?.type ?? "project", targetId: target?.id ?? project.id,
      outcome: "denied", reasonCode, payload: {},
    });
  }

  async function resolveProjectAccessInTx<T>(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    projectRef: string,
    mode: "read" | MessageWrite,
  ): Promise<
    | { ok: true; project: ProjectRecord; role: ProjectRole; actorUserId: UserId }
    | { ok: false; result: WorkUseCaseResult<T> }
  > {
    if (!actor.userId) {
      return {
        ok: false,
        result: fail<T>(401, "UNAUTHORIZED", "error.unauthorized"),
      };
    }
    let project: ProjectRecord | null = null;
    let role: ProjectRole | null = null;
    const forUpdate = mode !== "read";
    if (isValidEntityId("prj", projectRef)) {
      const candidate = await repos.projects.findByIdIncludingLifecycle(
        projectRef,
        forUpdate,
      );
      if (!candidate || candidate.deletedAt !== null) {
        return {
          ok: false,
          result: fail<T>(404, "NOT_FOUND", "error.notFound"),
        };
      }
      const candidateRole = await resolveActorProjectRole(
        repos,
        actor.userId,
        candidate,
      );
      const readAuthz = await evaluateProjectAuthz(repos, actor, candidate, {
        resourceType: "project",
        resourceId: candidate.id,
        resourceVersion: candidate.version,
        action: "read",
        legacyAllowed: canReadProject(candidateRole) && candidateRole !== null,
        entryPoint: "api",
      });
      if (!readAuthz.allowed || candidateRole === null) {
        return {
          ok: false,
          result: fail<T>(404, "NOT_FOUND", "error.notFound"),
        };
      }
      project = candidate;
      role = candidateRole;
    } else {
      // L4: Resolve dev-prefix projects including archived ones so behavior matches ID lookups.
      const resolved = await resolveReadableProjectRefInTx<T>(
        repos,
        actor,
        projectRef,
        { action: "read", resourceType: "project" },
      );
      if (resolved.found) {
        project = forUpdate
          ? await repos.projects.findByIdIncludingLifecycle(resolved.project.id, true)
          : resolved.project;
        role = resolved.role;
      } else {
        const prefix = normalizeDevPrefix(projectRef);
        if (prefix) {
          const memberships = await repos.memberships.listSummariesForUser(actor.userId);
          const wsIds = memberships.map((m) => m.workspaceId);
          if (wsIds.length > 0) {
            const matches = await repos.issueKeys.findProjectIdsByWorkspacesAndPrefix(
              wsIds,
              prefix,
              { includeArchived: true },
            );
            const readable: Array<{ project: ProjectRecord; role: ProjectRole }> = [];
            for (const match of matches) {
              const candidate = await repos.projects.findByIdIncludingLifecycle(
                match.projectId,
                false,
              );
              if (
                !candidate ||
                candidate.deletedAt !== null ||
                candidate.workspaceId !== match.workspaceId
              ) {
                continue;
              }
              const candidateRole = await resolveActorProjectRole(
                repos,
                actor.userId,
                candidate,
              );
              const readAuthz = await evaluateProjectAuthz(repos, actor, candidate, {
                resourceType: "project",
                resourceId: candidate.id,
                resourceVersion: candidate.version,
                action: "read",
                legacyAllowed: canReadProject(candidateRole) && candidateRole !== null,
                entryPoint: "api",
              });
              if (readAuthz.allowed && candidateRole !== null) {
                readable.push({ project: candidate, role: candidateRole });
              }
            }
            if (readable.length > 1) {
              return {
                ok: false,
                result: fail<T>(409, "CONFLICT", "error.ambiguousProjectPrefix"),
              };
            }
            if (readable.length === 1) {
              project = forUpdate
                ? await repos.projects.findByIdIncludingLifecycle(
                    readable[0]!.project.id,
                    true,
                  )
                : readable[0]!.project;
              role = readable[0]!.role;
            }
          }
        }
        if (!project || role === null) {
          return { ok: false, result: resolved.failure };
        }
      }
    }
    if (!project || role === null || project.deletedAt !== null) {
      return {
        ok: false,
        result: fail<T>(404, "NOT_FOUND", "error.projectNotFound"),
      };
    }
    if (mode !== "read") {
      if (project.archivedAt !== null) {
        return {
          ok: false,
          result: fail<T>(409, "CONFLICT", "error.projectArchived"),
        };
      }
      const writeAuthz = await evaluateProjectAuthz(repos, actor, project, {
        resourceType: "project",
        resourceId: project.id,
        resourceVersion: project.version,
        action: "write",
        legacyAllowed: canWriteProjectTasks(role),
        entryPoint: "api",
      });
      if (!writeAuthz.allowed) {
        // No message has been resolved. Do not record a caller-provided ID.
        await denyMessageWrite(repos, actor, project, mode,
          writeAuthz.deniedByDualEnforcement ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN");
        return {
          ok: false,
          result: fail<T>(403, "FORBIDDEN", "error.forbidden"),
        };
      }
    }
    return { ok: true, project, role, actorUserId: actor.userId };
  }

  async function resolveTaskProjectIncludingLifecycle(
    repos: TransactionRepositories,
    task: TaskRecord,
  ): Promise<ProjectRecord | null> {
    let current: TaskRecord | null = task;
    const visited = new Set<string>();
    for (let hop = 0; hop < MAX_PARENT_HOPS && current; hop += 1) {
      if (current.projectId) {
        const proj = await repos.projects.findByIdIncludingLifecycle(
          current.projectId,
          false,
        );
        return proj && proj.deletedAt === null ? proj : null;
      }
      if (!current.parentTaskId || visited.has(current.parentTaskId)) {
        return null;
      }
      visited.add(current.parentTaskId);
      current = await repos.tasks.findByIdIncludingDeleted(current.parentTaskId);
    }
    return null;
  }

  async function hydrateConvertedTasks(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    taskIds: readonly TaskPublicId[],
  ): Promise<Map<TaskPublicId, ProjectMessageConvertedTaskDto>> {
    const unique = Array.from(new Set(taskIds));
    const map = new Map<TaskPublicId, ProjectMessageConvertedTaskDto>();
    if (unique.length === 0) return map;
    // H2 + L2: Include deleted tasks so UI shows "Linked task deleted", while
    // re-checking live read authorization on each task's effective project so
    // moving a task to a private project never leaks its title or issue key.
    const issueKeys = await repos.issueKeys.findByTaskIds(unique);
    for (const taskId of unique) {
      const task = await repos.tasks.findByIdIncludingDeleted(taskId);
      if (!task) continue;
      const effectiveProject = await resolveTaskProjectIncludingLifecycle(repos, task);
      if (!effectiveProject) continue;
      const taskRole = await resolveActorProjectRole(
        repos,
        actor.userId,
        effectiveProject,
      );
      const readAuthz = await evaluateProjectAuthz(repos, actor, effectiveProject, {
        resourceType: "task",
        resourceId: task.id,
        resourceVersion: task.version,
        action: "read",
        legacyAllowed: canReadProject(taskRole),
        entryPoint: "list",
      });
      if (!readAuthz.allowed) continue;
      const ik = issueKeys.get(task.id);
      const isDeleted = task.deletedAt !== null;
      map.set(task.id, {
        id: task.id,
        issueKey: ik ? `${ik.currentPrefix}-${ik.issueNumber}` : null,
        title: isDeleted ? "" : task.title,
        deleted: isDeleted,
      });
    }
    return map;
  }

  async function hydrateMessages(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    messages: readonly ProjectMessageRecord[],
    role: ProjectRole,
    actorUserId: UserId,
  ): Promise<ProjectMessageDto[]> {
    if (messages.length === 0) return [];
    const messageIds = messages.map((m) => m.id);
    const userIds = new Set<UserId>();
    const taskIds: TaskPublicId[] = [];
    for (const m of messages) {
      userIds.add(m.authorUserId);
      if (m.pinnedByUserId) userIds.add(m.pinnedByUserId);
      if (m.convertedTaskId) taskIds.push(m.convertedTaskId);
    }
    const [usersById, stats, reactionRows, convertedMap] = await Promise.all([
      repos.users.findByIds(Array.from(userIds)),
      repos.projectMessages.listReplyStatsByMessageIds(messageIds),
      repos.projectMessages.listMessageReactionsByMessageIds(messageIds),
      hydrateConvertedTasks(repos, actor, taskIds),
    ]);
    const statsByMsg = new Map(stats.map((s) => [s.messageId, s]));
    const reactionsByMsg = groupMessageReactions(reactionRows, actorUserId);
    const canWrite = canWriteProjectTasks(role);

    return messages.map((m) => {
      const st = statsByMsg.get(m.id);
      const isOwnerOrAdmin = m.authorUserId === actorUserId || role === "admin";
      return {
        id: m.id,
        projectId: m.projectId,
        workspaceId: m.workspaceId,
        author: toAuthorDto(m.authorUserId, usersById),
        title: m.title,
        body: m.body,
        pinnedAt: m.pinnedAt,
        pinnedBy: m.pinnedByUserId ? toAuthorDto(m.pinnedByUserId, usersById) : null,
        convertedTask: m.convertedTaskId
          ? (convertedMap.get(m.convertedTaskId) ?? null)
          : null,
        replyCount: st?.replyCount ?? 0,
        lastReplyAt: st?.lastReplyAt ?? null,
        reactions: reactionsByMsg.get(m.id) ?? [],
        version: m.version,
        canEdit: canWrite && isOwnerOrAdmin,
        canDelete: canWrite && isOwnerOrAdmin,
        canPin: canWrite,
        createdAt: m.createdAt,
        updatedAt: m.updatedAt,
      };
    });
  }

  async function hydrateReplies(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    messageId: ProjectMessageId,
    replies: readonly ProjectMessageReplyRecord[],
    role: ProjectRole,
    actorUserId: UserId,
  ): Promise<ProjectMessageReplyDto[]> {
    if (replies.length === 0) return [];
    const userIds = Array.from(new Set(replies.map((r) => r.authorUserId)));
    const taskIds: TaskPublicId[] = [];
    for (const r of replies) {
      if (r.convertedTaskId) taskIds.push(r.convertedTaskId);
    }
    const [usersById, reactionRows, convertedMap] = await Promise.all([
      repos.users.findByIds(userIds),
      repos.projectMessages.listReplyReactionsByMessageId(messageId),
      hydrateConvertedTasks(repos, actor, taskIds),
    ]);
    const reactionsByReply = groupReplyReactions(reactionRows, actorUserId);
    const canWrite = canWriteProjectTasks(role);

    return replies.map((r) => {
      const isOwnerOrAdmin = r.authorUserId === actorUserId || role === "admin";
      return {
        id: r.id,
        messageId: r.messageId,
        projectId: r.projectId,
        workspaceId: r.workspaceId,
        author: toAuthorDto(r.authorUserId, usersById),
        body: r.body,
        convertedTask: r.convertedTaskId
          ? (convertedMap.get(r.convertedTaskId) ?? null)
          : null,
        reactions: reactionsByReply.get(r.id) ?? [],
        version: r.version,
        canEdit: canWrite && isOwnerOrAdmin,
        canDelete: canWrite && isOwnerOrAdmin,
        createdAt: r.createdAt,
        updatedAt: r.updatedAt,
      };
    });
  }

  async function notifyMessageRecipientsInTx(
    repos: TransactionRepositories,
    input: {
      actor: AuditActorContext;
      project: ProjectRecord;
      message: ProjectMessageRecord;
      reply: ProjectMessageReplyRecord | null;
      body: string;
      previousBody?: string;
      nowIso: string;
      includeParticipants: boolean;
    },
  ): Promise<void> {
    // M6: Project message notifications are intentionally in-app only in Phase 30 PR-B
    // because email_notifications does not yet carry a message_id column/deep-link template.
    const actorUserId = input.actor.userId;
    if (!actorUserId) return;

    const mentionedUsers = await resolveReadableMentionedUsersInTx(
      repos,
      input.project.workspaceId,
      input.project,
      input.body,
      { authzEvaluator: deps.authzEvaluator },
    );
    // M5: On edits, only notify newly added mentions.
    const previousMentionSet =
      input.previousBody !== undefined
        ? new Set(
            await resolveReadableMentionedUsersInTx(
              repos,
              input.project.workspaceId,
              input.project,
              input.previousBody,
              { authzEvaluator: deps.authzEvaluator },
            ),
          )
        : null;
    const mentionedSet = new Set<UserId>();
    const snippet = makeSnippet(input.body);

    for (const userId of mentionedUsers) {
      if (userId === actorUserId) continue;
      if (previousMentionSet && previousMentionSet.has(userId)) continue;
      mentionedSet.add(userId);
      const enabled = await isRecipientInAppKindEnabledInTx(
        repos,
        input.project.workspaceId,
        userId,
        "mention",
      );
      if (!enabled) continue;
      // Keep dedupeKey version-independent so repeated edits never duplicate mention alerts.
      const dedupeKey = input.reply
        ? `msg_reply_mention:${input.reply.id}:${userId}`
        : `msg_mention:${input.message.id}:${userId}`;
      const inboxItem = await repos.inboxItems.createIfAbsent({
        id: deps.idGenerator.next("ibx"),
        workspaceId: input.project.workspaceId,
        recipientUserId: userId,
        kind: "mention",
        actorUserId,
        projectId: input.project.id,
        taskId: null,
        commentId: null,
        approvalId: null,
        messageId: input.message.id,
        replyId: input.reply?.id ?? null,
        title: input.message.title,
        bodyPreview: snippet,
        dedupeKey,
        createdAt: input.nowIso,
      });
      if (inboxItem) {
        await appendOutbox(repos, {
          actor: input.actor,
          eventType: "inbox.created",
          action: "inbox.create",
          reasonCode: null,
          targetType: "inbox_item",
          targetId: inboxItem.id,
          workspaceId: input.project.workspaceId,
          projectId: input.project.id,
          outcome: "succeeded",
          payload: {
            recipientUserId: userId,
            kind: "mention",
            messageId: input.message.id,
            ...(input.reply ? { replyId: input.reply.id } : {}),
          },
        });
      }
    }

    if (!input.includeParticipants || !input.reply) return;

    const participants = await repos.projectMessages.listParticipantUserIds(
      input.message.id,
    );
    for (const userId of participants) {
      if (userId === actorUserId || mentionedSet.has(userId)) continue;
      const participantRole = await resolveActorProjectRole(
        repos,
        userId,
        input.project,
      );
      // L6: Evaluate read authorization (including AccessKit) per recipient before storing previews.
      const participantRead = await evaluateProjectAuthz(
        repos,
        { userId, actorType: "user", channel: "web" },
        input.project,
        {
          resourceType: "project",
          resourceId: input.project.id,
          resourceVersion: input.project.version,
          action: "read",
          legacyAllowed: canReadProject(participantRole),
          entryPoint: "list",
        },
      );
      if (!participantRead.allowed || !canReadProject(participantRole)) continue;
      const enabled = await isRecipientInAppKindEnabledInTx(
        repos,
        input.project.workspaceId,
        userId,
        "project_message",
      );
      if (!enabled) continue;
      const inboxItem = await repos.inboxItems.createIfAbsent({
        id: deps.idGenerator.next("ibx"),
        workspaceId: input.project.workspaceId,
        recipientUserId: userId,
        kind: "project_message",
        actorUserId,
        projectId: input.project.id,
        taskId: null,
        commentId: null,
        approvalId: null,
        messageId: input.message.id,
        replyId: input.reply.id,
        title: input.message.title,
        bodyPreview: snippet,
        dedupeKey: `msg_reply:${input.reply.id}:${userId}`,
        createdAt: input.nowIso,
      });
      if (inboxItem) {
        await appendOutbox(repos, {
          actor: input.actor,
          eventType: "inbox.created",
          action: "inbox.create",
          reasonCode: null,
          targetType: "inbox_item",
          targetId: inboxItem.id,
          workspaceId: input.project.workspaceId,
          projectId: input.project.id,
          outcome: "succeeded",
          payload: {
            recipientUserId: userId,
            kind: "project_message",
            messageId: input.message.id,
            replyId: input.reply.id,
          },
        });
      }
    }
  }

  return {
    async listProjectMessages(
      actor: AuditActorContext,
      projectRef: string,
      input: {
        pinnedOnly?: boolean;
        q?: string;
        limit?: number;
        cursor?: string | null;
      } = {},
    ): Promise<WorkUseCaseResult<ListProjectMessagesResponse>> {
      const limit = Math.max(
        1,
        Math.min(Math.floor(input.limit ?? DEFAULT_PAGE_LIMIT), MAX_PAGE_LIMIT),
      );
      if (input.q !== undefined && input.q.trim().length > MAX_QUERY_LEN) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const cursor = decodeMessageCursor(input.cursor);
      if (input.cursor && !cursor) {
        return fail(400, "VALIDATION_ERROR", "error.invalidCursor");
      }

      const runRead = trackedUow.runReadOnly ?? trackedUow.run;
      return runRead(async (repos) => {
        const access = await resolveProjectAccessInTx<ListProjectMessagesResponse>(
          repos,
          actor,
          projectRef,
          "read",
        );
        if (!access.ok) return access.result;

        const rows = await repos.projectMessages.listByProject({
          projectId: access.project.id,
          ...(input.pinnedOnly !== undefined ? { pinnedOnly: input.pinnedOnly } : {}),
          ...(input.q !== undefined ? { query: input.q } : {}),
          ...(cursor ? { cursor } : {}),
          limit: limit + 1,
        });
        const hasMore = rows.length > limit;
        const page = hasMore ? rows.slice(0, limit) : rows;
        const items = await hydrateMessages(
          repos,
          actor,
          page,
          access.role,
          access.actorUserId,
        );
        const last = page[page.length - 1];
        const nextCursor =
          hasMore && last
            ? encodeMessageCursor({
                isPinned: last.pinnedAt !== null,
                pinnedAt: last.pinnedAt,
                createdAt: last.createdAt,
                id: last.id,
              })
            : null;
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            items,
            nextCursor,
          },
        };
      });
    },

    async getProjectMessageDetail(
      actor: AuditActorContext,
      projectRef: string,
      messageId: string,
    ): Promise<WorkUseCaseResult<ProjectMessageDetailResponse>> {
      if (!isValidEntityId("msg", messageId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const runRead = trackedUow.runReadOnly ?? trackedUow.run;
      return runRead(async (repos) => {
        const access = await resolveProjectAccessInTx<ProjectMessageDetailResponse>(
          repos,
          actor,
          projectRef,
          "read",
        );
        if (!access.ok) return access.result;

        const message = await repos.projectMessages.findById(
          messageId as ProjectMessageId,
        );
        if (
          !message ||
          message.deletedAt !== null ||
          message.projectId !== access.project.id
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const replies = await repos.projectMessages.listRepliesByMessage(message.id);
        const [messageDtos, replyDtos] = await Promise.all([
          hydrateMessages(repos, actor, [message], access.role, access.actorUserId),
          hydrateReplies(repos, actor, message.id, replies, access.role, access.actorUserId),
        ]);
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            message: messageDtos[0]!,
            replies: replyDtos,
          },
        };
      });
    },

    async createProjectMessage(
      actor: AuditActorContext,
      projectRef: string,
      input: CreateProjectMessageRequest,
    ): Promise<WorkUseCaseResult<ProjectMessageResponse>> {
      const titleRes = validateProjectMessageTitle(input?.title);
      if (!titleRes.ok) {
        return fail(400, "VALIDATION_ERROR", "error.invalidTitle");
      }
      const bodyRes = validateProjectMessageBody(input?.body);
      if (!bodyRes.ok) {
        return fail(400, "VALIDATION_ERROR", "error.invalidBody");
      }

      return trackedUow.run(async (repos) => {
        const access = await resolveProjectAccessInTx<ProjectMessageResponse>(
          repos,
          actor,
          projectRef,
          "create",
        );
        if (!access.ok) return access.result;

        // M7: Validate Markdown image references up front so task conversion cannot fail later with 422.
        const mediaViolation = await extractAndValidateMarkdownImageRefsInTx(
          repos,
          actor,
          access.project.workspaceId,
          "",
          bodyRes.body,
          deps.authzEvaluator,
        );
        if (mediaViolation) {
          return fail(422, "INVALID_MEDIA_REFERENCE", "error.invalidMediaReference", {
            details: { reason: mediaViolation },
          });
        }

        const nowIso = deps.clock.now().toISOString();
        const created = await repos.projectMessages.create({
          id: deps.idGenerator.next("msg"),
          workspaceId: access.project.workspaceId,
          projectId: access.project.id,
          authorUserId: access.actorUserId,
          title: titleRes.title,
          body: bodyRes.body,
          createdAt: nowIso,
        });
        await appendOutbox(repos, {
          actor,
          eventType: "project.message.created",
          action: "project.message.create",
          reasonCode: null,
          targetType: "project_message",
          targetId: created.id,
          workspaceId: access.project.workspaceId,
          projectId: access.project.id,
          outcome: "succeeded",
          payload: {
            messageId: created.id,
            version: created.version,
          },
        });
        await notifyMessageRecipientsInTx(repos, {
          actor,
          project: access.project,
          message: created,
          reply: null,
          body: created.body,
          nowIso,
          includeParticipants: false,
        });
        const [dto] = await hydrateMessages(
          repos,
          actor,
          [created],
          access.role,
          access.actorUserId,
        );
        return {
          ok: true,
          data: { contractVersion: CONTRACT_VERSION, message: dto! },
        };
      });
    },

    async updateProjectMessage(
      actor: AuditActorContext,
      projectRef: string,
      messageId: string,
      input: UpdateProjectMessageRequest,
    ): Promise<WorkUseCaseResult<ProjectMessageResponse>> {
      if (!isValidEntityId("msg", messageId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        !Number.isInteger(input?.expectedVersion) ||
        input.expectedVersion < 1
      ) {
        return fail(400, "VALIDATION_ERROR", "error.invalidVersion");
      }
      let nextTitle: string | undefined;
      if (input.title !== undefined) {
        const res = validateProjectMessageTitle(input.title);
        if (!res.ok) return fail(400, "VALIDATION_ERROR", "error.invalidTitle");
        nextTitle = res.title;
      }
      let nextBody: string | undefined;
      if (input.body !== undefined) {
        const res = validateProjectMessageBody(input.body);
        if (!res.ok) return fail(400, "VALIDATION_ERROR", "error.invalidBody");
        nextBody = res.body;
      }
      if (nextTitle === undefined && nextBody === undefined) {
        return fail(400, "VALIDATION_ERROR", "error.invalidRequest");
      }

      return trackedUow.run(async (repos) => {
        const access = await resolveProjectAccessInTx<ProjectMessageResponse>(
          repos,
          actor,
          projectRef,
          "update",
        );
        if (!access.ok) return access.result;

        const existing = await repos.projectMessages.findById(
          messageId as ProjectMessageId,
        );
        if (
          !existing ||
          existing.deletedAt !== null ||
          existing.projectId !== access.project.id
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (
          existing.authorUserId !== access.actorUserId &&
          access.role !== "admin"
        ) {
          await denyMessageWrite(repos, actor, access.project, "update", "NOT_AUTHOR",
            { type: "project_message", id: existing.id });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (nextBody !== undefined) {
          const mediaViolation = await extractAndValidateMarkdownImageRefsInTx(
            repos,
            actor,
            access.project.workspaceId,
            existing.body,
            nextBody,
            deps.authzEvaluator,
          );
          if (mediaViolation) {
            return fail(422, "INVALID_MEDIA_REFERENCE", "error.invalidMediaReference", {
              details: { reason: mediaViolation },
            });
          }
        }
        const nowIso = deps.clock.now().toISOString();
        const updated = await repos.projectMessages.update({
          id: existing.id,
          expectedVersion: input.expectedVersion,
          ...(nextTitle !== undefined ? { title: nextTitle } : {}),
          ...(nextBody !== undefined ? { body: nextBody } : {}),
          updatedAt: nowIso,
        });
        if (!updated.ok) {
          if (updated.reason === "NOT_FOUND") {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          return fail(
            409,
            "VERSION_CONFLICT",
            "error.versionConflict",
            { currentVersion: updated.currentVersion },
          );
        }
        if (nextTitle !== undefined) {
          // L8: Keep inbox notification titles in sync on rename/redaction.
          await repos.inboxItems.updateTitleByMessageId(existing.id, nextTitle);
        }
        if (nextBody !== undefined) {
          await repos.inboxItems.updateBodyPreviewByMessageId(
            existing.id,
            makeSnippet(nextBody),
          );
          // M5: Notify newly added mentions introduced during edit.
          await notifyMessageRecipientsInTx(repos, {
            actor,
            project: access.project,
            message: updated.record,
            reply: null,
            body: nextBody,
            previousBody: existing.body,
            nowIso,
            includeParticipants: false,
          });
        }
        await appendOutbox(repos, {
          actor,
          eventType: "project.message.updated",
          action: "project.message.update",
          reasonCode: null,
          targetType: "project_message",
          targetId: updated.record.id,
          workspaceId: access.project.workspaceId,
          projectId: access.project.id,
          outcome: "succeeded",
          payload: {
            messageId: updated.record.id,
            version: updated.record.version,
          },
        });
        const [dto] = await hydrateMessages(
          repos,
          actor,
          [updated.record],
          access.role,
          access.actorUserId,
        );
        return {
          ok: true,
          data: { contractVersion: CONTRACT_VERSION, message: dto! },
        };
      });
    },

    async pinProjectMessage(
      actor: AuditActorContext,
      projectRef: string,
      messageId: string,
      input: PinProjectMessageRequest,
    ): Promise<WorkUseCaseResult<ProjectMessageResponse>> {
      if (!isValidEntityId("msg", messageId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        !Number.isInteger(input?.expectedVersion) ||
        input.expectedVersion < 1 ||
        typeof input?.pinned !== "boolean"
      ) {
        return fail(400, "VALIDATION_ERROR", "error.invalidRequest");
      }

      return trackedUow.run(async (repos) => {
        const access = await resolveProjectAccessInTx<ProjectMessageResponse>(
          repos,
          actor,
          projectRef,
          "pin",
        );
        if (!access.ok) return access.result;

        const existing = await repos.projectMessages.findById(
          messageId as ProjectMessageId,
        );
        if (
          !existing ||
          existing.deletedAt !== null ||
          existing.projectId !== access.project.id
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const nowIso = deps.clock.now().toISOString();
        const updated = await repos.projectMessages.setPinned({
          id: existing.id,
          expectedVersion: input.expectedVersion,
          pinnedAt: input.pinned ? nowIso : null,
          pinnedByUserId: input.pinned ? access.actorUserId : null,
          updatedAt: nowIso,
        });
        if (!updated.ok) {
          if (updated.reason === "NOT_FOUND") {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          return fail(
            409,
            "VERSION_CONFLICT",
            "error.versionConflict",
            { currentVersion: updated.currentVersion },
          );
        }
        await appendOutbox(repos, {
          actor,
          eventType: "project.message.updated",
          action: "project.message.update",
          reasonCode: null,
          targetType: "project_message",
          targetId: updated.record.id,
          workspaceId: access.project.workspaceId,
          projectId: access.project.id,
          outcome: "succeeded",
          payload: {
            messageId: updated.record.id,
            version: updated.record.version,
          },
        });
        const [dto] = await hydrateMessages(
          repos,
          actor,
          [updated.record],
          access.role,
          access.actorUserId,
        );
        return {
          ok: true,
          data: { contractVersion: CONTRACT_VERSION, message: dto! },
        };
      });
    },

    async deleteProjectMessage(
      actor: AuditActorContext,
      projectRef: string,
      messageId: string,
      expectedVersion: number,
    ): Promise<WorkUseCaseResult<DeleteProjectMessageResponse>> {
      if (!isValidEntityId("msg", messageId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
        return fail(400, "VALIDATION_ERROR", "error.invalidVersion");
      }
      const bp = await checkAuditBackpressure<DeleteProjectMessageResponse>(
        "project.message.delete",
      );
      if (bp) return bp;

      return trackedUow.run(async (repos) => {
        const access = await resolveProjectAccessInTx<DeleteProjectMessageResponse>(
          repos,
          actor,
          projectRef,
          "delete",
        );
        if (!access.ok) return access.result;

        const existing = await repos.projectMessages.findById(
          messageId as ProjectMessageId,
        );
        if (
          !existing ||
          existing.deletedAt !== null ||
          existing.projectId !== access.project.id
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (
          existing.authorUserId !== access.actorUserId &&
          access.role !== "admin"
        ) {
          await denyMessageWrite(repos, actor, access.project, "delete", "NOT_AUTHOR",
            { type: "project_message", id: existing.id });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const nowIso = deps.clock.now().toISOString();
        const deleted = await repos.projectMessages.softDelete({
          id: existing.id,
          expectedVersion,
          deletedAt: nowIso,
        });
        if (!deleted.ok) {
          if (deleted.reason === "NOT_FOUND") {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          return fail(
            409,
            "VERSION_CONFLICT",
            "error.versionConflict",
            { currentVersion: deleted.currentVersion },
          );
        }
        // Scrub message & all reply snippets from inbox_items to avoid leaking deleted text.
        await repos.inboxItems.clearBodyPreviewByMessageId(existing.id);
        const replies = await repos.projectMessages.listRepliesByMessage(existing.id);
        for (const r of replies) {
          await repos.inboxItems.clearBodyPreviewByReplyId(r.id);
        }
        await appendOutbox(repos, {
          actor,
          eventType: "project.message.deleted",
          action: "project.message.delete",
          reasonCode: null,
          targetType: "project_message",
          targetId: existing.id,
          workspaceId: access.project.workspaceId,
          projectId: access.project.id,
          outcome: "succeeded",
          payload: {
            messageId: existing.id,
            version: deleted.record.version,
          },
        });
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            messageId: existing.id,
            deletedAt: nowIso,
          },
        };
      });
    },

    async createProjectMessageReply(
      actor: AuditActorContext,
      projectRef: string,
      messageId: string,
      input: CreateProjectMessageReplyRequest,
    ): Promise<WorkUseCaseResult<ProjectMessageReplyResponse>> {
      if (!isValidEntityId("msg", messageId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const bodyRes = validateProjectMessageReplyBody(input?.body);
      if (!bodyRes.ok) {
        return fail(400, "VALIDATION_ERROR", "error.invalidBody");
      }

      return trackedUow.run(async (repos) => {
        const access = await resolveProjectAccessInTx<ProjectMessageReplyResponse>(
          repos,
          actor,
          projectRef,
          "reply.create",
        );
        if (!access.ok) return access.result;

        const message = await repos.projectMessages.findById(
          messageId as ProjectMessageId,
        );
        if (
          !message ||
          message.deletedAt !== null ||
          message.projectId !== access.project.id
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const mediaViolation = await extractAndValidateMarkdownImageRefsInTx(
          repos,
          actor,
          access.project.workspaceId,
          "",
          bodyRes.body,
          deps.authzEvaluator,
        );
        if (mediaViolation) {
          return fail(422, "INVALID_MEDIA_REFERENCE", "error.invalidMediaReference", {
            details: { reason: mediaViolation },
          });
        }
        const nowIso = deps.clock.now().toISOString();
        const created = await repos.projectMessages.createReply({
          id: deps.idGenerator.next("mry"),
          messageId: message.id,
          workspaceId: access.project.workspaceId,
          projectId: access.project.id,
          authorUserId: access.actorUserId,
          body: bodyRes.body,
          createdAt: nowIso,
        });
        await appendOutbox(repos, {
          actor,
          eventType: "project.message.reply.created",
          action: "project.message.reply.create",
          reasonCode: null,
          targetType: "project_message",
          targetId: message.id,
          workspaceId: access.project.workspaceId,
          projectId: access.project.id,
          outcome: "succeeded",
          payload: {
            messageId: message.id,
            replyId: created.id,
            version: created.version,
          },
        });
        await notifyMessageRecipientsInTx(repos, {
          actor,
          project: access.project,
          message,
          reply: created,
          body: created.body,
          nowIso,
          includeParticipants: true,
        });
        const [dto] = await hydrateReplies(
          repos,
          actor,
          message.id,
          [created],
          access.role,
          access.actorUserId,
        );
        return {
          ok: true,
          data: { contractVersion: CONTRACT_VERSION, reply: dto! },
        };
      });
    },

    async updateProjectMessageReply(
      actor: AuditActorContext,
      projectRef: string,
      messageId: string,
      replyId: string,
      input: UpdateProjectMessageReplyRequest,
    ): Promise<WorkUseCaseResult<ProjectMessageReplyResponse>> {
      if (!isValidEntityId("msg", messageId) || !isValidEntityId("mry", replyId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        !Number.isInteger(input?.expectedVersion) ||
        input.expectedVersion < 1
      ) {
        return fail(400, "VALIDATION_ERROR", "error.invalidVersion");
      }
      const bodyRes = validateProjectMessageReplyBody(input?.body);
      if (!bodyRes.ok) {
        return fail(400, "VALIDATION_ERROR", "error.invalidBody");
      }

      return trackedUow.run(async (repos) => {
        const access = await resolveProjectAccessInTx<ProjectMessageReplyResponse>(
          repos,
          actor,
          projectRef,
          "reply.update",
        );
        if (!access.ok) return access.result;

        const message = await repos.projectMessages.findById(
          messageId as ProjectMessageId,
        );
        if (
          !message ||
          message.deletedAt !== null ||
          message.projectId !== access.project.id
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const existing = await repos.projectMessages.findReplyById(
          replyId as ProjectMessageReplyId,
        );
        if (
          !existing ||
          existing.deletedAt !== null ||
          existing.messageId !== message.id
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (
          existing.authorUserId !== access.actorUserId &&
          access.role !== "admin"
        ) {
          await denyMessageWrite(repos, actor, access.project, "reply.update", "NOT_AUTHOR",
            { type: "project_message_reply", id: existing.id });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const mediaViolation = await extractAndValidateMarkdownImageRefsInTx(
          repos,
          actor,
          access.project.workspaceId,
          existing.body,
          bodyRes.body,
          deps.authzEvaluator,
        );
        if (mediaViolation) {
          return fail(422, "INVALID_MEDIA_REFERENCE", "error.invalidMediaReference", {
            details: { reason: mediaViolation },
          });
        }
        const nowIso = deps.clock.now().toISOString();
        const updated = await repos.projectMessages.updateReply({
          id: existing.id,
          expectedVersion: input.expectedVersion,
          body: bodyRes.body,
          updatedAt: nowIso,
        });
        if (!updated.ok) {
          if (updated.reason === "NOT_FOUND") {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          return fail(
            409,
            "VERSION_CONFLICT",
            "error.versionConflict",
            { currentVersion: updated.currentVersion },
          );
        }
        await repos.inboxItems.updateBodyPreviewByReplyId(
          existing.id,
          makeSnippet(bodyRes.body),
        );
        await notifyMessageRecipientsInTx(repos, {
          actor,
          project: access.project,
          message,
          reply: updated.record,
          body: bodyRes.body,
          previousBody: existing.body,
          nowIso,
          includeParticipants: false,
        });
        await appendOutbox(repos, {
          actor,
          eventType: "project.message.reply.updated",
          action: "project.message.reply.update",
          reasonCode: null,
          targetType: "project_message",
          targetId: message.id,
          workspaceId: access.project.workspaceId,
          projectId: access.project.id,
          outcome: "succeeded",
          payload: {
            messageId: message.id,
            replyId: existing.id,
            version: updated.record.version,
          },
        });
        const [dto] = await hydrateReplies(
          repos,
          actor,
          message.id,
          [updated.record],
          access.role,
          access.actorUserId,
        );
        return {
          ok: true,
          data: { contractVersion: CONTRACT_VERSION, reply: dto! },
        };
      });
    },

    async deleteProjectMessageReply(
      actor: AuditActorContext,
      projectRef: string,
      messageId: string,
      replyId: string,
      expectedVersion: number,
    ): Promise<WorkUseCaseResult<DeleteProjectMessageReplyResponse>> {
      if (!isValidEntityId("msg", messageId) || !isValidEntityId("mry", replyId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
        return fail(400, "VALIDATION_ERROR", "error.invalidVersion");
      }
      const bp = await checkAuditBackpressure<DeleteProjectMessageReplyResponse>(
        "project.message.delete",
      );
      if (bp) return bp;

      return trackedUow.run(async (repos) => {
        const access = await resolveProjectAccessInTx<DeleteProjectMessageReplyResponse>(
          repos,
          actor,
          projectRef,
          "reply.delete",
        );
        if (!access.ok) return access.result;

        const message = await repos.projectMessages.findById(
          messageId as ProjectMessageId,
        );
        if (
          !message ||
          message.deletedAt !== null ||
          message.projectId !== access.project.id
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const existing = await repos.projectMessages.findReplyById(
          replyId as ProjectMessageReplyId,
        );
        if (
          !existing ||
          existing.deletedAt !== null ||
          existing.messageId !== message.id
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (
          existing.authorUserId !== access.actorUserId &&
          access.role !== "admin"
        ) {
          await denyMessageWrite(repos, actor, access.project, "reply.delete", "NOT_AUTHOR",
            { type: "project_message_reply", id: existing.id });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const nowIso = deps.clock.now().toISOString();
        const deleted = await repos.projectMessages.softDeleteReply({
          id: existing.id,
          expectedVersion,
          deletedAt: nowIso,
        });
        if (!deleted.ok) {
          if (deleted.reason === "NOT_FOUND") {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          return fail(
            409,
            "VERSION_CONFLICT",
            "error.versionConflict",
            { currentVersion: deleted.currentVersion },
          );
        }
        await repos.inboxItems.clearBodyPreviewByReplyId(existing.id);
        await appendOutbox(repos, {
          actor,
          eventType: "project.message.reply.deleted",
          action: "project.message.reply.delete",
          reasonCode: null,
          targetType: "project_message",
          targetId: message.id,
          workspaceId: access.project.workspaceId,
          projectId: access.project.id,
          outcome: "succeeded",
          payload: {
            messageId: message.id,
            replyId: existing.id,
            version: deleted.record.version,
          },
        });
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            messageId: message.id,
            replyId: existing.id,
            deletedAt: nowIso,
          },
        };
      });
    },

    async addProjectMessageReaction(
      actor: AuditActorContext,
      projectRef: string,
      messageId: string,
      emoji: string,
    ): Promise<WorkUseCaseResult<ProjectMessageReactionMutationResponse>> {
      if (!isValidEntityId("msg", messageId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (!isValidReactionEmoji(emoji)) {
        return fail(400, "VALIDATION_ERROR", "error.invalidReactionEmoji");
      }
      return trackedUow.run(async (repos) => {
        const access = await resolveProjectAccessInTx<ProjectMessageReactionMutationResponse>(
          repos,
          actor,
          projectRef,
          "reaction.add",
        );
        if (!access.ok) return access.result;

        const message = await repos.projectMessages.findById(
          messageId as ProjectMessageId,
        );
        if (
          !message ||
          message.deletedAt !== null ||
          message.projectId !== access.project.id
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const inserted = await repos.projectMessages.addMessageReaction({
          messageId: message.id,
          workspaceId: access.project.workspaceId,
          userId: access.actorUserId,
          emoji,
          createdAt: deps.clock.now().toISOString(),
        });
        if (inserted) {
          await appendOutbox(repos, {
            actor,
            eventType: "project.message.reaction.added",
            action: "project.message.reaction.add",
            reasonCode: null,
            targetType: "project_message",
            targetId: message.id,
            workspaceId: access.project.workspaceId,
            projectId: access.project.id,
            outcome: "succeeded",
            payload: { messageId: message.id, emoji },
          });
        }
        const rows = await repos.projectMessages.listMessageReactionsByMessageIds([
          message.id,
        ]);
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            messageId: message.id,
            emoji,
            reacted: true,
            reactions: aggregateReactions(rows, access.actorUserId),
          },
        };
      });
    },

    async removeProjectMessageReaction(
      actor: AuditActorContext,
      projectRef: string,
      messageId: string,
      emoji: string,
    ): Promise<WorkUseCaseResult<ProjectMessageReactionMutationResponse>> {
      if (!isValidEntityId("msg", messageId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (!isValidReactionEmoji(emoji)) {
        return fail(400, "VALIDATION_ERROR", "error.invalidReactionEmoji");
      }
      return trackedUow.run(async (repos) => {
        const access = await resolveProjectAccessInTx<ProjectMessageReactionMutationResponse>(
          repos,
          actor,
          projectRef,
          "reaction.remove",
        );
        if (!access.ok) return access.result;

        const message = await repos.projectMessages.findById(
          messageId as ProjectMessageId,
        );
        if (
          !message ||
          message.deletedAt !== null ||
          message.projectId !== access.project.id
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const removed = await repos.projectMessages.removeMessageReaction({
          messageId: message.id,
          userId: access.actorUserId,
          emoji,
        });
        if (removed) {
          await appendOutbox(repos, {
            actor,
            eventType: "project.message.reaction.removed",
            action: "project.message.reaction.remove",
            reasonCode: null,
            targetType: "project_message",
            targetId: message.id,
            workspaceId: access.project.workspaceId,
            projectId: access.project.id,
            outcome: "succeeded",
            payload: { messageId: message.id, emoji },
          });
        }
        const rows = await repos.projectMessages.listMessageReactionsByMessageIds([
          message.id,
        ]);
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            messageId: message.id,
            emoji,
            reacted: false,
            reactions: aggregateReactions(rows, access.actorUserId),
          },
        };
      });
    },

    async addProjectMessageReplyReaction(
      actor: AuditActorContext,
      projectRef: string,
      messageId: string,
      replyId: string,
      emoji: string,
    ): Promise<WorkUseCaseResult<ProjectMessageReactionMutationResponse>> {
      if (!isValidEntityId("msg", messageId) || !isValidEntityId("mry", replyId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (!isValidReactionEmoji(emoji)) {
        return fail(400, "VALIDATION_ERROR", "error.invalidReactionEmoji");
      }
      return trackedUow.run(async (repos) => {
        const access = await resolveProjectAccessInTx<ProjectMessageReactionMutationResponse>(
          repos,
          actor,
          projectRef,
          "reply.reaction.add",
        );
        if (!access.ok) return access.result;

        const message = await repos.projectMessages.findById(
          messageId as ProjectMessageId,
        );
        if (
          !message ||
          message.deletedAt !== null ||
          message.projectId !== access.project.id
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const reply = await repos.projectMessages.findReplyById(
          replyId as ProjectMessageReplyId,
        );
        if (!reply || reply.deletedAt !== null || reply.messageId !== message.id) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const inserted = await repos.projectMessages.addReplyReaction({
          replyId: reply.id,
          messageId: message.id,
          workspaceId: access.project.workspaceId,
          userId: access.actorUserId,
          emoji,
          createdAt: deps.clock.now().toISOString(),
        });
        if (inserted) {
          await appendOutbox(repos, {
            actor,
            eventType: "project.message.reaction.added",
            action: "project.message.reaction.add",
            reasonCode: null,
            targetType: "project_message",
            targetId: message.id,
            workspaceId: access.project.workspaceId,
            projectId: access.project.id,
            outcome: "succeeded",
            payload: { messageId: message.id, replyId: reply.id, emoji },
          });
        }
        const allRows = await repos.projectMessages.listReplyReactionsByMessageId(
          message.id,
        );
        const rows = allRows.filter((r) => r.replyId === reply.id);
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            messageId: message.id,
            replyId: reply.id,
            emoji,
            reacted: true,
            reactions: aggregateReactions(rows, access.actorUserId),
          },
        };
      });
    },

    async removeProjectMessageReplyReaction(
      actor: AuditActorContext,
      projectRef: string,
      messageId: string,
      replyId: string,
      emoji: string,
    ): Promise<WorkUseCaseResult<ProjectMessageReactionMutationResponse>> {
      if (!isValidEntityId("msg", messageId) || !isValidEntityId("mry", replyId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (!isValidReactionEmoji(emoji)) {
        return fail(400, "VALIDATION_ERROR", "error.invalidReactionEmoji");
      }
      return trackedUow.run(async (repos) => {
        const access = await resolveProjectAccessInTx<ProjectMessageReactionMutationResponse>(
          repos,
          actor,
          projectRef,
          "reply.reaction.remove",
        );
        if (!access.ok) return access.result;

        const message = await repos.projectMessages.findById(
          messageId as ProjectMessageId,
        );
        if (
          !message ||
          message.deletedAt !== null ||
          message.projectId !== access.project.id
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const reply = await repos.projectMessages.findReplyById(
          replyId as ProjectMessageReplyId,
        );
        if (!reply || reply.deletedAt !== null || reply.messageId !== message.id) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const removed = await repos.projectMessages.removeReplyReaction({
          replyId: reply.id,
          userId: access.actorUserId,
          emoji,
        });
        if (removed) {
          await appendOutbox(repos, {
            actor,
            eventType: "project.message.reaction.removed",
            action: "project.message.reaction.remove",
            reasonCode: null,
            targetType: "project_message",
            targetId: message.id,
            workspaceId: access.project.workspaceId,
            projectId: access.project.id,
            outcome: "succeeded",
            payload: { messageId: message.id, replyId: reply.id, emoji },
          });
        }
        const allRows = await repos.projectMessages.listReplyReactionsByMessageId(
          message.id,
        );
        const rows = allRows.filter((r) => r.replyId === reply.id);
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            messageId: message.id,
            replyId: reply.id,
            emoji,
            reacted: false,
            reactions: aggregateReactions(rows, access.actorUserId),
          },
        };
      });
    },

    async convertProjectMessageToTask(
      actor: AuditActorContext,
      projectRef: string,
      messageId: string,
      input: ConvertProjectMessageToTaskRequest = {},
    ): Promise<WorkUseCaseResult<ConvertProjectMessageToTaskResponse>> {
      if (!isValidEntityId("msg", messageId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      // L1: Treat null as absent and reject non-string IDs with 400 before calling isValidEntityId.
      const replyIdRaw = (input as { replyId?: unknown }).replyId;
      let replyId: ProjectMessageReplyId | undefined;
      if (replyIdRaw !== undefined && replyIdRaw !== null) {
        if (typeof replyIdRaw !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.invalidRequest");
        }
        if (!isValidEntityId("mry", replyIdRaw)) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        replyId = replyIdRaw as ProjectMessageReplyId;
      }
      const sectionIdRaw = (input as { sectionId?: unknown }).sectionId;
      if (sectionIdRaw !== undefined && sectionIdRaw !== null) {
        if (typeof sectionIdRaw !== "string" || !isValidEntityId("sec", sectionIdRaw)) {
          return fail(400, "VALIDATION_ERROR", "error.invalidRequest");
        }
      }
      const assigneeIdRaw = (input as { assigneeId?: unknown }).assigneeId;
      if (assigneeIdRaw !== undefined && assigneeIdRaw !== null) {
        if (typeof assigneeIdRaw !== "string" || !isValidEntityId("usr", assigneeIdRaw)) {
          return fail(400, "VALIDATION_ERROR", "error.invalidRequest");
        }
      }
      const dueOnRaw = (input as { dueOn?: unknown }).dueOn;
      if (dueOnRaw !== undefined && dueOnRaw !== null) {
        if (typeof dueOnRaw !== "string" || !ISO_DATE_REGEX.test(dueOnRaw)) {
          return fail(400, "VALIDATION_ERROR", "error.invalidDate");
        }
      }
      const idempotencyKey =
        typeof input.idempotencyKey === "string" && input.idempotencyKey.trim().length > 0
          ? input.idempotencyKey.trim()
          : null;

      let didRebalance = false;
      for (let attempt = 0; attempt < MAX_IDEMPOTENCY_RACE_RETRIES; attempt++) {
        try {
          return await trackedUow.run(async (repos) => {
            const access = await resolveProjectAccessInTx<ConvertProjectMessageToTaskResponse>(
              repos,
              actor,
              projectRef,
              "convert",
            );
            if (!access.ok) return access.result;

            const message = await repos.projectMessages.findById(
              messageId as ProjectMessageId,
            );
            if (
              !message ||
              message.deletedAt !== null ||
              message.projectId !== access.project.id
            ) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            let reply: ProjectMessageReplyRecord | null = null;
            if (replyId) {
              reply = await repos.projectMessages.findReplyById(replyId);
              if (!reply || reply.deletedAt !== null || reply.messageId !== message.id) {
                return fail(404, "NOT_FOUND", "error.notFound");
              }
            }

            // Fingerprint only the normalized optional title from the request so source edits
            // after conversion do not cause identical retries to fail with IDEMPOTENCY_CONFLICT.
            const requestedTitle =
              typeof input.title === "string" && input.title.trim().length > 0
                ? input.title.trim().slice(0, 200)
                : null;
            const requestFingerprint =
              idempotencyKey !== null
                ? canonicalizeIdempotencyPayload({
                    projectId: access.project.id,
                    messageId: message.id,
                    replyId: reply?.id ?? null,
                    title: requestedTitle,
                    sectionId: (sectionIdRaw as string | null | undefined) ?? null,
                    assigneeId: (assigneeIdRaw as string | null | undefined) ?? null,
                    dueOn: (dueOnRaw as string | null | undefined) ?? null,
                  })
                : null;

            // M2: Check idempotency key BEFORE already-converted check so retries return 201 replay.
            if (idempotencyKey !== null && requestFingerprint !== null) {
              const existingIdem = await repos.idempotency.findByKey(
                access.actorUserId,
                CONVERT_OPERATION,
                idempotencyKey,
              );
              if (existingIdem) {
                if (existingIdem.requestFingerprint !== requestFingerprint) {
                  return fail(409, "IDEMPOTENCY_CONFLICT", "error.idempotencyConflict");
                }
                const parsed = JSON.parse(existingIdem.responseJson) as ConvertProjectMessageToTaskResponse;
                const replayTaskId = parsed.task?.id;
                if (!replayTaskId || !isValidEntityId("tsk", replayTaskId)) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                // Recheck live task existence & read authorization before returning replay.
                const liveCtx = await loadTaskContextInTx(
                  repos,
                  actor,
                  replayTaskId as TaskPublicId,
                );
                if (!liveCtx) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                const liveReadAuthz = await evaluateProjectAuthz(
                  repos,
                  actor,
                  liveCtx.effectiveProject,
                  {
                    resourceType: "task",
                    resourceId: liveCtx.task.id,
                    resourceVersion: liveCtx.task.version,
                    action: "read",
                    legacyAllowed: canReadProject(liveCtx.role),
                    entryPoint: "api",
                  },
                );
                if (!liveReadAuthz.allowed) {
                  await appendOutbox(repos, {
                    workspaceId: liveCtx.effectiveProject.workspaceId,
                    projectId: liveCtx.effectiveProject.id,
                    eventType: "task.read.denied",
                    action: "task.read",
                    outcome: "denied",
                    actor,
                    targetType: "task",
                    targetId: liveCtx.task.id,
                    reasonCode: liveReadAuthz.deniedByDualEnforcement
                      ? "ACCESSKIT_DUAL_DENY"
                      : "FORBIDDEN",
                    payload: {
                      taskId: liveCtx.task.id,
                      projectId: liveCtx.effectiveProject.id,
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

                const [
                  liveIssueKey,
                  liveActiveNamespace,
                  assigneeNames,
                  approvalStatuses,
                  customFieldsByTaskId,
                ] = await Promise.all([
                  repos.issueKeys.findByTaskId(liveCtx.task.id),
                  repos.issueKeys.findNamespaceByProjectId(liveCtx.effectiveProject.id),
                  resolveAssigneeDisplayNames(repos, [liveCtx.task]),
                  repos.taskApprovals.latestStatusByTaskIds(liveCtx.task.workspaceId, [
                    liveCtx.task.id,
                  ]),
                  hydrateTasksCustomFieldsInTx(repos, [
                    {
                      id: liveCtx.task.id,
                      effectiveProjectId: liveCtx.effectiveProject.id,
                    },
                  ]),
                ]);
                const liveTaskDto = toTaskDto(
                  liveCtx.task,
                  liveCtx.effectiveProject.id,
                  liveIssueKey,
                  liveActiveNamespace !== null,
                  liveCtx.task.assigneeId
                    ? (assigneeNames.get(liveCtx.task.assigneeId) ?? null)
                    : undefined,
                  approvalStatuses.get(liveCtx.task.id),
                  customFieldsByTaskId.get(liveCtx.task.id),
                );
                if (reply) {
                  const [replyDto] = await hydrateReplies(
                    repos,
                    actor,
                    message.id,
                    [reply],
                    access.role,
                    access.actorUserId,
                  );
                  return {
                    ok: true,
                    data: {
                      contractVersion: CONTRACT_VERSION,
                      task: liveTaskDto,
                      ...(replyDto ? { reply: replyDto } : {}),
                    },
                  };
                }
                const [messageDto] = await hydrateMessages(
                  repos,
                  actor,
                  [message],
                  access.role,
                  access.actorUserId,
                );
                return {
                  ok: true,
                  data: {
                    contractVersion: CONTRACT_VERSION,
                    task: liveTaskDto,
                    ...(messageDto ? { message: messageDto } : {}),
                  },
                };
              }
            }

            const existingTaskId = reply
              ? reply.convertedTaskId
              : message.convertedTaskId;
            if (existingTaskId) {
              const existingTask = await repos.tasks.findById(existingTaskId);
              if (existingTask && existingTask.deletedAt === null) {
                return fail(409, "CONFLICT", "error.alreadyConverted");
              }
            }

            const expectedVersion = input.expectedVersion;
            if (typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
              return fail(400, "VALIDATION_ERROR", "error.validation");
            }
            if ((reply ?? message).version !== expectedVersion) {
              return fail(409, "VERSION_CONFLICT", "error.versionConflict");
            }
            const fallbackTitle = reply
              ? makeSnippet(reply.body) || message.title
              : message.title;
            const trimmedTitle = (requestedTitle ?? fallbackTitle).slice(0, 200);
            const description = reply ? reply.body : message.body;

            const taskRes = await createTaskInTx(
              repos,
              actor,
              { kind: "projectId", projectId: access.project.id },
              {
                title: trimmedTitle,
                description,
                ...(sectionIdRaw !== undefined ? { sectionId: sectionIdRaw as SectionId | null } : {}),
                ...(assigneeIdRaw !== undefined ? { assigneeId: assigneeIdRaw as UserId | null } : {}),
                ...(dueOnRaw !== undefined ? { dueOn: dueOnRaw as string | null } : {}),
              },
              {
                didRebalance,
                skipRequiredCustomFields: true,
                skipMentionNotifications: true,
              },
            );
            if (!taskRes.ok) {
              throw new RollbackWorkResultError(
                taskRes as WorkUseCaseResult<ConvertProjectMessageToTaskResponse>,
              );
            }

            const nowIso = deps.clock.now().toISOString();
            let responsePayload: ConvertProjectMessageToTaskResponse;
            if (reply) {
              const updatedReply = await repos.projectMessages.setReplyConvertedTaskId({
                id: reply.id,
                convertedTaskId: taskRes.data.task.id,
                expectedConvertedTaskId: existingTaskId, expectedVersion,
                updatedAt: nowIso,
              });
              // M2: Roll back task creation if a concurrent convert/delete won the race.
              if (!updatedReply) {
                throw new RollbackWorkResultError(
                  fail<ConvertProjectMessageToTaskResponse>(409, "VERSION_CONFLICT", "error.versionConflict"),
                );
              }
              await appendOutbox(repos, {
                actor,
                eventType: "project.message.reply.updated",
                action: "project.message.reply.convert",
                reasonCode: null,
                targetType: "project_message",
                targetId: message.id,
                workspaceId: access.project.workspaceId,
                projectId: access.project.id,
                outcome: "succeeded",
                payload: {
                  messageId: message.id,
                  replyId: reply.id,
                  convertedTaskId: taskRes.data.task.id,
                  version: updatedReply.version,
                },
              });
              const [replyDto] = await hydrateReplies(
                repos,
                actor,
                message.id,
                [updatedReply],
                access.role,
                access.actorUserId,
              );
              responsePayload = {
                contractVersion: CONTRACT_VERSION,
                task: taskRes.data.task,
                ...(replyDto ? { reply: replyDto } : {}),
              };
            } else {
              const updatedMsg = await repos.projectMessages.setConvertedTaskId({
                id: message.id,
                convertedTaskId: taskRes.data.task.id,
                expectedConvertedTaskId: existingTaskId, expectedVersion,
                updatedAt: nowIso,
              });
              if (!updatedMsg) {
                throw new RollbackWorkResultError(
                  fail<ConvertProjectMessageToTaskResponse>(409, "VERSION_CONFLICT", "error.versionConflict"),
                );
              }
              await appendOutbox(repos, {
                actor,
                eventType: "project.message.updated",
                action: "project.message.convert",
                reasonCode: null,
                targetType: "project_message",
                targetId: message.id,
                workspaceId: access.project.workspaceId,
                projectId: access.project.id,
                outcome: "succeeded",
                payload: {
                  messageId: message.id,
                  convertedTaskId: taskRes.data.task.id,
                  version: updatedMsg.version,
                },
              });
              const [messageDto] = await hydrateMessages(
                repos,
                actor,
                [updatedMsg],
                access.role,
                access.actorUserId,
              );
              responsePayload = {
                contractVersion: CONTRACT_VERSION,
                task: taskRes.data.task,
                ...(messageDto ? { message: messageDto } : {}),
              };
            }

            if (idempotencyKey !== null && requestFingerprint !== null) {
              const saved = await repos.idempotency.createIfAbsent({
                actorUserId: access.actorUserId,
                operation: CONVERT_OPERATION,
                idempotencyKey,
                requestFingerprint,
                workspaceId: access.project.workspaceId,
                projectId: access.project.id,
                targetType: "project_message",
                targetId: message.id,
                responseJson: JSON.stringify(responsePayload),
                createdAt: nowIso,
              });
              if (!saved) {
                throw new IdempotencyRaceRollbackError();
              }
            }

            return {
              ok: true,
              data: responsePayload,
            };
          });
        } catch (error) {
          if (error instanceof RollbackWorkResultError) {
            return error.result as WorkUseCaseResult<ConvertProjectMessageToTaskResponse>;
          }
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
      return fail(409, "CONFLICT", "error.conflict");
    },
  };
}
