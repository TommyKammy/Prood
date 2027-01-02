import { extractAndValidateMarkdownImageRefsInTx } from "../attachments.js";
import type { BookmarkSnapshot } from "@timelinekit/core/controller/bookmark";
import {
  LIMITS,
  validateSubmissionStatus,
  validateTimelineEntry,
  validateTimelinePage,
  type Scope as TimelineScope,
  type SubmissionStatus as TimelineSubmissionStatus,
  type TimelineEntry,
  type TimelinePage,
} from "@timelinekit/core";
import {
  CONTRACT_VERSION,
  type CreateTaskCommentRequest,
  type DecideTaskApprovalRequest,
  type HomeAgendaItemDto,
  type HomeProjectProgressDto,
  type HomeSummaryResponse,
  type InboxItemDto,
  type InboxItemResponse,
  type InboxListResponse,
  type InboxUnreadCountResponse,
  type MarkAllInboxReadResponse,
  type MarkInboxReadResponse,
  type MyTasksResponse,
  type PersonalTaskPriorityResponse,
  type SetPersonalTaskPriorityRequest,
  type PurgeTrashResponse,
  type RequestTaskApprovalRequest,
  type RestoreTrashResponse,
  type SubmitTaskTimelineCommentRequest,
  type TaskActivityItemDto,
  type TaskActivityResponse,
  type TaskApprovalDto,
  type TaskApprovalListResponse,
  type TaskApprovalResponse,
  type TaskCommentDto,
  type TaskCommentListResponse,
  type TaskCommentResponse,
  type TaskTimelineListResponse,
  type TaskBookmarkChange,
  type TaskTimelineSummaryResponse,
  type TaskTimelineSubmissionResponse,
  type TrashItemDto,
  type TrashListResponse,
  type UpdateTaskCommentRequest,
} from "@prood/contracts";
import {
  addDaysToIsoDate,
  completionWeek,
  canDecideTaskApproval,
  canManageProject,
  canReadProject,
  canWriteProjectTasks,
  canonicalizeIdempotencyPayload,
  DEFAULT_WORKSPACE_TIMEZONE,
  DIRECTED_INBOX_KINDS,
  extractMentionIdentifiers,
  FOLLOWING_INBOX_KINDS,
  formatDateInTimezone,
  formatIssueKey,
  getInboxItemCategory,
  isTaskCompleted,
  isValidApprovalDecision,
  isValidEntityId,
  isValidInboxCategoryFilter,
  isValidIsoDate,
  normalizeIdempotencyKey,
  resolveEffectiveProjectRole,
  stripMarkdownForSnippet,
  type AuditActorContext,
  type EmailNotificationKind,
  type InboxCategoryFilter,
  type InboxItemId,
  type InboxItemKind,
  type NoteId,
  type ProjectId,
  type ProjectRole,
  type StatusId,
  type TaskApprovalId,
  type TaskApprovalStatus,
  type TaskCommentId,
  type TaskPublicId,
  type TrashItemType,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type {
  InboxItemRecord,
  NoteRecord,
  ProjectRecord,
  ProjectSectionRecord,
  TaskApprovalRecord,
  TaskCommentRecord,
  TaskRecord,
  TransactionRepositories,
} from "../persistence.js";
import {
  hydrateTasksCustomFieldsInTx,
  movedSubtaskStatusResolver,
  resolveActorProjectContext,
  resolveActorProjectRole,
  resolveAssigneeDisplayNames,
  resolveTaskEffectiveProject,
  toTaskDto,
  MAX_PARENT_HOPS,
} from "../work-helpers.js";
import type { IssueKeyHelpers } from "./issue-keys-use-cases.js";
import { enqueueEmailNotificationInTx } from "./notification-use-cases.js";
import {
  autoFollowInTx,
  defaultEmailKindForInboxKind,
  isRecipientInAppKindEnabledInTx,
  notifyTaskFollowersInTx,
  resolveReadableMentionedUsersInTx,
} from "./task-followers-use-cases.js";
import {
  fail,
  IdempotencyRaceRollbackError,
  isPlainObject,
  MAX_IDEMPOTENCY_RACE_RETRIES,
  MAX_START_LOCK_RETRIES,
  StartLockOrderRetryError,
  type ResolvedTaskContext,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";

const COMMENT_CREATE_OPERATION = "task.comment.create";
const APPROVAL_REQUEST_OPERATION = "task.approval.request";

const MAX_COMMENT_BODY_LENGTH = 20_000;
const MAX_APPROVAL_NOTE_LENGTH = 4_000;
const TIMELINE_CURSOR_TTL_MS = 30 * 60 * 1000;
const BASE64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/;
const TIMELINE_EXCLUDED_COMMENT_EVENTS = new Set([
  "task.comment.created",
  "task.comment.updated",
  "task.comment.deleted",
  "task.followers.updated",
  "task.reaction.updated",
  "task.comment.reaction.updated",
]);
const UTF8_ENCODER = new TextEncoder();

function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const b = i + 1 < bytes.length ? bytes[i + 1]! : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2]! : 0;
    const triplet = (a << 16) | (b << 8) | c;
    out += BASE64URL_ALPHABET[(triplet >> 18) & 63]!;
    out += BASE64URL_ALPHABET[(triplet >> 12) & 63]!;
    if (i + 1 < bytes.length) {
      out += BASE64URL_ALPHABET[(triplet >> 6) & 63]!;
    }
    if (i + 2 < bytes.length) {
      out += BASE64URL_ALPHABET[triplet & 63]!;
    }
  }
  return out;
}

function generateOpaqueToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  globalThis.crypto.getRandomValues(bytes);
  return encodeBase64Url(bytes);
}

function fnv1a64Hex(input: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  const bytes = UTF8_ENCODER.encode(input);
  for (const byte of bytes) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

function isValidTimelineIdentifier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= LIMITS.identifierCharsMax &&
    !CONTROL_CHAR_REGEX.test(value)
  );
}

function toStrictUtcIso(raw: string): string {
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    return "1970-01-01T00:00:00.000Z";
  }
  return parsed.toISOString();
}

function safeTimelineSummary(raw: string, fallback: string): string {
  const plain = stripMarkdownForSnippet(raw);
  const cleaned = plain
    .replace(/[\u0000-\u001F\u007F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const source = cleaned.length > 0 ? cleaned : fallback;
  if (utf8ByteLength(source) <= LIMITS.summaryBytesMax) {
    return source;
  }
  let result = "";
  let bytes = 0;
  for (const ch of source) {
    const chBytes = utf8ByteLength(ch);
    if (bytes + chBytes > LIMITS.summaryBytesMax) {
      break;
    }
    result += ch;
    bytes += chBytes;
  }
  return result.length > 0 ? result : fallback;
}

function safeActorLabel(raw: string | null | undefined, fallback: string): string {
  const cleaned = (raw ?? "")
    .replace(/[\u0000-\u001F\u007F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

function normalizeTimelineCommentText(raw: string): string {
  return raw.replace(/\r\n?/g, "\n");
}

function buildVisibleCommentTimelineEntry(input: {
  id: string;
  scope: TimelineScope;
  projectionVersion: number;
  recordedAt: string;
  authorUserId: UserId;
  authorLabel: string;
  body: string;
}): TimelineEntry {
  return {
    schemaVersion: 1,
    id: input.id,
    scope: input.scope,
    projectionVersion: input.projectionVersion,
    family: "comment",
    eventType: "comment.created",
    recordedAt: input.recordedAt,
    audience: "participants",
    actor: {
      kind: "user",
      id: input.authorUserId,
      label: safeActorLabel(input.authorLabel, input.authorUserId),
    },
    summary: safeTimelineSummary(input.body, "Comment"),
    source: { name: "prood.comments" },
    contentState: "visible",
    content: {
      kind: "comment",
      body: {
        format: "plain",
        text: input.body,
      },
    },
  };
}

/**
 * Verifies that a comment body will produce a valid TimelineKit v1 entry
 * within `LIMITS.entryBytesMax` (64 KiB) after JSON serialization/escaping
 * (e.g., rejecting control-character payloads that fit in raw UTF-8 bytes
 * but expand past 64 KiB when JSON-escaped).
 */
function fitsTimelineCommentEntryLimit(body: string): boolean {
  const probeEntry = buildVisibleCommentTimelineEntry({
    id: "cmt_00000000000000000000000000",
    scope: {
      tenantId: "wks_00000000000000000000000000",
      subject: { type: "task", id: "tsk_00000000000000000000000000" },
    },
    projectionVersion: 999_999,
    recordedAt: "2026-12-03T00:00:00.000Z",
    authorUserId: "usr_00000000000000000000000000" as UserId,
    authorLabel: "a".repeat(256),
    body,
  });
  if (utf8ByteLength(JSON.stringify(probeEntry)) > LIMITS.entryBytesMax) {
    return false;
  }
  return validateTimelineEntry(probeEntry).ok;
}

// Deletions expire older pagination snapshots, not the viewer's permissions.
function timelineCursorVersion(
  accessVersion: string,
  comments: readonly Pick<TaskCommentRecord, "id" | "version">[],
): string {
  const deletedParts = comments
    .map((comment) => `${comment.id}:${comment.version}`)
    .sort();
  const digest =
    deletedParts.length === 0 ? "0" : fnv1a64Hex(deletedParts.join(","));
  return `${accessVersion}:d${deletedParts.length}:${digest}`;
}

function truncate(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value;
  }
  return value.slice(0, maxLength);
}

function preview(value: string, maxLength = 200): string {
  return truncate(stripMarkdownForSnippet(value), maxLength);
}

function compareNullableIsoDate(a: string | null, b: string | null): number {
  if (a === b) {
    return 0;
  }
  if (a === null) {
    return 1;
  }
  if (b === null) {
    return -1;
  }
  return a < b ? -1 : 1;
}

export function createCollaborationUseCases(
  runtime: WorkRuntime,
  issueKeyHelpers?: Pick<IssueKeyHelpers, "assignMissingKeysForSubtreeInTx">,
) {
  const {
    deps,
    trackedUow,
    appendOutbox,
    collectProjectTasksInTx,
    buildVisibleProjectDtosInTx,
    resolveTaskRefInTx,
    evaluateProjectAuthz,
    checkAuditBackpressure,
  } = runtime;

  function runRead<T>(
    fn: (repos: TransactionRepositories) => Promise<T>,
  ): Promise<T> {
    return deps.uow.runReadOnly
      ? deps.uow.runReadOnly(fn)
      : deps.uow.run(fn);
  }

  async function runReadWithTaskAccess<T>(
    actor: AuditActorContext,
    taskRef: string,
    eventType: string,
    action: string,
    options: { workspaceId?: WorkspaceId } | undefined,
    handler: (
      repos: TransactionRepositories,
      ctx: ResolvedTaskContext,
    ) => Promise<WorkUseCaseResult<T>>,
  ): Promise<WorkUseCaseResult<T>> {
    const readResult = await runRead<
      | { kind: "result"; result: WorkUseCaseResult<T> }
      | {
          kind: "denied";
          result: WorkUseCaseResult<T>;
          denied: {
            workspaceId: WorkspaceId;
            projectId: ProjectId;
            taskId: TaskPublicId;
            dualDeny?: { reasonCode?: string; policyRevision?: number };
          };
        }
    >(async (repos) => {
      const resolved = await resolveTaskRefInTx<T>(
        repos,
        actor,
        taskRef,
        options,
      );
      if (!resolved.found) {
        if (resolved.deniedTarget) {
          return {
            kind: "denied",
            result: resolved.failure,
            denied: {
              workspaceId: resolved.deniedTarget.effectiveProject.workspaceId,
              projectId: resolved.deniedTarget.effectiveProject.id,
              taskId: resolved.deniedTarget.task.id,
            },
          };
        }
        return { kind: "result", result: resolved.failure };
      }
      const ctxReadAuthz = await evaluateProjectAuthz(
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
      if (!ctxReadAuthz.allowed) {
        return {
          kind: "denied",
          result: fail(404, "NOT_FOUND", "error.notFound"),
          denied: {
            workspaceId: resolved.ctx.effectiveProject.workspaceId,
            projectId: resolved.ctx.effectiveProject.id,
            taskId: resolved.ctx.task.id,
            ...(ctxReadAuthz.deniedByDualEnforcement
              ? {
                  dualDeny: {
                    reasonCode: ctxReadAuthz.reasonCode,
                    policyRevision: ctxReadAuthz.policyRevision,
                  },
                }
              : {}),
          },
        };
      }
      return {
        kind: "result",
        result: await handler(repos, resolved.ctx),
      };
    });

    if (readResult.kind === "denied") {
      await trackedUow.run(async (repos) => {
        await recordDenied(repos, actor, {
          workspaceId: readResult.denied.workspaceId,
          projectId: readResult.denied.projectId,
          taskId: readResult.denied.taskId,
          eventType,
          action,
          ...(readResult.denied.dualDeny
            ? { dualDeny: readResult.denied.dualDeny }
            : {}),
        });
      });
    }
    return readResult.result;
  }

  async function userDisplayNames(
    repos: TransactionRepositories,
    ids: readonly UserId[],
  ): Promise<Map<UserId, string>> {
    const uniqueIds = Array.from(new Set(ids));
    if (uniqueIds.length === 0) {
      return new Map();
    }
    const users = await repos.users.findByIds(uniqueIds);
    const names = new Map<UserId, string>();
    for (const [id, user] of users) {
      names.set(id, user.displayName);
    }
    return names;
  }

  async function isWorkspaceAdmin(
    repos: TransactionRepositories,
    workspaceId: WorkspaceId,
    userId: UserId | null,
  ): Promise<boolean> {
    if (!userId) {
      return false;
    }
    const membership = await repos.memberships.findByWorkspaceAndUser(
      workspaceId,
      userId,
    );
    return membership?.role === "admin";
  }

  type ApprovalTargets = { approvalId?: string; approverUserId?: string | null };

  async function recordDenied(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    params: {
      workspaceId: WorkspaceId;
      projectId: ProjectId;
      taskId: TaskPublicId;
      eventType: string;
      action: string;
      targets?: ApprovalTargets;
      denialReason?: "APPROVER_INELIGIBLE" | "APPROVAL_TASK_MISMATCH";
      dualDeny?: { reasonCode?: string; policyRevision?: number };
    },
  ): Promise<void> {
    await appendOutbox(repos, {
      workspaceId: params.workspaceId,
      projectId: params.projectId,
      eventType: params.eventType,
      action: params.action,
      outcome: "denied",
      actor,
      targetType: "task",
      targetId: params.taskId,
      reasonCode: params.dualDeny ? "ACCESSKIT_DUAL_DENY" : (params.denialReason ?? "FORBIDDEN"),
      payload: {
        taskId: params.taskId,
        projectId: params.projectId,
        ...(params.targets?.approvalId && isValidEntityId("apr", params.targets.approvalId)
          ? { approvalId: params.targets.approvalId } : {}),
        ...(params.targets?.approverUserId && isValidEntityId("usr", params.targets.approverUserId)
          ? { approverUserId: params.targets.approverUserId } : {}),
        ...(params.dualDeny
          ? {
              accessKitReasonCode: params.dualDeny.reasonCode,
              policyRevision: params.dualDeny.policyRevision,
            }
          : {}),
      },
    });
  }

  async function loadReadableTask<T>(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    taskRef: string,
    eventType: string,
    action: string,
    options?: { workspaceId?: WorkspaceId },
    targets: ApprovalTargets = {},
  ): Promise<
    | { ok: true; ctx: ResolvedTaskContext }
    | { ok: false; result: WorkUseCaseResult<T> }
  > {
    const resolved = await resolveTaskRefInTx<T>(
      repos,
      actor,
      taskRef,
      options,
    );
    if (!resolved.found) {
      if (resolved.deniedTarget) {
        await recordDenied(repos, actor, {
          workspaceId: resolved.deniedTarget.effectiveProject.workspaceId,
          projectId: resolved.deniedTarget.effectiveProject.id,
          taskId: resolved.deniedTarget.task.id,
          targets,
          eventType,
          action,
        });
      }
      return { ok: false, result: resolved.failure };
    }
    const ctxReadAuthz = await evaluateProjectAuthz(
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
    if (!ctxReadAuthz.allowed) {
      await recordDenied(repos, actor, {
        workspaceId: resolved.ctx.effectiveProject.workspaceId,
        projectId: resolved.ctx.effectiveProject.id,
        taskId: resolved.ctx.task.id,
        targets,
        eventType,
        action,
        ...(ctxReadAuthz.deniedByDualEnforcement
          ? {
              dualDeny: {
                reasonCode: ctxReadAuthz.reasonCode,
                policyRevision: ctxReadAuthz.policyRevision,
              },
            }
          : {}),
      });
      return {
        ok: false,
        result: fail(404, "NOT_FOUND", "error.notFound"),
      };
    }
    return { ok: true, ctx: resolved.ctx };
  }

  function toCommentDto(
    record: TaskCommentRecord,
    names: Map<UserId, string>,
  ): TaskCommentDto {
    return {
      id: record.id,
      workspaceId: record.workspaceId,
      taskId: record.taskId,
      authorUserId: record.authorUserId,
      authorDisplayName: names.get(record.authorUserId) ?? null,
      body: record.body,
      mentionedUserIds: record.mentionedUserIds,
      version: record.version,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      deletedAt: record.deletedAt,
    };
  }

  async function toCommentDtos(
    repos: TransactionRepositories,
    records: readonly TaskCommentRecord[],
  ): Promise<TaskCommentDto[]> {
    const names = await userDisplayNames(
      repos,
      records.map((record) => record.authorUserId),
    );
    return records.map((record) => toCommentDto(record, names));
  }

  function toApprovalDto(
    record: TaskApprovalRecord,
    names: Map<UserId, string>,
  ): TaskApprovalDto {
    return {
      id: record.id,
      workspaceId: record.workspaceId,
      taskId: record.taskId,
      requestedBy: record.requestedBy,
      requestedByDisplayName: names.get(record.requestedBy) ?? null,
      approverUserId: record.approverUserId,
      approverDisplayName: record.approverUserId
        ? (names.get(record.approverUserId) ?? null)
        : null,
      status: record.status,
      requestNote: record.requestNote,
      decisionNote: record.decisionNote,
      decidedBy: record.decidedBy,
      decidedByDisplayName: record.decidedBy
        ? (names.get(record.decidedBy) ?? null)
        : null,
      decidedAt: record.decidedAt,
      dueAt: record.dueAtMs != null ? new Date(record.dueAtMs).toISOString() : null,
      version: record.version,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  async function toApprovalDtos(
    repos: TransactionRepositories,
    records: readonly TaskApprovalRecord[],
  ): Promise<TaskApprovalDto[]> {
    const ids: UserId[] = [];
    for (const record of records) {
      ids.push(record.requestedBy);
      if (record.approverUserId) {
        ids.push(record.approverUserId);
      }
      if (record.decidedBy) {
        ids.push(record.decidedBy);
      }
    }
    const names = await userDisplayNames(repos, ids);
    return records.map((record) => toApprovalDto(record, names));
  }

  function toInboxDto(
    record: InboxItemRecord,
    names: Map<UserId, string>,
    liveProjectId: ProjectId | null,
  ): InboxItemDto {
    return {
      id: record.id,
      workspaceId: record.workspaceId,
      recipientUserId: record.recipientUserId,
      kind: record.kind,
      category: getInboxItemCategory(record.kind),
      actorUserId: record.actorUserId,
      actorDisplayName: record.actorUserId
        ? (names.get(record.actorUserId) ?? null)
        : null,
      projectId: liveProjectId,
      taskId: record.taskId,
      commentId: record.commentId,
      approvalId: record.approvalId,
      messageId: record.messageId ?? null,
      replyId: record.replyId ?? null,
      title: record.title,
      bodyPreview: record.bodyPreview,
      readAt: record.readAt,
      archivedAt: record.archivedAt,
      createdAt: record.createdAt,
    };
  }

  async function resolveInboxVisibility(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    item: InboxItemRecord,
  ): Promise<{ visible: boolean; projectId: ProjectId | null }> {
    if (!actor.userId || item.recipientUserId !== actor.userId) {
      return { visible: false, projectId: null };
    }
    if (item.taskId) {
      const task = await repos.tasks.findById(item.taskId);
      if (!task || task.workspaceId !== item.workspaceId) {
        return { visible: false, projectId: null };
      }
      const resolved = await resolveTaskEffectiveProject(repos, task);
      if (!resolved || resolved.project.workspaceId !== item.workspaceId) {
        return { visible: false, projectId: null };
      }
      const role = await resolveActorProjectRole(
        repos,
        actor.userId,
        resolved.project,
      );
      const taskReadAuthz = await evaluateProjectAuthz(
        repos,
        actor,
        resolved.project,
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
        return { visible: false, projectId: null };
      }
      return { visible: true, projectId: resolved.project.id };
    }
    if (item.projectId) {
      const project = await repos.projects.findById(item.projectId);
      if (!project || project.workspaceId !== item.workspaceId) {
        return { visible: false, projectId: null };
      }
      const role = await resolveActorProjectRole(repos, actor.userId, project);
      const projectReadAuthz = await evaluateProjectAuthz(
        repos,
        actor,
        project,
        {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "read",
          legacyAllowed: canReadProject(role),
          entryPoint: "list",
        },
      );
      if (!projectReadAuthz.allowed) {
        return { visible: false, projectId: null };
      }
      if (item.messageId) {
        const msg = await repos.projectMessages.findById(item.messageId);
        if (!msg || msg.deletedAt !== null || msg.projectId !== project.id) {
          return { visible: false, projectId: null };
        }
      }
      return { visible: true, projectId: project.id };
    }
    const membership = await repos.memberships.findByWorkspaceAndUser(
      item.workspaceId,
      actor.userId,
    );
    return membership
      ? { visible: true, projectId: null }
      : { visible: false, projectId: null };
  }

  // Count and list use the same live access checks. A badge refresh only retains
  // one page of records, without looking up display names or hydrating DTOs.
  async function scanVisibleInbox(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    workspaceId: WorkspaceId,
    filter: "active" | "unread" | "archived",
    visit?: (record: InboxItemRecord, projectId: ProjectId | null) => void,
    kinds?: readonly InboxItemKind[],
    options?: {
      startCursor?: { createdAt: string; id: InboxItemId };
      maxVisible?: number;
    },
  ): Promise<number> {
    if (!actor.userId) return 0;
    const pageSize = 500;
    let cursor: { createdAt: string; id: InboxItemId } | undefined =
      options?.startCursor;
    const maxVisible = options?.maxVisible;
    let count = 0;
    while (true) {
      const page = await repos.inboxItems.listByRecipient({
        workspaceId,
        recipientUserId: actor.userId,
        filter,
        ...(kinds && kinds.length > 0 ? { kinds } : {}),
        ...(cursor ? { cursor } : {}),
        limit: pageSize,
      });
      if (page.length === 0) {
        break;
      }
      // Many notifications concern the same task. Memoize only within this
      // recipient's page, never across reads or permission changes.
      const accessByTarget = new Map<string, Awaited<ReturnType<typeof resolveInboxVisibility>>>();
      for (const record of page) {
        if (record.workspaceId !== workspaceId || record.recipientUserId !== actor.userId) continue;
        const key = record.taskId ?? record.messageId ?? record.projectId ?? workspaceId;
        let access = accessByTarget.get(key);
        if (!access) {
          access = await resolveInboxVisibility(repos, actor, record);
          accessByTarget.set(key, access);
        }
        if (access.visible) {
          count++;
          visit?.(record, access.projectId);
          if (maxVisible !== undefined && count >= maxVisible) {
            return count;
          }
        }
      }
      if (page.length < pageSize) {
        break;
      }
      const last = page[page.length - 1]!;
      cursor = { createdAt: last.createdAt, id: last.id };
    }
    return count;
  }

  async function visibleInboxItems(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    workspaceId: WorkspaceId,
    filter: "active" | "unread" | "archived",
    kinds?: readonly InboxItemKind[],
    options?: {
      startCursor?: { createdAt: string; id: InboxItemId };
      maxVisible?: number;
    },
  ) {
    const visible: Array<{ record: InboxItemRecord; projectId: ProjectId | null }> = [];
    await scanVisibleInbox(
      repos,
      actor,
      workspaceId,
      filter,
      (record, projectId) => {
        visible.push({ record, projectId });
      },
      kinds,
      options,
    );
    return visible;
  }

  async function updateInboxItem(
    actor: AuditActorContext,
    workspaceId: WorkspaceId,
    inboxItemId: string,
    action: "read" | "unread" | "archive" | "unarchive",
  ): Promise<WorkUseCaseResult<MarkInboxReadResponse>> {
    if (!isValidEntityId("ibx", inboxItemId)) {
      return fail(404, "NOT_FOUND", "error.notFound");
    }
    return trackedUow.run(async (repos) => {
      const context = await resolveWorkspaceContextInTx(
        repos,
        actor,
        workspaceId,
      );
      if (!context.ok) {
        return context.result;
      }
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      const existing = await repos.inboxItems.findById(
        inboxItemId as InboxItemId,
      );
      if (
        !existing ||
        existing.workspaceId !== workspaceId ||
        existing.recipientUserId !== actor.userId
      ) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      // Live target visibility: a notification whose task moved to an
      // unreadable project (or whose project membership was revoked) must be
      // indistinguishable from a missing item and must never be mutated.
      const access = await resolveInboxVisibility(repos, actor, existing);
      if (!access.visible) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const now = deps.clock.now().toISOString();
      const result = await repos.inboxItems.updateState({
        id: existing.id,
        workspaceId,
        recipientUserId: actor.userId,
        change: action === "read" || action === "unread"
          ? { readAt: action === "read" ? now : null }
          : { archivedAt: action === "archive" ? now : null },
      });
      if (!result) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const updated = result.record;
      const names = await userDisplayNames(
        repos,
        updated.actorUserId ? [updated.actorUserId] : [],
      );
      if (result.changed) {
        await appendOutbox(repos, {
          workspaceId,
          projectId: access.projectId,
          eventType: "inbox.updated",
          action: `inbox.${action}`,
          outcome: "succeeded",
          actor,
          targetType: "inbox",
          targetId: updated.id,
          reasonCode: null,
          payload: {
            inboxItemId: updated.id,
            recipientUserId: updated.recipientUserId,
            kind: updated.kind,
            taskId: updated.taskId,
            commentId: updated.commentId,
            approvalId: updated.approvalId,
            readAt: updated.readAt,
            archivedAt: updated.archivedAt,
          },
        });
      }
      const unreadCount = await scanVisibleInbox(repos, actor, workspaceId, "unread", undefined, undefined, { maxVisible: 1000 });
      return {
        ok: true,
        data: {
          contractVersion: CONTRACT_VERSION,
          item: toInboxDto(updated, names, access.projectId),
          unreadCount,
        },
      };
    });
  }

  async function createInboxItemsInTx(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    items: ReadonlyArray<{
      workspaceId: WorkspaceId;
      projectId: ProjectId | null;
      recipientUserId: UserId;
      kind: InboxItemKind;
      emailKind?: EmailNotificationKind | null;
      dedupeKey?: string | null;
      taskId: TaskPublicId | null;
      commentId: TaskCommentId | null;
      approvalId: TaskApprovalId | null;
      approvalDecision?: "approved" | "rejected";
      title: string;
      bodyPreview: string;
    }>,
  ): Promise<void> {
    const nowIso = deps.clock.now().toISOString();
    for (const item of items) {
      const inAppEnabled = await isRecipientInAppKindEnabledInTx(
        repos,
        item.workspaceId,
        item.recipientUserId,
        item.kind,
      );
      let sourceEventId: string | null = null;
      if (inAppEnabled) {
        const record = await repos.inboxItems.createIfAbsent({
          id: deps.idGenerator.next("ibx"),
          workspaceId: item.workspaceId,
          recipientUserId: item.recipientUserId,
          kind: item.kind,
          actorUserId: actor.userId,
          projectId: item.projectId,
          taskId: item.taskId,
          commentId: item.commentId,
          approvalId: item.approvalId,
          title: item.title,
          bodyPreview: item.bodyPreview,
          dedupeKey: item.dedupeKey ?? null,
          createdAt: nowIso,
        });
        if (record) {
          const outboxEv = await appendOutbox(repos, {
            workspaceId: item.workspaceId,
            projectId: item.projectId,
            eventType: "inbox.created",
            action: "inbox.create",
            outcome: "succeeded",
            actor,
            targetType: "inbox",
            targetId: record.id,
            reasonCode: null,
            payload: {
              inboxItemId: record.id,
              recipientUserId: record.recipientUserId,
              kind: record.kind,
              taskId: record.taskId,
              commentId: record.commentId,
              approvalId: record.approvalId,
            },
          });
          sourceEventId = outboxEv.eventId;
        }
      }
      const emailKind =
        item.emailKind === undefined
          ? defaultEmailKindForInboxKind(item.kind)
          : item.emailKind;
      // Do not send email notifications to the actor for their own action.
      if (
        emailKind !== null &&
        (actor.userId === null || item.recipientUserId !== actor.userId)
      ) {
        await enqueueEmailNotificationInTx(repos, deps, {
          workspaceId: item.workspaceId,
          projectId: item.projectId,
          recipientUserId: item.recipientUserId,
          kind: emailKind,
          sourceEventId: sourceEventId ?? deps.idGenerator.next("evt"),
          taskId: item.taskId,
          commentId: item.commentId,
          approvalId: item.approvalId,
          ...(item.approvalDecision !== undefined
            ? { approvalDecision: item.approvalDecision }
            : {}),
        });
      }
    }
  }

  async function resolveMentionedUsersInTx(
    repos: TransactionRepositories,
    workspaceId: WorkspaceId,
    project: ProjectRecord,
    body: string,
    task?: Pick<TaskRecord, "id" | "version">,
  ): Promise<UserId[]> {
    return resolveReadableMentionedUsersInTx(repos, workspaceId, project, body, {
      ...(task ? { task } : {}),
      ...(deps.authzEvaluator ? { authzEvaluator: deps.authzEvaluator } : {}),
    });
  }

  async function hydrateTaskDtosInTx(
    repos: TransactionRepositories,
    workspaceId: WorkspaceId,
    entries: ReadonlyArray<{ task: TaskRecord; project: ProjectRecord }>,
  ): Promise<ReturnType<typeof toTaskDto>[]> {
    if (entries.length === 0) {
      return [];
    }
    const taskIds = entries.map((entry) => entry.task.id);
    const projectIds = Array.from(
      new Set(entries.map((entry) => entry.project.id)),
    );
    const [
      issueKeys,
      namespaces,
      assigneeNames,
      approvalStatuses,
      customFieldsByTaskId,
    ] = await Promise.all([
      repos.issueKeys.findByTaskIds(taskIds),
      repos.issueKeys.findNamespacesByProjectIds(projectIds),
      resolveAssigneeDisplayNames(
        repos,
        entries.map((entry) => entry.task),
      ),
      repos.taskApprovals.latestStatusByTaskIds(workspaceId, taskIds),
      hydrateTasksCustomFieldsInTx(
        repos,
        entries.map((entry) => ({
          id: entry.task.id,
          effectiveProjectId: entry.project.id,
        })),
      ),
    ]);
    const namespaceByProject = new Map<ProjectId, boolean>();
    for (const namespace of namespaces) {
      if (namespace.projectId) {
        namespaceByProject.set(namespace.projectId, true);
      }
    }
    return entries.map((entry) =>
      toTaskDto(
        entry.task,
        entry.project.id,
        issueKeys.get(entry.task.id) ?? null,
        namespaceByProject.get(entry.project.id) === true,
        entry.task.assigneeId
          ? (assigneeNames.get(entry.task.assigneeId) ?? null)
          : undefined,
        approvalStatuses.get(entry.task.id),
        customFieldsByTaskId.get(entry.task.id),
      ),
    );
  }

  async function collectHomeTaskSummaryInTx(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    workspaceId: WorkspaceId,
  ): Promise<{
    entries: Array<{ task: TaskRecord; project: ProjectRecord }>;
    delegatedEntries: Array<{ task: TaskRecord; project: ProjectRecord }>;
    readableTasksByProject: Map<ProjectId, TaskRecord[]>;
    readableTaskTitleById: Map<TaskPublicId, { title: string; projectId: ProjectId }>;
    visibleProjects: Array<{ project: ProjectRecord; role: ProjectRole }>;
  }> {
    if (!actor.userId) {
      return {
        entries: [],
        delegatedEntries: [],
        readableTasksByProject: new Map(),
        readableTaskTitleById: new Map(),
        visibleProjects: [],
      };
    }
    const projects = await repos.projects.listByWorkspace(workspaceId);
    const visibleProjects: Array<{ project: ProjectRecord; role: ProjectRole }> =
      [];
    const preloadedByProject = new Map<
      ProjectId,
      NonNullable<Awaited<ReturnType<typeof resolveActorProjectContext>>>["preloadedContext"]
    >();
    for (const project of projects) {
      const ctx = await resolveActorProjectContext(repos, actor.userId, project);
      const role = ctx?.role ?? null;
      const prjReadAuthz = await evaluateProjectAuthz(repos, actor, project, {
        resourceType: "project",
        resourceId: project.id,
        resourceVersion: project.version,
        action: "read",
        legacyAllowed: canReadProject(role) && role !== null,
        entryPoint: "list",
        ...(ctx ? { preloadedContext: ctx.preloadedContext } : {}),
      });
      if (prjReadAuthz.allowed && role !== null && ctx) {
        visibleProjects.push({ project, role });
        preloadedByProject.set(project.id, ctx.preloadedContext);
      }
    }
    const seen = new Set<TaskPublicId>();
    const entries: Array<{ task: TaskRecord; project: ProjectRecord }> = [];
    const delegatedEntries: Array<{ task: TaskRecord; project: ProjectRecord }> =
      [];
    const readableTasksByProject = new Map<ProjectId, TaskRecord[]>();
    const readableTaskTitleById = new Map<
      TaskPublicId,
      { title: string; projectId: ProjectId }
    >();
    for (const { project, role } of visibleProjects) {
      const preloadedContext = preloadedByProject.get(project.id);
      const projectTasks = await collectProjectTasksInTx(repos, project.id);
      const readableForProject: TaskRecord[] = [];
      for (const task of projectTasks) {
        if (seen.has(task.id)) {
          continue;
        }
        const taskReadAuthz = await evaluateProjectAuthz(
          repos,
          actor,
          project,
          {
            resourceType: "task",
            resourceId: task.id,
            resourceVersion: task.version,
            action: "read",
            legacyAllowed: canReadProject(role),
            entryPoint: "list",
            ...(preloadedContext ? { preloadedContext } : {}),
          },
        );
        if (!taskReadAuthz.allowed) {
          continue;
        }
        seen.add(task.id);
        readableForProject.push(task);
        readableTaskTitleById.set(task.id, {
          title: task.title,
          projectId: project.id,
        });
        if (task.assigneeId === actor.userId) {
          entries.push({ task, project });
        } else if (
          task.createdBy === actor.userId &&
          task.assigneeId !== null
        ) {
          delegatedEntries.push({ task, project });
        }
      }
      readableTasksByProject.set(project.id, readableForProject);
    }
    const sortByDue = (
      a: { task: TaskRecord },
      b: { task: TaskRecord },
    ): number => {
      const dueOrder = compareNullableIsoDate(a.task.dueOn, b.task.dueOn);
      if (dueOrder !== 0) {
        return dueOrder;
      }
      return a.task.id < b.task.id ? -1 : a.task.id > b.task.id ? 1 : 0;
    };
    entries.sort(sortByDue);
    delegatedEntries.sort(sortByDue);
    return {
      entries,
      delegatedEntries,
      readableTasksByProject,
      readableTaskTitleById,
      visibleProjects,
    };
  }

  async function collectMyTaskEntriesInTx(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    workspaceId: WorkspaceId,
  ): Promise<{
    entries: Array<{ task: TaskRecord; project: ProjectRecord }>;
    visibleProjects: Array<{ project: ProjectRecord; role: ProjectRole }>;
  }> {
    if (!actor.userId) {
      return { entries: [], visibleProjects: [] };
    }
    const projects = await repos.projects.listByWorkspace(workspaceId);
    const visibleProjects: Array<{ project: ProjectRecord; role: ProjectRole }> =
      [];
    for (const project of projects) {
      const role = await resolveActorProjectRole(repos, actor.userId, project);
      const prjReadAuthz = await evaluateProjectAuthz(repos, actor, project, {
        resourceType: "project",
        resourceId: project.id,
        resourceVersion: project.version,
        action: "read",
        legacyAllowed: canReadProject(role) && role !== null,
        entryPoint: "list",
      });
      if (prjReadAuthz.allowed && role !== null) {
        visibleProjects.push({ project, role });
      }
    }
    const seen = new Set<TaskPublicId>();
    const entries: Array<{ task: TaskRecord; project: ProjectRecord }> = [];
    for (const { project, role } of visibleProjects) {
      const projectTasks = await collectProjectTasksInTx(repos, project.id);
      for (const task of projectTasks) {
        if (seen.has(task.id) || task.assigneeId !== actor.userId) {
          continue;
        }
        const taskReadAuthz = await evaluateProjectAuthz(
          repos,
          actor,
          project,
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
          continue;
        }
        seen.add(task.id);
        entries.push({ task, project });
      }
    }
    entries.sort((a, b) => {
      const dueOrder = compareNullableIsoDate(a.task.dueOn, b.task.dueOn);
      if (dueOrder !== 0) {
        return dueOrder;
      }
      return a.task.id < b.task.id ? -1 : a.task.id > b.task.id ? 1 : 0;
    });
    return { entries, visibleProjects };
  }

  async function resolveWorkspaceContextInTx(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    workspaceId: WorkspaceId,
  ): Promise<
    | {
        ok: true;
        timezone: string;
        asOfDate: string;
        membershipRole: "admin" | "member" | "viewer";
      }
    | { ok: false; result: WorkUseCaseResult<never> }
  > {
    if (!actor.userId || !isValidEntityId("wks", workspaceId)) {
      return { ok: false, result: fail(404, "NOT_FOUND", "error.notFound") };
    }
    const membership = await repos.memberships.findByWorkspaceAndUser(
      workspaceId,
      actor.userId,
    );
    if (!membership) {
      return { ok: false, result: fail(403, "FORBIDDEN", "error.forbidden") };
    }
    const settings = await repos.workspaceSettings.findByWorkspaceId(workspaceId);
    const timezone = settings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE;
    const asOfDate = formatDateInTimezone(deps.clock.now(), timezone);
    return {
      ok: true,
      timezone,
      asOfDate,
      membershipRole: membership.role,
    };
  }

  async function resolveTrashTaskProjectInTx(
    repos: TransactionRepositories,
    task: TaskRecord,
  ): Promise<ProjectRecord | null> {
    let current: TaskRecord | null = task;
    const visited = new Set<TaskPublicId>();
    for (let hop = 0; hop < MAX_PARENT_HOPS && current; hop += 1) {
      if (current.projectId) {
        const project = await repos.projects.findById(current.projectId);
        if (!project || project.workspaceId !== task.workspaceId) {
          return null;
        }
        return project;
      }
      if (!current.parentTaskId || visited.has(current.parentTaskId)) {
        return null;
      }
      visited.add(current.id);
      current = await repos.tasks.findByIdIncludingDeleted(current.parentTaskId);
      if (current && current.workspaceId !== task.workspaceId) {
        return null;
      }
    }
    return null;
  }

  async function isReadableProjectForActor(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    project: ProjectRecord,
  ): Promise<boolean> {
    const role = await resolveActorProjectRole(repos, actor.userId, project);
    const prjAuthz = await evaluateProjectAuthz(repos, actor, project, {
      resourceType: "project",
      resourceId: project.id,
      resourceVersion: project.version,
      action: "read",
      legacyAllowed: canReadProject(role),
    });
    return prjAuthz.allowed;
  }

  async function collectReadableApprovalsInTx(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    workspaceId: WorkspaceId,
    baseQuery: Omit<import("../persistence.js").TaskApprovalListQuery, "cursor" | "limit">,
    targetLimit: number,
  ): Promise<TaskApprovalRecord[]> {
    const collected: TaskApprovalRecord[] = [];
    const pageSize = Math.max(targetLimit, 100);
    let cursor: { createdAt: string; id: TaskApprovalId } | undefined;
    while (collected.length < targetLimit) {
      const page = await repos.taskApprovals.listByWorkspace({
        ...baseQuery,
        ...(cursor ? { cursor } : {}),
        limit: pageSize,
      });
      if (page.length === 0) {
        break;
      }
      const readable = await filterReadableApprovalsInTx(
        repos,
        actor,
        workspaceId,
        page,
      );
      for (const approval of readable) {
        collected.push(approval);
        if (collected.length >= targetLimit) {
          break;
        }
      }
      if (page.length < pageSize) {
        break;
      }
      const last = page[page.length - 1]!;
      cursor = { createdAt: last.createdAt, id: last.id };
    }
    return collected;
  }

  async function filterReadableApprovalsInTx(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    workspaceId: WorkspaceId,
    records: readonly TaskApprovalRecord[],
  ): Promise<TaskApprovalRecord[]> {
    const visible: TaskApprovalRecord[] = [];
    for (const record of records) {
      const task = await repos.tasks.findById(record.taskId);
      if (!task || task.workspaceId !== workspaceId) {
        continue;
      }
      const resolved = await resolveTaskEffectiveProject(repos, task);
      if (!resolved || resolved.project.workspaceId !== workspaceId) {
        continue;
      }
      const role = await resolveActorProjectRole(
        repos,
        actor.userId,
        resolved.project,
      );
      const taskAuthz = await evaluateProjectAuthz(
        repos,
        actor,
        resolved.project,
        {
          resourceType: "task",
          resourceId: task.id,
          resourceVersion: task.version,
          action: "read",
          legacyAllowed: canReadProject(role),
          entryPoint: "list",
        },
      );
      if (taskAuthz.allowed) {
        visible.push(record);
      }
    }
    return visible;
  }

  function sanitizeActivityDetails(
    payload: Record<string, unknown>,
  ): Record<string, unknown> {
    const allowedKeys = [
      "taskId",
      "taskVersion",
      "version",
      "commentId",
      "approvalId",
      "status",
      "decision",
      "deletedBatchId",
      "deletedDescendantIds",
      "fromProjectId",
      "projectId",
      "issueKey",
      "operationId",
      "bulkAction",
      "count",
    ];
    const details: Record<string, unknown> = {};
    for (const key of allowedKeys) {
      const value = payload[key];
      if (
        typeof value === "string" ||
        typeof value === "number" ||
        typeof value === "boolean" ||
        value === null
      ) {
        details[key] = value;
      } else if (
        Array.isArray(value) &&
        value.every((entry) => typeof entry === "string")
      ) {
        details[key] = value;
      }
    }
    return details;
  }

  function isOutboxEventRelevantToTask(
    event: {
      eventType: string;
      targetType: string;
      targetId: string | null;
      payload: Record<string, unknown>;
    },
    taskId: TaskPublicId,
  ): boolean {
    if (event.eventType.startsWith("note.")) return false;
    if (event.targetType === "task" && event.targetId === taskId) {
      return true;
    }
    if (event.payload.taskId === taskId) {
      return true;
    }
    return (
      (Array.isArray(event.payload.taskIds) &&
        event.payload.taskIds.includes(taskId)) ||
      (Array.isArray(event.payload.deletedDescendantIds) &&
        event.payload.deletedDescendantIds.includes(taskId))
    );
  }

  async function timelineAccess(
    repos: TransactionRepositories, project: ProjectRecord, role: string | null, viewer: UserId,
  ) {
    const admin = await isWorkspaceAdmin(repos, project.workspaceId, viewer);
    // v57 cursors already bind viewerUserId separately. Preserve their digest.
    const cursorAccess = `v1:${project.id}:${role ?? "none"}:${admin ? "a" : "m"}`;
    return { cursorAccess, accessVersion: `${cursorAccess}:${viewer}` };
  }

  return {
    async listTaskComments(
      actor: AuditActorContext,
      taskRef: string,
      options?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<TaskCommentListResponse>> {
      return runReadWithTaskAccess(
        actor,
        taskRef,
        "task.comment.read.denied",
        "task.comment.list",
        options,
        async (repos, ctx) => {
          const records = await repos.taskComments.listByTask(ctx.task.id);
          return {
            ok: true,
            data: {
              contractVersion: CONTRACT_VERSION,
              comments: await toCommentDtos(repos, records),
            },
          };
        },
      );
    },

    async createTaskComment(
      actor: AuditActorContext,
      taskRef: string,
      input: CreateTaskCommentRequest,
      options?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<TaskCommentResponse>> {
      if (!isPlainObject(input) || typeof input.body !== "string") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const body = input.body.trim();
      if (
        body.length === 0 ||
        body.length > MAX_COMMENT_BODY_LENGTH ||
        !fitsTimelineCommentEntryLimit(body)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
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

      for (
        let attempt = 0;
        attempt < MAX_IDEMPOTENCY_RACE_RETRIES + 2;
        attempt += 1
      ) {
        try {
          return await trackedUow.run(async (repos) => {
            const loaded = await loadReadableTask<TaskCommentResponse>(
              repos,
              actor,
              taskRef,
              "task.comment.create.denied",
              "task.comment.create",
              options,
            );
            if (!loaded.ok) {
              return loaded.result;
            }
            const { task, effectiveProject, role } = loaded.ctx;
            const writeAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              effectiveProject,
              {
                resourceType: "task",
                resourceId: task.id,
                resourceVersion: task.version,
                action: "write",
                legacyAllowed: canWriteProjectTasks(role),
              },
            );
            if (!writeAuthz.allowed) {
              await recordDenied(repos, actor, {
                workspaceId: effectiveProject.workspaceId,
                projectId: effectiveProject.id,
                taskId: task.id,
                eventType: "task.comment.create.denied",
                action: "task.comment.create",
                ...(writeAuthz.deniedByDualEnforcement
                  ? {
                      dualDeny: {
                        reasonCode: writeAuthz.reasonCode,
                        policyRevision: writeAuthz.policyRevision,
                      },
                    }
                  : {}),
              });
              return fail(403, "FORBIDDEN", "error.forbidden");
            }
            if (!actor.userId) {
              return fail(401, "UNAUTHORIZED", "error.unauthorized");
            }

            const fingerprint = canonicalizeIdempotencyPayload({
              taskId: task.id,
              body,
            });
            if (idempotencyKey !== null) {
              const existing = await repos.idempotency.findByKey(
                actor.userId,
                COMMENT_CREATE_OPERATION,
                idempotencyKey,
              );
              if (existing) {
                if (existing.requestFingerprint !== fingerprint) {
                  return fail(409, "CONFLICT", "error.idempotencyConflict");
                }
                const replay = await repos.taskComments.findById(
                  existing.targetId as TaskCommentId,
                );
                if (
                  !replay ||
                  replay.taskId !== task.id ||
                  replay.deletedAt !== null
                ) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                return {
                  ok: true,
                  data: {
                    contractVersion: CONTRACT_VERSION,
                    comment: (
                      await toCommentDtos(repos, [replay])
                    )[0]!,
                    idempotentReplay: true,
                  },
                };
              }
            }

            const mediaViolation = await extractAndValidateMarkdownImageRefsInTx(
              repos,
              actor,
              effectiveProject.workspaceId,
              "",
              body,
              deps.authzEvaluator,
            );
            if (mediaViolation) {
              return fail(422, "INVALID_MEDIA_REFERENCE", "error.invalidMediaReference", {
                details: { reason: mediaViolation },
              });
            }

            const mentionedUserIds = await resolveMentionedUsersInTx(
              repos,
              effectiveProject.workspaceId,
              effectiveProject,
              body,
              task,
            );
            const nowIso = deps.clock.now().toISOString();
            const comment = await repos.taskComments.create({
              id: deps.idGenerator.next("cmt"),
              workspaceId: effectiveProject.workspaceId,
              taskId: task.id,
              authorUserId: actor.userId,
              body,
              mentionedUserIds,
              createdAt: nowIso,
            });

            const response: TaskCommentResponse = {
              contractVersion: CONTRACT_VERSION,
              comment: (await toCommentDtos(repos, [comment]))[0]!,
              ...(idempotencyKey !== null ? { idempotentReplay: false } : {}),
            };

            if (idempotencyKey !== null) {
              const inserted = await repos.idempotency.createIfAbsent({
                actorUserId: actor.userId,
                operation: COMMENT_CREATE_OPERATION,
                idempotencyKey,
                requestFingerprint: fingerprint,
                workspaceId: effectiveProject.workspaceId,
                projectId: effectiveProject.id,
                targetType: "task_comment",
                targetId: comment.id,
                responseJson: JSON.stringify(response),
                createdAt: nowIso,
              });
              if (!inserted) {
                throw new IdempotencyRaceRollbackError();
              }
            }

            const commentEv = await appendOutbox(repos, {
              workspaceId: effectiveProject.workspaceId,
              projectId: effectiveProject.id,
              eventType: "task.comment.created",
              action: "task.comment.create",
              outcome: "succeeded",
              actor,
              targetType: "comment",
              targetId: comment.id,
              reasonCode: null,
              payload: {
                taskId: task.id,
                commentId: comment.id,
                taskVersion: task.version,
                commentVersion: comment.version,
                mentionedUserIds,
                bodyPreview: preview(body),
              },
            });

            for (const mentionedUserId of mentionedUserIds) {
              await autoFollowInTx(repos, {
                taskId: task.id,
                workspaceId: effectiveProject.workspaceId,
                userId: mentionedUserId,
                source: "mention",
                addedByUserId: actor.userId,
                nowIso,
              });
            }

            await createInboxItemsInTx(
              repos,
              actor,
              mentionedUserIds.map((recipientUserId) => ({
                workspaceId: effectiveProject.workspaceId,
                projectId: effectiveProject.id,
                recipientUserId,
                kind: "mention" as const,
                taskId: task.id,
                commentId: comment.id,
                approvalId: null,
                title: `Mentioned in ${task.title}`,
                bodyPreview: preview(body),
              })),
            );

            // Notify active followers of new comments (excluding actor and
            // users already notified via @mention). Also preserve comment
            // delivery for an assignee without an explicit unfollow row.
            let extraAssigneeRecipients: UserId[] | undefined;
            if (task.assigneeId) {
              const assigneeFollow = await repos.taskFollowers.find(
                task.id,
                task.assigneeId,
              );
              if (assigneeFollow?.state !== "unfollowed") {
                extraAssigneeRecipients = [task.assigneeId];
              }
            }
            await notifyTaskFollowersInTx(repos, deps, {
              workspaceId: effectiveProject.workspaceId,
              project: effectiveProject,
              task: { id: task.id, version: task.version, title: task.title },
              actor,
              kind: "comment",
              emailKind: "comment",
              excludeUserIds: new Set(mentionedUserIds),
              ...(extraAssigneeRecipients
                ? { extraRecipientUserIds: extraAssigneeRecipients }
                : {}),
              title: `Commented on ${task.title}`,
              bodyPreview: preview(body),
              commentId: comment.id,
              sourceEventId: commentEv.eventId,
              appendOutbox,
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

    async updateTaskComment(
      actor: AuditActorContext,
      taskRef: string,
      commentId: string,
      input: UpdateTaskCommentRequest,
      options?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<TaskCommentResponse>> {
      if (!isValidEntityId("cmt", commentId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (!isPlainObject(input) || typeof input.body !== "string") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const body = input.body.trim();
      if (
        body.length === 0 ||
        body.length > MAX_COMMENT_BODY_LENGTH ||
        !fitsTimelineCommentEntryLimit(body)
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

      return trackedUow.run(async (repos) => {
        const loaded = await loadReadableTask<TaskCommentResponse>(
          repos,
          actor,
          taskRef,
          "task.comment.update.denied",
          "task.comment.update",
          options,
        );
        if (!loaded.ok) {
          return loaded.result;
        }
        const { task, effectiveProject, role } = loaded.ctx;
        const writeAuthz = await evaluateProjectAuthz(
          repos,
          actor,
          effectiveProject,
          {
            resourceType: "task",
            resourceId: task.id,
            resourceVersion: task.version,
            action: "write",
            legacyAllowed: canWriteProjectTasks(role),
          },
        );
        if (!writeAuthz.allowed) {
          await recordDenied(repos, actor, {
            workspaceId: effectiveProject.workspaceId,
            projectId: effectiveProject.id,
            taskId: task.id,
            eventType: "task.comment.update.denied",
            action: "task.comment.update",
            ...(writeAuthz.deniedByDualEnforcement
              ? {
                  dualDeny: {
                    reasonCode: writeAuthz.reasonCode,
                    policyRevision: writeAuthz.policyRevision,
                  },
                }
              : {}),
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (!actor.userId) {
          return fail(401, "UNAUTHORIZED", "error.unauthorized");
        }
        const comment = await repos.taskComments.findById(commentId as TaskCommentId);
        if (
          !comment ||
          comment.taskId !== task.id ||
          comment.deletedAt !== null
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const wsAdmin = await isWorkspaceAdmin(
          repos,
          effectiveProject.workspaceId,
          actor.userId,
        );
        if (comment.authorUserId !== actor.userId && !wsAdmin) {
          await recordDenied(repos, actor, {
            workspaceId: effectiveProject.workspaceId,
            projectId: effectiveProject.id,
            taskId: task.id,
            eventType: "task.comment.update.denied",
            action: "task.comment.update",
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const mediaViolation = await extractAndValidateMarkdownImageRefsInTx(
          repos,
          actor,
          effectiveProject.workspaceId,
          comment.body,
          body,
          deps.authzEvaluator,
        );
        if (mediaViolation) {
          return fail(422, "INVALID_MEDIA_REFERENCE", "error.invalidMediaReference", {
            details: { reason: mediaViolation },
          });
        }

        const mentionedUserIds = await resolveMentionedUsersInTx(
          repos,
          effectiveProject.workspaceId,
          effectiveProject,
          body,
          task,
        );
        const previousMentions = new Set(comment.mentionedUserIds);
        const addedMentions = mentionedUserIds.filter(
          (userId) => !previousMentions.has(userId),
        );
        const updatedAtIso = deps.clock.now().toISOString();
        const updated = await repos.taskComments.updateWithVersion({
          id: comment.id,
          body,
          mentionedUserIds,
          expectedVersion: input.expectedVersion,
          updatedAt: updatedAtIso,
        });
        if (!updated.ok) {
          if (updated.reason === "VERSION_CONFLICT") {
            return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
              currentVersion: updated.currentVersion,
            });
          }
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        await repos.inboxItems.updateBodyPreviewByCommentId(
          comment.id,
          preview(body),
        );

        await appendOutbox(repos, {
          workspaceId: effectiveProject.workspaceId,
          projectId: effectiveProject.id,
          eventType: "task.comment.updated",
          action: "task.comment.update",
          outcome: "succeeded",
          actor,
          targetType: "comment",
          targetId: updated.record.id,
          reasonCode: null,
          payload: {
            taskId: task.id,
            commentId: updated.record.id,
            commentVersion: updated.record.version,
            mentionedUserIds,
            addedMentionedUserIds: addedMentions,
            bodyPreview: preview(body),
          },
        });

        for (const mentionedUserId of addedMentions) {
          await autoFollowInTx(repos, {
            taskId: task.id,
            workspaceId: effectiveProject.workspaceId,
            userId: mentionedUserId,
            source: "mention",
            addedByUserId: actor.userId,
            nowIso: updatedAtIso,
          });
        }

        await createInboxItemsInTx(
          repos,
          actor,
          addedMentions.map((recipientUserId) => ({
            workspaceId: effectiveProject.workspaceId,
            projectId: effectiveProject.id,
            recipientUserId,
            kind: "mention" as const,
            taskId: task.id,
            commentId: updated.record.id,
            approvalId: null,
            title: `Mentioned in ${task.title}`,
            bodyPreview: preview(body),
          })),
        );

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            comment: (await toCommentDtos(repos, [updated.record]))[0]!,
          },
        };
      });
    },

    async deleteTaskComment(
      actor: AuditActorContext,
      taskRef: string,
      commentId: string,
      options?: {
        workspaceId?: WorkspaceId;
        expectedVersion?: number;
      },
    ): Promise<WorkUseCaseResult<TaskCommentResponse>> {
      if (!isValidEntityId("cmt", commentId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        options?.expectedVersion !== undefined &&
        (!Number.isSafeInteger(options.expectedVersion) ||
          options.expectedVersion < 1)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      return trackedUow.run(async (repos) => {
        const loaded = await loadReadableTask<TaskCommentResponse>(
          repos,
          actor,
          taskRef,
          "task.comment.delete.denied",
          "task.comment.delete",
          options,
        );
        if (!loaded.ok) {
          return loaded.result;
        }
        const { task, effectiveProject, role } = loaded.ctx;
        const writeAuthz = await evaluateProjectAuthz(
          repos,
          actor,
          effectiveProject,
          {
            resourceType: "task",
            resourceId: task.id,
            resourceVersion: task.version,
            action: "write",
            legacyAllowed: canWriteProjectTasks(role),
          },
        );
        if (!writeAuthz.allowed) {
          await recordDenied(repos, actor, {
            workspaceId: effectiveProject.workspaceId,
            projectId: effectiveProject.id,
            taskId: task.id,
            eventType: "task.comment.delete.denied",
            action: "task.comment.delete",
            ...(writeAuthz.deniedByDualEnforcement
              ? {
                  dualDeny: {
                    reasonCode: writeAuthz.reasonCode,
                    policyRevision: writeAuthz.policyRevision,
                  },
                }
              : {}),
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (!actor.userId) {
          return fail(401, "UNAUTHORIZED", "error.unauthorized");
        }
        const comment = await repos.taskComments.findById(commentId as TaskCommentId);
        if (
          !comment ||
          comment.taskId !== task.id ||
          comment.deletedAt !== null
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const wsAdmin = await isWorkspaceAdmin(
          repos,
          effectiveProject.workspaceId,
          actor.userId,
        );
        if (comment.authorUserId !== actor.userId && !wsAdmin) {
          await recordDenied(repos, actor, {
            workspaceId: effectiveProject.workspaceId,
            projectId: effectiveProject.id,
            taskId: task.id,
            eventType: "task.comment.delete.denied",
            action: "task.comment.delete",
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        if (options?.expectedVersion === undefined) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const deleted = await repos.taskComments.softDelete({
          id: comment.id,
          expectedVersion: options.expectedVersion,
          deletedAt: deps.clock.now().toISOString(),
        });
        if (!deleted.ok) {
          if (deleted.reason === "VERSION_CONFLICT") {
            return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
              currentVersion: deleted.currentVersion,
            });
          }
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        await repos.inboxItems.clearBodyPreviewByCommentId(comment.id);

        await appendOutbox(repos, {
          workspaceId: effectiveProject.workspaceId,
          projectId: effectiveProject.id,
          eventType: "task.comment.deleted",
          action: "task.comment.delete",
          outcome: "succeeded",
          actor,
          targetType: "comment",
          targetId: deleted.record.id,
          reasonCode: null,
          payload: {
            taskId: task.id,
            commentId: deleted.record.id,
            commentVersion: deleted.record.version,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            comment: (await toCommentDtos(repos, [deleted.record]))[0]!,
          },
        };
      });
    },

    async listTaskApprovals(
      actor: AuditActorContext,
      taskRef: string,
      options?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<TaskApprovalListResponse>> {
      return runReadWithTaskAccess(
        actor,
        taskRef,
        "task.approval.read.denied",
        "task.approval.list",
        options,
        async (repos, ctx) => {
          const records = await repos.taskApprovals.listByTask(ctx.task.id);
          return {
            ok: true,
            data: {
              contractVersion: CONTRACT_VERSION,
              approvals: await toApprovalDtos(repos, records),
            },
          };
        },
      );
    },

    async requestTaskApproval(
      actor: AuditActorContext,
      taskRef: string,
      input: RequestTaskApprovalRequest,
      options?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<TaskApprovalResponse>> {
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (input.note !== undefined && typeof input.note !== "string") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const note = typeof input.note === "string" ? input.note.trim() : "";
      if (note.length > MAX_APPROVAL_NOTE_LENGTH) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.approverUserId !== undefined &&
        input.approverUserId !== null &&
        (typeof input.approverUserId !== "string" ||
          !isValidEntityId("usr", input.approverUserId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const approverUserId = input.approverUserId ?? null;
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

      for (
        let attempt = 0;
        attempt < MAX_IDEMPOTENCY_RACE_RETRIES + 2;
        attempt += 1
      ) {
        try {
          return await trackedUow.run(async (repos) => {
            const loaded = await loadReadableTask<TaskApprovalResponse>(
              repos,
              actor,
              taskRef,
              "task.approval.request.denied",
              "task.approval.request",
              options,
              { approverUserId },
            );
            if (!loaded.ok) {
              return loaded.result;
            }
            const { task, effectiveProject, role } = loaded.ctx;
            const writeAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              effectiveProject,
              {
                resourceType: "task",
                resourceId: task.id,
                resourceVersion: task.version,
                action: "write",
                legacyAllowed: canWriteProjectTasks(role),
              },
            );
            if (!writeAuthz.allowed) {
              await recordDenied(repos, actor, {
                workspaceId: effectiveProject.workspaceId,
                projectId: effectiveProject.id,
                taskId: task.id,
                targets: { approverUserId },
                eventType: "task.approval.request.denied",
                action: "task.approval.request",
                ...(writeAuthz.deniedByDualEnforcement
                  ? {
                      dualDeny: {
                        reasonCode: writeAuthz.reasonCode,
                        policyRevision: writeAuthz.policyRevision,
                      },
                    }
                  : {}),
              });
              return fail(403, "FORBIDDEN", "error.forbidden");
            }
            if (!actor.userId) {
              return fail(401, "UNAUTHORIZED", "error.unauthorized");
            }

            if (approverUserId) {
              const approverUser = await repos.users.findById(approverUserId);
              const approverMembership =
                await repos.memberships.findByWorkspaceAndUser(
                  effectiveProject.workspaceId,
                  approverUserId,
                );
              if (!approverUser) {
                return fail(400, "VALIDATION_ERROR", "error.validation");
              }
              const approverRole = approverMembership && approverUser.disabledAt === null
                ? await resolveActorProjectRole(repos, approverUserId, effectiveProject)
                : null;
              if (!canWriteProjectTasks(approverRole)) {
                await recordDenied(repos, actor, {
                  workspaceId: effectiveProject.workspaceId,
                  projectId: effectiveProject.id,
                  taskId: task.id,
                  targets: { approverUserId },
                  denialReason: "APPROVER_INELIGIBLE",
                  eventType: "task.approval.request.denied",
                  action: "task.approval.request",
                });
                return fail(400, "VALIDATION_ERROR", "error.validation");
              }
            }

            const fingerprint = canonicalizeIdempotencyPayload({
              taskId: task.id,
              approverUserId,
              note,
            });
            if (idempotencyKey !== null) {
              const existing = await repos.idempotency.findByKey(
                actor.userId,
                APPROVAL_REQUEST_OPERATION,
                idempotencyKey,
              );
              if (existing) {
                if (existing.requestFingerprint !== fingerprint) {
                  return fail(409, "CONFLICT", "error.idempotencyConflict");
                }
                const replay = await repos.taskApprovals.findById(
                  existing.targetId as TaskApprovalId,
                );
                if (!replay || replay.taskId !== task.id) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                return {
                  ok: true,
                  data: {
                    contractVersion: CONTRACT_VERSION,
                    approval: (await toApprovalDtos(repos, [replay]))[0]!,
                    idempotentReplay: true,
                  },
                };
              }
            }

            const nowIso = deps.clock.now().toISOString();
            const approval = await repos.taskApprovals.create({
              id: deps.idGenerator.next("apr"),
              workspaceId: effectiveProject.workspaceId,
              taskId: task.id,
              requestedBy: actor.userId,
              approverUserId,
              requestNote: note,
              createdAt: nowIso,
            });
            const response: TaskApprovalResponse = {
              contractVersion: CONTRACT_VERSION,
              approval: (await toApprovalDtos(repos, [approval]))[0]!,
              ...(idempotencyKey !== null ? { idempotentReplay: false } : {}),
            };

            if (idempotencyKey !== null) {
              const inserted = await repos.idempotency.createIfAbsent({
                actorUserId: actor.userId,
                operation: APPROVAL_REQUEST_OPERATION,
                idempotencyKey,
                requestFingerprint: fingerprint,
                workspaceId: effectiveProject.workspaceId,
                projectId: effectiveProject.id,
                targetType: "task_approval",
                targetId: approval.id,
                responseJson: JSON.stringify(response),
                createdAt: nowIso,
              });
              if (!inserted) {
                throw new IdempotencyRaceRollbackError();
              }
            }

            await appendOutbox(repos, {
              workspaceId: effectiveProject.workspaceId,
              projectId: effectiveProject.id,
              eventType: "task.approval.requested",
              action: "task.approval.request",
              outcome: "succeeded",
              actor,
              targetType: "approval",
              targetId: approval.id,
              reasonCode: null,
              payload: {
                taskId: task.id,
                approvalId: approval.id,
                status: approval.status,
                approverUserId,
                requestedBy: approval.requestedBy,
                approvalVersion: approval.version,
                taskVersion: task.version,
              },
            });

            if (approverUserId) {
              await autoFollowInTx(repos, {
                taskId: task.id,
                workspaceId: effectiveProject.workspaceId,
                userId: approverUserId,
                source: "approval",
                addedByUserId: actor.userId,
                nowIso,
              });
              await createInboxItemsInTx(repos, actor, [
                {
                  workspaceId: effectiveProject.workspaceId,
                  projectId: effectiveProject.id,
                  recipientUserId: approverUserId,
                  kind: "approval_requested",
                  taskId: task.id,
                  commentId: null,
                  approvalId: approval.id,
                  title: `Approval requested: ${task.title}`,
                  bodyPreview: preview(note || task.title),
                },
              ]);
            }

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

    async decideTaskApproval(
      actor: AuditActorContext,
      taskRef: string,
      approvalId: string,
      input: DecideTaskApprovalRequest,
      options?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<TaskApprovalResponse>> {
      if (!isValidEntityId("apr", approvalId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (!isPlainObject(input) || !isValidApprovalDecision(input.decision)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (input.note !== undefined && typeof input.note !== "string") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const note = typeof input.note === "string" ? input.note.trim() : "";
      if (note.length > MAX_APPROVAL_NOTE_LENGTH) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        typeof input.expectedVersion !== "number" ||
        !Number.isSafeInteger(input.expectedVersion) ||
        input.expectedVersion < 1
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const blocked = await checkAuditBackpressure<TaskApprovalResponse>(
        "task.approval.decide",
      );
      if (blocked) return blocked;

      return trackedUow.run(async (repos) => {
        const loaded = await loadReadableTask<TaskApprovalResponse>(
          repos,
          actor,
          taskRef,
          "task.approval.decide.denied",
          "task.approval.decide",
          options,
          { approvalId },
        );
        if (!loaded.ok) {
          return loaded.result;
        }
        const { task, effectiveProject, role } = loaded.ctx;
        const writeAuthz = await evaluateProjectAuthz(
          repos,
          actor,
          effectiveProject,
          {
            resourceType: "task",
            resourceId: task.id,
            resourceVersion: task.version,
            action: "write",
            legacyAllowed: canWriteProjectTasks(role),
          },
        );
        if (!writeAuthz.allowed) {
          await recordDenied(repos, actor, {
            workspaceId: effectiveProject.workspaceId,
            projectId: effectiveProject.id,
            taskId: task.id,
            targets: { approvalId },
            eventType: "task.approval.decide.denied",
            action: "task.approval.decide",
            ...(writeAuthz.deniedByDualEnforcement
              ? {
                  dualDeny: {
                    reasonCode: writeAuthz.reasonCode,
                    policyRevision: writeAuthz.policyRevision,
                  },
                }
              : {}),
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (!actor.userId) {
          return fail(401, "UNAUTHORIZED", "error.unauthorized");
        }

        const locked =
          (await repos.taskApprovals.findByIdForUpdate(
            approvalId as TaskApprovalId,
          )) ?? null;
        if (!locked || locked.taskId !== task.id) {
          if (locked) {
            await recordDenied(repos, actor, {
              workspaceId: effectiveProject.workspaceId,
              projectId: effectiveProject.id,
              taskId: task.id,
              targets: { approvalId },
              denialReason: "APPROVAL_TASK_MISMATCH",
              eventType: "task.approval.decide.denied",
              action: "task.approval.decide",
            });
          }
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (locked.source === "workflow") {
          return fail(409, "CONFLICT", "error.conflict", {
            currentVersion: locked.version,
          });
        }
        if (!canDecideTaskApproval(locked.status)) {
          return fail(409, "CONFLICT", "error.conflict", {
            currentVersion: locked.version,
          });
        }

        const wsAdmin = await isWorkspaceAdmin(
          repos,
          effectiveProject.workspaceId,
          actor.userId,
        );
        const canDecide =
          locked.approverUserId !== null
            ? locked.approverUserId === actor.userId || wsAdmin
            : wsAdmin || canWriteProjectTasks(role);
        if (!canDecide) {
          await recordDenied(repos, actor, {
            workspaceId: effectiveProject.workspaceId,
            projectId: effectiveProject.id,
            taskId: task.id,
            targets: { approvalId },
            eventType: "task.approval.decide.denied",
            action: "task.approval.decide",
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const decided = await repos.taskApprovals.decideWithVersion({
          id: locked.id,
          decision: input.decision,
          decisionNote: note,
          decidedBy: actor.userId,
          expectedVersion: input.expectedVersion,
          decidedAt: deps.clock.now().toISOString(),
        });
        if (!decided.ok) {
          if (decided.reason === "NOT_PENDING") {
            return fail(409, "CONFLICT", "error.conflict", {
              currentVersion: decided.record.version,
            });
          }
          if (decided.reason === "VERSION_CONFLICT") {
            return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
              currentVersion: decided.currentVersion,
            });
          }
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        await appendOutbox(repos, {
          workspaceId: effectiveProject.workspaceId,
          projectId: effectiveProject.id,
          eventType: "task.approval.decided",
          action: "task.approval.decide",
          outcome: "succeeded",
          actor,
          targetType: "approval",
          targetId: decided.record.id,
          reasonCode: null,
          payload: {
            taskId: task.id,
            approvalId: decided.record.id,
            status: decided.record.status,
            decision: input.decision,
            decidedBy: actor.userId,
            approvalVersion: decided.record.version,
          },
        });

        await createInboxItemsInTx(repos, actor, [
          {
            workspaceId: effectiveProject.workspaceId,
            projectId: effectiveProject.id,
            recipientUserId: decided.record.requestedBy,
            kind: "approval_decided",
            taskId: task.id,
            commentId: null,
            approvalId: decided.record.id,
            approvalDecision: input.decision,
            title: `Approval ${decided.record.status}: ${task.title}`,
            bodyPreview: preview(note || task.title),
          },
        ]);

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            approval: (await toApprovalDtos(repos, [decided.record]))[0]!,
          },
        };
      });
    },

    async cancelTaskApproval(
      actor: AuditActorContext,
      taskRef: string,
      approvalId: string,
      options?: {
        workspaceId?: WorkspaceId;
        expectedVersion?: number;
      },
    ): Promise<WorkUseCaseResult<TaskApprovalResponse>> {
      if (!isValidEntityId("apr", approvalId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        options?.expectedVersion !== undefined &&
        (!Number.isSafeInteger(options.expectedVersion) ||
          options.expectedVersion < 1)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      return trackedUow.run(async (repos) => {
        const loaded = await loadReadableTask<TaskApprovalResponse>(
          repos,
          actor,
          taskRef,
          "task.approval.cancel.denied",
          "task.approval.cancel",
          options,
          { approvalId },
        );
        if (!loaded.ok) {
          return loaded.result;
        }
        const { task, effectiveProject, role } = loaded.ctx;
        const writeAuthz = await evaluateProjectAuthz(
          repos,
          actor,
          effectiveProject,
          {
            resourceType: "task",
            resourceId: task.id,
            resourceVersion: task.version,
            action: "write",
            legacyAllowed: canWriteProjectTasks(role),
          },
        );
        if (!writeAuthz.allowed) {
          await recordDenied(repos, actor, {
            workspaceId: effectiveProject.workspaceId,
            projectId: effectiveProject.id,
            taskId: task.id,
            targets: { approvalId },
            eventType: "task.approval.cancel.denied",
            action: "task.approval.cancel",
            ...(writeAuthz.deniedByDualEnforcement
              ? {
                  dualDeny: {
                    reasonCode: writeAuthz.reasonCode,
                    policyRevision: writeAuthz.policyRevision,
                  },
                }
              : {}),
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (!actor.userId) {
          return fail(401, "UNAUTHORIZED", "error.unauthorized");
        }
        const locked =
          (await repos.taskApprovals.findByIdForUpdate(
            approvalId as TaskApprovalId,
          )) ?? null;
        if (!locked || locked.taskId !== task.id) {
          if (locked) {
            await recordDenied(repos, actor, {
              workspaceId: effectiveProject.workspaceId,
              projectId: effectiveProject.id,
              taskId: task.id,
              targets: { approvalId },
              denialReason: "APPROVAL_TASK_MISMATCH",
              eventType: "task.approval.cancel.denied",
              action: "task.approval.cancel",
            });
          }
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (locked.source === "workflow") {
          return fail(409, "CONFLICT", "error.conflict", {
            currentVersion: locked.version,
          });
        }
        const wsAdmin = await isWorkspaceAdmin(
          repos,
          effectiveProject.workspaceId,
          actor.userId,
        );
        if (locked.requestedBy !== actor.userId && !wsAdmin) {
          await recordDenied(repos, actor, {
            workspaceId: effectiveProject.workspaceId,
            projectId: effectiveProject.id,
            taskId: task.id,
            targets: { approvalId },
            eventType: "task.approval.cancel.denied",
            action: "task.approval.cancel",
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (!canDecideTaskApproval(locked.status)) {
          return fail(409, "CONFLICT", "error.conflict", {
            currentVersion: locked.version,
          });
        }

        if (options?.expectedVersion === undefined) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const cancelled = await repos.taskApprovals.cancelWithVersion({
          id: locked.id,
          expectedVersion: options.expectedVersion,
          updatedAt: deps.clock.now().toISOString(),
        });
        if (!cancelled.ok) {
          if (cancelled.reason === "NOT_PENDING") {
            return fail(409, "CONFLICT", "error.conflict", {
              currentVersion: cancelled.record.version,
            });
          }
          if (cancelled.reason === "VERSION_CONFLICT") {
            return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
              currentVersion: cancelled.currentVersion,
            });
          }
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        await appendOutbox(repos, {
          workspaceId: effectiveProject.workspaceId,
          projectId: effectiveProject.id,
          eventType: "task.approval.cancelled",
          action: "task.approval.cancel",
          outcome: "succeeded",
          actor,
          targetType: "approval",
          targetId: cancelled.record.id,
          reasonCode: null,
          payload: {
            taskId: task.id,
            approvalId: cancelled.record.id,
            status: cancelled.record.status,
            approvalVersion: cancelled.record.version,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            approval: (await toApprovalDtos(repos, [cancelled.record]))[0]!,
          },
        };
      });
    },

    async listTaskActivity(
      actor: AuditActorContext,
      taskRef: string,
      options?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<TaskActivityResponse>> {
      return runReadWithTaskAccess(
        actor,
        taskRef,
        "task.activity.read.denied",
        "task.activity.list",
        options,
        async (repos, ctx) => {
          const { task, effectiveProject } = ctx;
          const allEvents = await repos.taskTimeline.listActivity(
            effectiveProject.workspaceId, task.id,
          );
          const relevant = allEvents.filter((event) => {
            if (
              event.eventType === "inbox.created" ||
              event.eventType === "inbox.updated" ||
              event.eventType.endsWith(".denied")
            ) {
              return false;
            }
            return isOutboxEventRelevantToTask(event, task.id);
          });
          relevant.sort((a, b) =>
            a.occurredAt !== b.occurredAt
              ? a.occurredAt < b.occurredAt
                ? 1
                : -1
              : a.id < b.id
                ? 1
                : a.id > b.id
                  ? -1
                  : 0,
          );
          const page = relevant.slice(0, 200);
          const actorIds = page
            .map((event) => event.actorUserId)
            .filter((id): id is UserId => id !== null);
          const names = await userDisplayNames(repos, actorIds);
          const items: TaskActivityItemDto[] = page.map((event) => ({
            id: event.eventId,
            eventId: event.eventId,
            eventType: event.eventType,
            action: event.action,
            actorUserId: event.actorUserId,
            actorDisplayName: event.actorUserId
              ? (names.get(event.actorUserId) ?? null)
              : null,
            targetType: event.targetType,
            targetId: event.targetId,
            details: sanitizeActivityDetails(event.payload),
            occurredAt: event.occurredAt,
          }));
          return {
            ok: true,
            data: {
              contractVersion: CONTRACT_VERSION,
              taskId: task.id,
              items,
            },
          };
        },
      );
    },

    async taskTimelineBookmark(
      actor: AuditActorContext, taskRef: string, workspaceId: WorkspaceId, change?: TaskBookmarkChange,
    ): Promise<WorkUseCaseResult<BookmarkSnapshot>> {
      if (change !== undefined) {
        const target = change?.target;
        if (!change || typeof change !== "object" || Object.keys(change).length !== 4 ||
            !isValidTimelineIdentifier(change.operationId) || typeof change.accessVersion !== "string" ||
            !Number.isInteger(change.expectedRevision) || change.expectedRevision < 0 ||
            change.expectedRevision >= 2147483647 ||
            (target !== null && (!target || Object.keys(target).length !== 2 ||
              !isValidTimelineIdentifier(target.entryId) || !Number.isSafeInteger(target.projectionVersion) ||
              target.projectionVersion < 1))) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }
      return trackedUow.run(async repos => {
        const loaded = await loadReadableTask<BookmarkSnapshot>(
          repos, actor, taskRef, "task.timeline.read.denied", "task.timeline.list", { workspaceId },
        );
        if (!loaded.ok) return loaded.result;
        if (!actor.userId) return fail(401, "UNAUTHORIZED", "error.unauthorized");
        const { task, effectiveProject, role } = loaded.ctx;
        const { accessVersion } = await timelineAccess(repos, effectiveProject, role, actor.userId);
        if (effectiveProject.workspaceId !== workspaceId) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const writable = canWriteProjectTasks(role);
        if (change && (!writable || change.accessVersion !== accessVersion)) {
          await appendOutbox(repos, {
            workspaceId, projectId: effectiveProject.id, actor,
            eventType: "task.timeline.bookmark.update.denied",
            action: "task.timeline.bookmark.update", outcome: "denied",
            targetType: "task", targetId: task.id,
            reasonCode: writable ? "ACCESS_VERSION_MISMATCH" : "FORBIDDEN", payload: {},
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const key = { workspaceId, taskId: task.id, userId: actor.userId };
        const scope = { tenantId: workspaceId, subject: { type: "task", id: task.id } };
        const conflict = () => fail(409, "IDEMPOTENCY_CONFLICT", "error.idempotencyConflict");
        const visibleVersion = async (id: string) =>
          (await repos.taskTimeline.bookmarkCommentVersion(key, id, !!change)) ?? 0;
        if (change) {
          const { expectedRevision, operationId, target } = change;
          const version = target ? await visibleVersion(target.entryId) : null;
          if (target && (!version || version < target.projectionVersion)) return conflict();
          const next = {
            revision: expectedRevision + 1, operationId,
            commentId: target?.entryId ?? null, projectionVersion: target?.projectionVersion ?? null,
          };
          // After an edit only a replay of a previously committed operation is valid.
          if (version !== next.projectionVersion || !await repos.taskTimeline.writeBookmark(key, next)) {
            // A lost response may be retried only for the same revision and payload.
            const row = await repos.taskTimeline.readBookmark(key);
            if (!row || row.operationId !== operationId || row.revision !== next.revision ||
                row.commentId !== next.commentId || row.projectionVersion !== next.projectionVersion) return conflict();
          }
          return { ok: true, data: { scope, accessVersion, revision: next.revision, target } };
        }
        const row = await repos.taskTimeline.readBookmark(key);
        const target = row?.commentId && row.projectionVersion &&
          await visibleVersion(row.commentId) >= row.projectionVersion
          ? { entryId: row.commentId, projectionVersion: row.projectionVersion } : null;
        return { ok: true, data: { scope, accessVersion, revision: row?.revision ?? 0, target } };
      });
    },

    async summarizeTaskTimeline(
      actor: AuditActorContext, taskRef: string, workspaceId: WorkspaceId, periodHours: 24 | 168,
    ): Promise<WorkUseCaseResult<TaskTimelineSummaryResponse>> {
      if (periodHours !== 24 && periodHours !== 168) return fail(400, "VALIDATION_ERROR", "error.validation");
      return trackedUow.run(async repos => {
        const loaded = await loadReadableTask<TaskTimelineSummaryResponse>(
          repos, actor, taskRef, "task.timeline.read.denied", "task.timeline.list", { workspaceId },
        );
        if (!loaded.ok) return loaded.result;
        if (!actor.userId) return fail(401, "UNAUTHORIZED", "error.unauthorized");
        const { task, effectiveProject, role } = loaded.ctx;
        const { accessVersion } = await timelineAccess(repos, effectiveProject, role, actor.userId);
        const now = deps.clock.now();
        const until = now.toISOString();
        const from = new Date(now.getTime() - periodHours * 3600000).toISOString();
        const counts = await repos.taskTimeline.summarize({ workspaceId: effectiveProject.workspaceId, taskId: task.id, from, until });
        const buckets: TaskTimelineSummaryResponse["summary"]["buckets"] = counts.map(({family, count, firstId}) =>
          firstId ? {family, count, first: {entryId: firstId}} : {family, count: 0, first: null});
        return { ok: true, data: { contractVersion: CONTRACT_VERSION, summary: {
          scope: { tenantId: effectiveProject.workspaceId, subject: { type: "task", id: task.id } },
          accessVersion, from, until, buckets,
        } } };
      });
    },

    async listTaskTimeline(
      actor: AuditActorContext,
      taskRef: string,
      options?: {
        workspaceId?: WorkspaceId;
        cursor?: string;
        anchorId?: string;
        newer?: boolean;
        limit?: number;
        eventTypes?: readonly string[];
      },
    ): Promise<WorkUseCaseResult<TaskTimelineListResponse>> {
      let pageSize: number = LIMITS.pageSizeDefault;
      if (options?.limit !== undefined) {
        if (
          typeof options.limit !== "number" ||
          !Number.isSafeInteger(options.limit) ||
          options.limit < 1 ||
          options.limit > LIMITS.pageSizeMax
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        pageSize = options.limit;
      }

      const anchorId = options?.anchorId;
      const newer = options?.newer === true;
      if (newer && (!anchorId || pageSize < 2)) return fail(400, "VALIDATION_ERROR", "error.validation");
      if (anchorId !== undefined && (!isValidTimelineIdentifier(anchorId) || options?.cursor !== undefined)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (options?.cursor !== undefined) {
        if (
          typeof options.cursor !== "string" ||
          options.cursor.length === 0 ||
          utf8ByteLength(options.cursor) > LIMITS.cursorBytesMax ||
          CONTROL_CHAR_REGEX.test(options.cursor)
        ) {
          return fail(400, "CONTRACT_INVALID", "error.validation");
        }
      }

      let normalizedEventTypes: string[] = [];
      if (options?.eventTypes !== undefined) {
        const seen = new Set<string>();
        for (const rawType of options.eventTypes) {
          if (!isValidTimelineIdentifier(rawType)) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          seen.add(rawType);
        }
        if (seen.size > LIMITS.filterEventTypesMax) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        normalizedEventTypes = Array.from(seen).sort();
      }
      const eventTypeFilterSet =
        normalizedEventTypes.length > 0 ? new Set(normalizedEventTypes) : null;
      const canonicalFilterJson = JSON.stringify({
        eventTypes: normalizedEventTypes,
      });

      return trackedUow.run(async (repos) => {
        const loaded = await loadReadableTask<TaskTimelineListResponse>(
          repos,
          actor,
          taskRef,
          "task.timeline.read.denied",
          "task.timeline.list",
          options?.workspaceId ? { workspaceId: options.workspaceId } : undefined,
        );
        if (!loaded.ok) {
          return loaded.result;
        }
        const { task, effectiveProject, role } = loaded.ctx;
        if (!actor.userId) {
          return fail(401, "UNAUTHORIZED", "error.unauthorized");
        }

        const nowDate = deps.clock.now();
        const nowIso = toStrictUtcIso(nowDate.toISOString());
        const { cursorAccess, accessVersion } = await timelineAccess(repos, effectiveProject, role, actor.userId);
        // Only cursor reads and writes need the deletion digest.
        const cursorVersion = async () => timelineCursorVersion(
          cursorAccess, await repos.taskTimeline.deletedVersions(task.id),
        );

        let cursorRow: Awaited<
          ReturnType<TransactionRepositories["taskTimeline"]["findCursorByToken"]>
        > = null;
        if (options?.cursor !== undefined) {
          cursorRow = await repos.taskTimeline.findCursorByToken(options.cursor);
          if (!cursorRow || cursorRow.expiresAt <= nowIso) {
            return fail(410, "CURSOR_EXPIRED", "error.notFound");
          }
          if (
            cursorRow.workspaceId !== effectiveProject.workspaceId ||
            cursorRow.taskId !== task.id ||
            cursorRow.viewerUserId !== actor.userId ||
            cursorRow.filterJson !== canonicalFilterJson
          ) {
            return fail(400, "CONTRACT_INVALID", "error.validation");
          }
          if (cursorRow.accessVersion !== await cursorVersion()) {
            return fail(410, "CURSOR_EXPIRED", "error.notFound");
          }
        }

        const { comments, events, hasOlder } = await repos.taskTimeline.readWindow({
          newer,
          workspaceId: effectiveProject.workspaceId,
          taskId: task.id,
          eventTypes: normalizedEventTypes,
          limit: pageSize + 1,
          ...(cursorRow && { before: cursorRow.lastSortKey }),
          ...(anchorId && { anchorId }),
        });
        const relevantEvents = events.filter((event) => {
          if (
            event.eventType === "inbox.created" ||
            event.eventType === "inbox.updated" ||
            event.eventType.endsWith(".denied") ||
            TIMELINE_EXCLUDED_COMMENT_EVENTS.has(event.eventType)
          ) {
            return false;
          }
          return isOutboxEventRelevantToTask(event, task.id);
        });

        const userIdsToResolve: UserId[] = [];
        for (const comment of comments) {
          if (comment.deletedAt === null) {
            userIdsToResolve.push(comment.authorUserId);
          }
        }
        for (const event of relevantEvents) {
          if (event.actorUserId) {
            userIdsToResolve.push(event.actorUserId);
          }
        }
        const names = await userDisplayNames(repos, userIdsToResolve);

        const scope: TimelineScope = {
          tenantId: effectiveProject.workspaceId,
          subject: { type: "task", id: task.id },
        };

        type RankedTimelineEntry = {
          sortKey: string;
          entry: TimelineEntry;
        };

        const ranked: RankedTimelineEntry[] = [];

        for (const comment of comments) {
          const recordedAt = toStrictUtcIso(comment.createdAt);
          const sortKey = `${recordedAt}|${comment.id}`;
          if (comment.deletedAt !== null) {
            ranked.push({
              sortKey,
              entry: {
                schemaVersion: 1,
                id: comment.id,
                scope,
                projectionVersion: comment.version,
                family: "comment",
                eventType: "comment.created",
                recordedAt,
                audience: "participants",
                actor: { kind: "system", label: "System" },
                summary: "Deleted",
                source: { name: "prood.comments" },
                contentState: "deleted",
              },
            });
          } else {
            ranked.push({
              sortKey,
              entry: buildVisibleCommentTimelineEntry({
                id: comment.id,
                scope,
                projectionVersion: comment.version,
                recordedAt,
                authorUserId: comment.authorUserId,
                authorLabel:
                  names.get(comment.authorUserId) ?? comment.authorUserId,
                body: comment.body,
              }),
            });
          }
        }

        for (const event of relevantEvents) {
          const recordedAt = toStrictUtcIso(event.occurredAt);
          const sortKey = `${recordedAt}|${event.eventId}`;
          const eventType = isValidTimelineIdentifier(event.eventType)
            ? event.eventType
            : "task.activity";
          ranked.push({
            sortKey,
            entry: {
              schemaVersion: 1,
              id: event.eventId,
              scope,
              projectionVersion: 1,
              family: "activity",
              eventType,
              recordedAt,
              audience: "participants",
              actor: event.actorUserId
                ? {
                    kind: "user",
                    id: event.actorUserId,
                    label: safeActorLabel(
                      names.get(event.actorUserId),
                      event.actorUserId,
                    ),
                  }
                : { kind: "system", label: "System" },
              summary: safeTimelineSummary(
                event.action || event.eventType,
                "Activity",
              ),
              source: {
                name: "prood.activity",
                eventId: event.eventId,
              },
              contentState: "visible",
              content: {
                kind: "activity",
              },
            },
          });
        }

        ranked.sort((a, b) =>
          a.sortKey === b.sortKey ? 0 : a.sortKey < b.sortKey ? 1 : -1,
        );

        if (newer) ranked.reverse();
        const filtered = eventTypeFilterSet
          ? ranked.filter((item) => eventTypeFilterSet.has(item.entry.eventType))
          : ranked;

        if (anchorId && filtered[0]?.entry.id !== anchorId) filtered.length = 0;
        const upperSortKey = cursorRow
          ? cursorRow.upperSortKey
          : (filtered[0]?.sortKey ?? "");
        const windowed = cursorRow
          ? filtered.filter(
              (item) =>
                item.sortKey <= cursorRow.upperSortKey &&
                item.sortKey < cursorRow.lastSortKey,
            )
          : filtered;

        const canWrite = canWriteProjectTasks(role);
        const capabilities = {
          commentAudiences: canWrite ? (["participants"] as const) : ([] as const),
          maxCommentBytes: canWrite ? LIMITS.plainTextBytesMax : 0,
        };
        const viewId = cursorRow ? cursorRow.viewId : `view_${generateOpaqueToken(12)}`;

        const emitted: RankedTimelineEntry[] = [];
        const baseEnvelopeBytes = utf8ByteLength(
          JSON.stringify({
            scope,
            viewId,
            accessVersion,
            entries: [],
            nextCursor: "x".repeat(64),
            capabilities,
          }),
        );
        let currentPageBytes = baseEnvelopeBytes;
        for (const candidate of windowed) {
          if (emitted.length >= pageSize) {
            break;
          }
          const entryBytes = utf8ByteLength(JSON.stringify(candidate.entry));
          if (entryBytes > LIMITS.entryBytesMax) {
            return fail(422, "CONTRACT_INVALID", "error.generic");
          }
          const addedBytes = entryBytes + (emitted.length > 0 ? 1 : 0);
          if (
            emitted.length > 0 &&
            currentPageBytes + addedBytes > LIMITS.pageResponseBytesMax
          ) {
            break;
          }
          emitted.push(candidate);
          currentPageBytes += addedBytes;
        }

        const hasMore = emitted.length < windowed.length;
        // Select nearest first under both limits. The public page remains descending.
        if (newer) emitted.reverse();
        let nextCursor: string | null = null;
        if ((newer ? hasOlder : hasMore) && emitted.length > 0) {
          const lastSortKey = emitted[emitted.length - 1]!.sortKey;
          const token = generateOpaqueToken(32);
          const expiresAt = toStrictUtcIso(
            new Date(nowDate.getTime() + TIMELINE_CURSOR_TTL_MS).toISOString(),
          );
          await repos.taskTimeline.deleteExpiredCursors(nowIso);
          await repos.taskTimeline.createCursor({
            token,
            workspaceId: effectiveProject.workspaceId,
            taskId: task.id,
            viewerUserId: actor.userId,
            viewId,
            accessVersion: cursorRow?.accessVersion ?? await cursorVersion(),
            filterJson: canonicalFilterJson,
            upperSortKey: newer ? emitted[0]!.sortKey : upperSortKey,
            lastSortKey,
            expiresAt,
            createdAt: nowIso,
          });
          nextCursor = token;
        }

        const page: TimelinePage = {
          scope,
          viewId,
          accessVersion,
          entries: emitted.map((item) => item.entry),
          nextCursor,
          capabilities: {
            commentAudiences: [...capabilities.commentAudiences],
            maxCommentBytes: capabilities.maxCommentBytes,
          },
        };

        const validated = validateTimelinePage(page, { expectedScope: scope });
        if (!validated.ok) {
          return fail(422, "CONTRACT_INVALID", "error.generic");
        }

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            page,
            ...(newer && { hasNewer: hasMore }),
          },
        };
      });
    },

    async submitTaskTimelineComment(
      actor: AuditActorContext,
      taskRef: string,
      input: SubmitTaskTimelineCommentRequest & Record<string, unknown>,
      options?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<TaskTimelineSubmissionResponse & { idempotentReplay?: boolean }>> {
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const allowedTopKeys = new Set(["submissionId", "audience", "body"]);
      for (const key of Object.keys(input)) {
        if (!allowedTopKeys.has(key)) {
          return fail(422, "CONTRACT_INVALID", "error.validation");
        }
      }
      if (!isValidTimelineIdentifier(input.submissionId)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (input.audience !== "participants" && input.audience !== "internal") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (!isPlainObject(input.body)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const allowedBodyKeys = new Set(["format", "text"]);
      for (const key of Object.keys(input.body)) {
        if (!allowedBodyKeys.has(key)) {
          return fail(422, "CONTRACT_INVALID", "error.validation");
        }
      }
      if (input.body.format !== "plain" || typeof input.body.text !== "string") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      const submissionId = input.submissionId;
      const audience = input.audience;
      const normalizedText = normalizeTimelineCommentText(input.body.text);
      if (
        normalizedText.trim().length === 0 ||
        utf8ByteLength(normalizedText) > LIMITS.plainTextBytesMax ||
        !fitsTimelineCommentEntryLimit(normalizedText)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      for (
        let attempt = 0;
        attempt < MAX_IDEMPOTENCY_RACE_RETRIES + 2;
        attempt += 1
      ) {
        try {
          return await trackedUow.run(async (repos) => {
            const loaded = await loadReadableTask<
              TaskTimelineSubmissionResponse & { idempotentReplay?: boolean }
            >(
              repos,
              actor,
              taskRef,
              "task.comment.create.denied",
              "task.comment.create",
              options,
            );
            if (!loaded.ok) {
              return loaded.result;
            }
            const { task, effectiveProject, role } = loaded.ctx;
            const writeAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              effectiveProject,
              {
                resourceType: "task",
                resourceId: task.id,
                resourceVersion: task.version,
                action: "write",
                legacyAllowed: canWriteProjectTasks(role),
              },
            );
            if (!writeAuthz.allowed) {
              await recordDenied(repos, actor, {
                workspaceId: effectiveProject.workspaceId,
                projectId: effectiveProject.id,
                taskId: task.id,
                eventType: "task.comment.create.denied",
                action: "task.comment.create",
                ...(writeAuthz.deniedByDualEnforcement
                  ? {
                      dualDeny: {
                        reasonCode: writeAuthz.reasonCode,
                        policyRevision: writeAuthz.policyRevision,
                      },
                    }
                  : {}),
              });
              return fail(403, "FORBIDDEN", "error.forbidden");
            }
            if (!actor.userId) {
              return fail(401, "UNAUTHORIZED", "error.unauthorized");
            }
            if (audience !== "participants") {
              await recordDenied(repos, actor, {
                workspaceId: effectiveProject.workspaceId,
                projectId: effectiveProject.id,
                taskId: task.id,
                eventType: "task.comment.create.denied",
                action: "task.comment.create",
              });
              return fail(403, "FORBIDDEN", "error.forbidden");
            }

            const scope: TimelineScope = {
              tenantId: effectiveProject.workspaceId,
              subject: { type: "task", id: task.id },
            };
            const fingerprint = canonicalizeIdempotencyPayload({
              workspaceId: effectiveProject.workspaceId,
              taskId: task.id,
              audience,
              bodyFormat: "plain",
              text: normalizedText,
            });

            const existing = await repos.taskTimeline.findSubmission(
              effectiveProject.workspaceId,
              actor.userId,
              submissionId,
            );
            if (existing) {
              if (
                existing.taskId !== task.id ||
                existing.requestFingerprint !== fingerprint
              ) {
                return fail(
                  409,
                  "IDEMPOTENCY_CONFLICT",
                  "error.idempotencyConflict",
                );
              }
              const submission: TimelineSubmissionStatus =
                existing.status === "committed" &&
                existing.commentId !== null &&
                existing.committedAt !== null
                  ? {
                      status: "committed",
                      receipt: {
                        submissionId: existing.submissionId,
                        scope,
                        entryId: existing.commentId,
                        committedAt: toStrictUtcIso(existing.committedAt),
                        projection: "ready",
                      },
                    }
                  : {
                      status: "rejected",
                      code: existing.rejectedCode ?? "REJECTED",
                      message:
                        existing.rejectedMessage ?? "Comment submission rejected.",
                    };
              return {
                ok: true,
                data: {
                  contractVersion: CONTRACT_VERSION,
                  submission,
                  idempotentReplay: true,
                },
              };
            }

            const mediaViolation = await extractAndValidateMarkdownImageRefsInTx(
              repos,
              actor,
              effectiveProject.workspaceId,
              "",
              normalizedText,
              deps.authzEvaluator,
            );
            if (mediaViolation) {
              return fail(422, "INVALID_MEDIA_REFERENCE", "error.invalidMediaReference", {
                details: { reason: mediaViolation },
              });
            }

            const mentionedUserIds = await resolveMentionedUsersInTx(
              repos,
              effectiveProject.workspaceId,
              effectiveProject,
              normalizedText,
              task,
            );
            const nowIso = toStrictUtcIso(deps.clock.now().toISOString());
            const comment = await repos.taskComments.create({
              id: deps.idGenerator.next("cmt"),
              workspaceId: effectiveProject.workspaceId,
              taskId: task.id,
              authorUserId: actor.userId,
              body: normalizedText,
              mentionedUserIds,
              createdAt: nowIso,
            });

            const inserted = await repos.taskTimeline.createSubmissionIfAbsent({
              workspaceId: effectiveProject.workspaceId,
              actorUserId: actor.userId,
              submissionId,
              taskId: task.id,
              audience,
              bodyFormat: "plain",
              requestFingerprint: fingerprint,
              status: "committed",
              commentId: comment.id,
              committedAt: nowIso,
              rejectedCode: null,
              rejectedMessage: null,
              createdAt: nowIso,
            });
            if (!inserted) {
              throw new IdempotencyRaceRollbackError();
            }

            const timelineCommentEv = await appendOutbox(repos, {
              workspaceId: effectiveProject.workspaceId,
              projectId: effectiveProject.id,
              eventType: "task.comment.created",
              action: "task.comment.create",
              outcome: "succeeded",
              actor,
              targetType: "comment",
              targetId: comment.id,
              reasonCode: null,
              payload: {
                taskId: task.id,
                commentId: comment.id,
                taskVersion: task.version,
                commentVersion: comment.version,
                mentionedUserIds,
                bodyPreview: preview(normalizedText),
              },
            });

            for (const mentionedUserId of mentionedUserIds) {
              await autoFollowInTx(repos, {
                taskId: task.id,
                workspaceId: effectiveProject.workspaceId,
                userId: mentionedUserId,
                source: "mention",
                addedByUserId: actor.userId,
                nowIso,
              });
            }

            await createInboxItemsInTx(
              repos,
              actor,
              mentionedUserIds.map((recipientUserId) => ({
                workspaceId: effectiveProject.workspaceId,
                projectId: effectiveProject.id,
                recipientUserId,
                kind: "mention" as const,
                taskId: task.id,
                commentId: comment.id,
                approvalId: null,
                title: `Mentioned in ${task.title}`,
                bodyPreview: preview(normalizedText),
              })),
            );

            let extraTimelineRecipients: UserId[] | undefined;
            if (task.assigneeId) {
              const assigneeFollow = await repos.taskFollowers.find(
                task.id,
                task.assigneeId,
              );
              if (assigneeFollow?.state !== "unfollowed") {
                extraTimelineRecipients = [task.assigneeId];
              }
            }
            await notifyTaskFollowersInTx(repos, deps, {
              workspaceId: effectiveProject.workspaceId,
              project: effectiveProject,
              task: { id: task.id, version: task.version, title: task.title },
              actor,
              kind: "comment",
              emailKind: "comment",
              excludeUserIds: new Set(mentionedUserIds),
              ...(extraTimelineRecipients
                ? { extraRecipientUserIds: extraTimelineRecipients }
                : {}),
              title: `Commented on ${task.title}`,
              bodyPreview: preview(normalizedText),
              commentId: comment.id,
              sourceEventId: timelineCommentEv.eventId,
              appendOutbox,
            });

            const submission: TimelineSubmissionStatus = {
              status: "committed",
              receipt: {
                submissionId,
                scope,
                entryId: comment.id,
                committedAt: nowIso,
                projection: "ready",
              },
            };

            const validated = validateSubmissionStatus(submission, {
              expectedScope: scope,
              expectedSubmissionId: submissionId,
            });
            if (!validated.ok) {
              return fail(422, "CONTRACT_INVALID", "error.generic");
            }

            return {
              ok: true,
              data: {
                contractVersion: CONTRACT_VERSION,
                submission,
                idempotentReplay: false,
              },
            };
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

    async getTaskTimelineSubmissionStatus(
      actor: AuditActorContext,
      taskRef: string,
      submissionId: string,
      options?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<TaskTimelineSubmissionResponse>> {
      if (!isValidTimelineIdentifier(submissionId)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      return runReadWithTaskAccess<TaskTimelineSubmissionResponse>(
        actor,
        taskRef,
        "task.timeline.submission.read.denied",
        "task.timeline.submission.get",
        options,
        async (repos, ctx) => {
          if (!actor.userId) {
            return fail(401, "UNAUTHORIZED", "error.unauthorized");
          }
          const { task, effectiveProject } = ctx;
          const scope: TimelineScope = {
            tenantId: effectiveProject.workspaceId,
            subject: { type: "task", id: task.id },
          };
          const record = await repos.taskTimeline.findSubmission(
            effectiveProject.workspaceId,
            actor.userId,
            submissionId,
          );
          if (!record || record.taskId !== task.id) {
            return {
              ok: true,
              data: {
                contractVersion: CONTRACT_VERSION,
                submission: { status: "unknown" },
              },
            };
          }
          const submission: TimelineSubmissionStatus =
            record.status === "committed" &&
            record.commentId !== null &&
            record.committedAt !== null
              ? {
                  status: "committed",
                  receipt: {
                    submissionId: record.submissionId,
                    scope,
                    entryId: record.commentId,
                    committedAt: toStrictUtcIso(record.committedAt),
                    projection: "ready",
                  },
                }
              : {
                  status: "rejected",
                  code: record.rejectedCode ?? "REJECTED",
                  message:
                    record.rejectedMessage ?? "Comment submission rejected.",
                };
          return {
            ok: true,
            data: {
              contractVersion: CONTRACT_VERSION,
              submission,
            },
          };
        },
      );
    },

    async countUnreadInbox(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
    ): Promise<WorkUseCaseResult<InboxUnreadCountResponse>> {
      return runRead(async (repos) => {
        const context = await resolveWorkspaceContextInTx(repos, actor, workspaceId);
        if (!context.ok) return context.result;
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            workspaceId,
            unreadCount: await scanVisibleInbox(repos, actor, workspaceId, "unread", undefined, undefined, { maxVisible: 1000 }),
          },
        };
      });
    },

    async listInbox(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      options?: {
        archived?: boolean;
        category?: InboxCategoryFilter;
        limit?: number;
        cursor?: string;
      },
    ): Promise<WorkUseCaseResult<InboxListResponse>> {
      const category = options?.category ?? "all";
      if (!isValidInboxCategoryFilter(category)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      let startCursor: { createdAt: string; id: InboxItemId } | undefined;
      if (options?.cursor !== undefined && options.cursor !== "") {
        const sepIdx = options.cursor.lastIndexOf("|");
        if (sepIdx <= 0) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const createdAt = options.cursor.slice(0, sepIdx);
        const id = options.cursor.slice(sepIdx + 1);
        if (!createdAt || !isValidEntityId("ibx", id)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        startCursor = { createdAt, id: id as InboxItemId };
      }
      const limit =
        options?.limit !== undefined
          ? Math.max(1, Math.min(Math.floor(options.limit), 100))
          : 100;
      const kinds =
        category === "directed"
          ? DIRECTED_INBOX_KINDS
          : category === "following"
            ? FOLLOWING_INBOX_KINDS
            : undefined;
      return runRead(async (repos) => {
        const context = await resolveWorkspaceContextInTx(
          repos,
          actor,
          workspaceId,
        );
        if (!context.ok) {
          return context.result;
        }
        const visible = await visibleInboxItems(
          repos,
          actor,
          workspaceId,
          options?.archived ? "archived" : "active",
          kinds,
          { ...(startCursor ? { startCursor } : {}), maxVisible: limit + 1 },
        );
        const hasMore = visible.length > limit;
        const pageItems = hasMore ? visible.slice(0, limit) : visible;
        const lastVisible = pageItems[pageItems.length - 1];
        const nextCursor =
          hasMore && lastVisible
            ? `${lastVisible.record.createdAt}|${lastVisible.record.id}`
            : null;
        const names = await userDisplayNames(
          repos,
          pageItems
            .map(({ record }) => record.actorUserId)
            .filter((id): id is UserId => id !== null),
        );
        const items = pageItems.map(({ record, projectId }) =>
          toInboxDto(record, names, projectId),
        );
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            workspaceId,
            items,
            nextCursor,
            hasMore,
            unreadCount:
              options?.archived || category !== "all" || startCursor !== undefined || hasMore
                ? await scanVisibleInbox(
                    repos,
                    actor,
                    workspaceId,
                    "unread",
                    undefined,
                    undefined,
                    { maxVisible: 1000 },
                  )
                : items.filter((item) => item.readAt === null).length,
          },
        };
      });
    },

    async getInboxItemDetail(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      inboxItemId: string,
    ): Promise<WorkUseCaseResult<InboxItemResponse>> {
      if (!isValidEntityId("ibx", inboxItemId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      return runRead(async (repos) => {
        const context = await resolveWorkspaceContextInTx(
          repos,
          actor,
          workspaceId,
        );
        if (!context.ok) {
          return context.result;
        }
        const record = await repos.inboxItems.findById(
          inboxItemId as InboxItemId,
        );
        if (
          !record ||
          record.workspaceId !== workspaceId ||
          record.recipientUserId !== actor.userId
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const access = await resolveInboxVisibility(repos, actor, record);
        if (!access.visible) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const names = await userDisplayNames(
          repos,
          record.actorUserId ? [record.actorUserId] : [],
        );
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            item: toInboxDto(record, names, access.projectId),
          },
        };
      });
    },

    updateInboxItem,

    markInboxRead(actor: AuditActorContext, workspaceId: WorkspaceId, inboxItemId: string) {
      return updateInboxItem(actor, workspaceId, inboxItemId, "read");
    },

    async markAllInboxRead(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      options?: { category?: InboxCategoryFilter },
    ): Promise<WorkUseCaseResult<MarkAllInboxReadResponse>> {
      const category = options?.category ?? "all";
      if (!isValidInboxCategoryFilter(category)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const kinds =
        category === "directed"
          ? DIRECTED_INBOX_KINDS
          : category === "following"
            ? FOLLOWING_INBOX_KINDS
            : undefined;
      return trackedUow.run(async (repos) => {
        const context = await resolveWorkspaceContextInTx(
          repos,
          actor,
          workspaceId,
        );
        if (!context.ok) {
          return context.result;
        }
        if (!actor.userId) {
          return fail(401, "UNAUTHORIZED", "error.unauthorized");
        }
        // Only mark currently visible unread items as read so revoked private
        // project notifications are never mutated or leaked via updatedCount.
        const unread = await visibleInboxItems(
          repos,
          actor,
          workspaceId,
          "unread",
          kinds,
        );
        const visibleUnreadIds = unread.map(({ record }) => record.id);
        const updatedCount =
          visibleUnreadIds.length > 0
            ? await repos.inboxItems.markReadByIds({
                workspaceId,
                recipientUserId: actor.userId,
                ids: visibleUnreadIds,
                readAt: deps.clock.now().toISOString(),
              })
            : 0;
        if (updatedCount > 0) {
          await appendOutbox(repos, {
            workspaceId,
            projectId: null,
            eventType: "inbox.updated",
            action: "inbox.read_all",
            outcome: "succeeded",
            actor,
            targetType: "workspace",
            targetId: workspaceId,
            reasonCode: null,
            payload: {
              recipientUserId: actor.userId,
              updatedCount,
              ...(category !== "all" ? { category } : {}),
            },
          });
        }
        const unreadCount = await scanVisibleInbox(
          repos,
          actor,
          workspaceId,
          "unread",
          undefined,
          undefined,
          { maxVisible: 1000 },
        );
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            workspaceId,
            updatedCount,
            unreadCount,
          },
        };
      });
    },

    async setPersonalTaskPriority(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      taskId: string,
      input: SetPersonalTaskPriorityRequest,
    ): Promise<WorkUseCaseResult<PersonalTaskPriorityResponse>> {
      const userId = actor.userId;
      if (!userId || !isValidEntityId("tsk", taskId) || !isValidEntityId("wks", workspaceId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const valid = (p: unknown) => p === null || p === "high" || p === "medium" || p === "low";
      if (!isPlainObject(input) || !valid(input.priority) || !valid(input.expectedPriority) ||
          Object.keys(input).some(k => k !== "priority" && k !== "expectedPriority")) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      return trackedUow.run(async repos => {
        // Serialize even the first priority assignment when there is no preference row yet.
        const member = await repos.memberships.findByWorkspaceAndUser(workspaceId, userId, true);
        if (!member) return fail(403, "FORBIDDEN", "error.forbidden");
        const result = await loadReadableTask<PersonalTaskPriorityResponse>(
          repos, actor, taskId, "task.priority.denied", "set_personal_priority", { workspaceId },
        );
        if (!result.ok) return result.result;
        const { task, effectiveProject, role } = result.ctx;
        if (task.workspaceId !== workspaceId || task.assigneeId !== userId || effectiveProject.archivedAt) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (!canWriteProjectTasks(role)) return fail(403, "FORBIDDEN", "error.forbidden");
        const current = await repos.tasks.listPersonalPriorities(workspaceId, userId, task.id);
        const previous = current.get(task.id) ?? null;
        if (input.priority !== previous) {
          if (previous !== input.expectedPriority) {
            return fail(409, "VERSION_CONFLICT", "error.versionConflict");
          }
          await repos.tasks.setPersonalPriority(workspaceId, userId, task.id, input.priority);
        }
        return { ok: true, data: { contractVersion: CONTRACT_VERSION, taskId: task.id, priority: input.priority } };
      });
    },

    async listMyTasks(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      input?: { asOfDate?: string },
    ): Promise<WorkUseCaseResult<MyTasksResponse>> {
      if (
        input?.asOfDate !== undefined &&
        (typeof input.asOfDate !== "string" ||
          !isValidIsoDate(input.asOfDate))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      return runRead(async (repos) => {
        const context = await resolveWorkspaceContextInTx(
          repos,
          actor,
          workspaceId,
        );
        if (!context.ok) {
          return context.result;
        }
        const asOfDate = input?.asOfDate ?? context.asOfDate;
        const { entries } = await collectMyTaskEntriesInTx(
          repos,
          actor,
          workspaceId,
        );
        const priorities = entries.length && actor.userId
          ? await repos.tasks.listPersonalPriorities(workspaceId, actor.userId)
          : null;
        const visible = entries.filter(({ task }) => priorities?.has(task.id));
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            workspaceId,
            timezone: context.timezone,
            asOfDate,
            tasks: await hydrateTaskDtosInTx(repos, workspaceId, entries),
            ...(visible.length && priorities ? {
              priorities: Object.fromEntries(visible.map(({ task }) => [task.id, priorities.get(task.id)!])),
            } : {}),
          },
        };
      });
    },

    async getHomeSummary(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      input?: { asOfDate?: string },
    ): Promise<WorkUseCaseResult<HomeSummaryResponse>> {
      if (
        input?.asOfDate !== undefined &&
        (typeof input.asOfDate !== "string" ||
          !isValidIsoDate(input.asOfDate))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      return runRead(async (repos) => {
        const context = await resolveWorkspaceContextInTx(
          repos,
          actor,
          workspaceId,
        );
        if (!context.ok) {
          return context.result;
        }
        if (!actor.userId) {
          return fail(401, "UNAUTHORIZED", "error.unauthorized");
        }
        const asOfDate = input?.asOfDate ?? context.asOfDate;
        const dueSoonEnd = addDaysToIsoDate(asOfDate, 7);
        const week = completionWeek(asOfDate, context.timezone);
        const {
          entries,
          delegatedEntries,
          readableTasksByProject,
          readableTaskTitleById,
          visibleProjects,
        } = await collectHomeTaskSummaryInTx(repos, actor, workspaceId);
        const openEntries = entries.filter((entry) => !isTaskCompleted(entry.task));
        const dueSoonEntries = openEntries.filter(
          (entry) =>
            entry.task.dueOn !== null &&
            entry.task.dueOn >= asOfDate &&
            entry.task.dueOn <= dueSoonEnd,
        );
        const overdueEntries = openEntries.filter(
          (entry) => entry.task.dueOn !== null && entry.task.dueOn < asOfDate,
        );
        const openDelegatedEntries = delegatedEntries.filter(
          (entry) => !isTaskCompleted(entry.task),
        );
        const projectProgress: HomeProjectProgressDto[] = visibleProjects.map(
          ({ project }) => {
            const pTasks = readableTasksByProject.get(project.id) ?? [];
            const totalTasks = pTasks.length;
            let completedTasks = 0;
            let overdueTasks = 0;
            for (const task of pTasks) {
              if (isTaskCompleted(task)) {
                completedTasks += 1;
              } else if (task.dueOn !== null && task.dueOn < asOfDate) {
                overdueTasks += 1;
              }
            }
            return {
              projectId: project.id,
              totalTasks,
              completedTasks,
              overdueTasks,
              completionPercent:
                totalTasks > 0
                  ? Math.round((completedTasks / totalTasks) * 100)
                  : 0,
            };
          },
        );

        const wsAdmin = context.membershipRole === "admin";
        const pendingForMe = await collectReadableApprovalsInTx(
          repos,
          actor,
          workspaceId,
          {
            workspaceId,
            status: "pending",
            approverUserId: actor.userId,
            includeUnassignedApprover: wsAdmin,
          },
          200,
        );
        const readableRequested = await collectReadableApprovalsInTx(
          repos,
          actor,
          workspaceId,
          {
            workspaceId,
            requestedByUserId: actor.userId,
          },
          20,
        );

        const unreadInboxCount = await scanVisibleInbox(repos, actor, workspaceId, "unread");

        // UX-210: Today's agenda combines due workflow approvals, starting tasks, and due tasks for asOfDate.
        const todayAgenda: HomeAgendaItemDto[] = [];
        for (const apr of pendingForMe) {
          if (apr.dueAtMs == null) {
            continue;
          }
          const dueDate = formatDateInTimezone(new Date(apr.dueAtMs), context.timezone);
          if (dueDate !== asOfDate) {
            continue;
          }
          const info = readableTaskTitleById.get(apr.taskId);
          if (!info) {
            continue;
          }
          todayAgenda.push({
            kind: "approval_due",
            id: `apr:${apr.id}`,
            taskId: apr.taskId,
            projectId: info.projectId,
            title: info.title,
            date: asOfDate,
            dueAt: new Date(apr.dueAtMs).toISOString(),
            approvalId: apr.id,
          });
        }
        for (const { task, project } of openEntries) {
          if (task.startOn === asOfDate) {
            todayAgenda.push({
              kind: "task_start",
              id: `start:${task.id}`,
              taskId: task.id,
              projectId: project.id,
              title: task.title,
              date: asOfDate,
            });
          }
          if (task.dueOn === asOfDate) {
            todayAgenda.push({
              kind: "task_due",
              id: `due:${task.id}`,
              taskId: task.id,
              projectId: project.id,
              title: task.title,
              date: asOfDate,
            });
          }
        }
        const agendaRank: Record<HomeAgendaItemDto["kind"], number> = {
          approval_due: 0,
          task_start: 1,
          task_due: 2,
        };
        todayAgenda.sort((a, b) => {
          const r = agendaRank[a.kind] - agendaRank[b.kind];
          if (r !== 0) return r;
          if (a.kind === "approval_due" && b.kind === "approval_due") {
            const da = a.dueAt ?? "";
            const db = b.dueAt ?? "";
            if (da !== db) return da < db ? -1 : 1;
          }
          if (a.title !== b.title) return a.title < b.title ? -1 : 1;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        });

        const recentProjects = await buildVisibleProjectDtosInTx(
          repos,
          visibleProjects
            .slice()
            .sort((a, b) =>
              a.project.updatedAt !== b.project.updatedAt
                ? a.project.updatedAt < b.project.updatedAt
                  ? 1
                  : -1
                : a.project.id < b.project.id
                  ? 1
                  : -1,
            )
            .slice(0, 5),
        );

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            workspaceId,
            timezone: context.timezone,
            asOfDate,
            myCompletedThisWeek: entries.filter(({ task }) => week.includes(task.completedAt)).length,
            myTasksDueSoon: await hydrateTaskDtosInTx(
              repos,
              workspaceId,
              dueSoonEntries,
            ),
            myOverdueTasks: await hydrateTaskDtosInTx(
              repos,
              workspaceId,
              overdueEntries,
            ),
            todayAgenda,
            myDelegatedTasks: await hydrateTaskDtosInTx(
              repos,
              workspaceId,
              openDelegatedEntries.slice(0, 20),
            ),
            myDelegatedCount: openDelegatedEntries.length,
            projectProgress,
            pendingApprovalsForMe: await toApprovalDtos(repos, pendingForMe),
            myRequestedApprovals: await toApprovalDtos(repos, readableRequested),
            unreadInboxCount,
            recentProjects,
          },
        };
      });
    },

    async listTrash(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
    ): Promise<WorkUseCaseResult<TrashListResponse>> {
      return runRead(async (repos) => {
        const context = await resolveWorkspaceContextInTx(
          repos,
          actor,
          workspaceId,
        );
        if (!context.ok) {
          return context.result;
        }
        if (!actor.userId) {
          return fail(401, "UNAUTHORIZED", "error.unauthorized");
        }
        const workspace = await repos.workspaces.findById(workspaceId);
        if (!workspace) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const deletedTasks = await repos.tasks.listDeletedByWorkspace(workspaceId);
        const deletedNotes = await repos.notes.listDeletedByWorkspace(workspaceId);
        const issueKeys = await repos.issueKeys.findByTaskIds(
          deletedTasks.map((task) => task.id),
        );
        const projectCache = new Map<ProjectId, ProjectRecord | null>();
        const visibleTasks: Array<{
          task: TaskRecord;
          project: ProjectRecord;
          role: ProjectRole;
        }> = [];

        for (const task of deletedTasks) {
          const project = await resolveTrashTaskProjectInTx(repos, task);
          if (!project || project.workspaceId !== workspaceId) {
            continue;
          }
          projectCache.set(project.id, project);
          const role = await resolveActorProjectRole(repos, actor.userId, project);
          const trashReadAuthz = await evaluateProjectAuthz(repos, actor, project, {
            resourceType: "task",
            resourceId: task.id,
            resourceVersion: task.version,
            action: "read",
            legacyAllowed: canReadProject(role) && role !== null,
            entryPoint: "list",
          });
          if (!trashReadAuthz.allowed || role === null) {
            continue;
          }
          visibleTasks.push({ task, project, role });
        }

        const activeNamespaces =
          visibleTasks.length > 0
            ? await repos.issueKeys.findNamespacesByProjectIds(
                Array.from(new Set(visibleTasks.map(({ project }) => project.id))),
              )
            : [];
        const devProjectIds = new Set<ProjectId>(
          activeNamespaces
            .map((ns) => ns.projectId)
            .filter((id): id is ProjectId => id !== null),
        );

        const items: TrashItemDto[] = [];
        for (const { task, project, role } of visibleTasks) {
          const issueKey = issueKeys.get(task.id) ?? null;
          const trashWriteAuthz = await evaluateProjectAuthz(repos, actor, project, {
            resourceType: "task",
            resourceId: task.id,
            resourceVersion: task.version,
            action: "write",
            legacyAllowed: canWriteProjectTasks(role),
            entryPoint: "list",
          });
          items.push({
            itemType: "task",
            id: task.id,
            workspaceId,
            projectId: project.id,
            projectName: project.name,
            title: task.title,
            issueKey:
              issueKey && devProjectIds.has(project.id)
                ? formatIssueKey(issueKey.currentPrefix, issueKey.issueNumber)
                : null,
            deletedAt: task.deletedAt!,
            canRestore: trashWriteAuthz.allowed,
            canPurge: trashWriteAuthz.allowed,
          });
        }

        for (const note of deletedNotes) {
          let project: ProjectRecord | null = null;
          let canRead = false;
          let canWrite = false;
          let projectName = workspace.name;
          if (note.projectId) {
            project = await repos.projects.findById(note.projectId);
            if (!project || project.workspaceId !== workspaceId) {
              continue;
            }
            projectCache.set(project.id, project);
            const role = await resolveActorProjectRole(
              repos,
              actor.userId,
              project,
            );
            const noteReadAuthz = await evaluateProjectAuthz(repos, actor, project, {
              resourceType: "note",
              resourceId: note.id,
              resourceVersion: note.version,
              action: "read",
              legacyAllowed: canReadProject(role),
              entryPoint: "list",
            });
            const noteWriteAuthz = noteReadAuthz.allowed
              ? await evaluateProjectAuthz(repos, actor, project, {
                  resourceType: "note",
                  resourceId: note.id,
                  resourceVersion: note.version,
                  action: "write",
                  legacyAllowed: canWriteProjectTasks(role),
                  entryPoint: "list",
                })
              : { allowed: false };
            canRead = noteReadAuthz.allowed;
            canWrite = noteWriteAuthz.allowed;
            projectName = project.name;
          } else {
            const membership = await repos.memberships.findByWorkspaceAndUser(
              workspaceId,
              actor.userId,
            );
            canRead = membership !== null;
            canWrite =
              membership?.role === "admin" || membership?.role === "member";
          }
          if (!canRead) {
            continue;
          }
          items.push({
            itemType: "note",
            id: note.id,
            workspaceId,
            projectId: note.projectId,
            projectName,
            title: note.title,
            issueKey: null,
            deletedAt: note.deletedAt!,
            canRestore: canWrite,
            canPurge: canWrite,
          });
        }

        items.sort((a, b) =>
          a.deletedAt !== b.deletedAt
            ? a.deletedAt < b.deletedAt
              ? 1
              : -1
            : String(a.id) < String(b.id)
              ? 1
              : -1,
        );
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            workspaceId,
            items,
          },
        };
      });
    },

    async restoreTrashItem(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      itemType: TrashItemType,
      itemId: string,
    ): Promise<WorkUseCaseResult<RestoreTrashResponse>> {
      if (itemType !== "task" && itemType !== "note") {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (itemType === "task" && !isValidEntityId("tsk", itemId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (itemType === "note" && !isValidEntityId("not", itemId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      for (let lockAttempt = 0; lockAttempt < MAX_START_LOCK_RETRIES; lockAttempt += 1) {
        try {
          return await trackedUow.run(async (repos) => {
        const context = await resolveWorkspaceContextInTx(
          repos,
          actor,
          workspaceId,
        );
        if (!context.ok) {
          return context.result;
        }
        if (!actor.userId) {
          return fail(401, "UNAUTHORIZED", "error.unauthorized");
        }

        if (itemType === "note") {
          const note = await repos.notes.findById(itemId as NoteId);
          if (!note || note.workspaceId !== workspaceId) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          let canRead = false;
          let canWrite = false;
          if (note.projectId) {
            const project = await repos.projects.findById(note.projectId);
            if (!project || project.workspaceId !== workspaceId) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            const role = await resolveActorProjectRole(
              repos,
              actor.userId,
              project,
            );
            const notePurgeReadAuthz = await evaluateProjectAuthz(repos, actor, project, {
              resourceType: "note",
              resourceId: note.id,
              resourceVersion: note.version,
              action: "read",
              legacyAllowed: canReadProject(role),
            });
            const noteRestoreWriteAuthz = notePurgeReadAuthz.allowed
              ? await evaluateProjectAuthz(repos, actor, project, {
                  resourceType: "note",
                  resourceId: note.id,
                  resourceVersion: note.version,
                  action: "write",
                  legacyAllowed: canWriteProjectTasks(role),
                })
              : { allowed: false };
            canRead = notePurgeReadAuthz.allowed;
            canWrite = noteRestoreWriteAuthz.allowed;
          } else {
            const membership = await repos.memberships.findByWorkspaceAndUser(
              workspaceId,
              actor.userId,
            );
            canRead = membership !== null;
            canWrite =
              membership?.role === "admin" || membership?.role === "member";
          }
          if (!canRead) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          if (!canWrite) {
            return fail(403, "FORBIDDEN", "error.forbidden");
          }
          if (note.deletedAt === null) {
            return fail(409, "CONFLICT", "error.conflict");
          }
          const restored = await repos.notes.restoreById(
            note.id,
            deps.clock.now().toISOString(),
          );
          if (!restored) {
            return fail(409, "CONFLICT", "error.conflict");
          }
          await appendOutbox(repos, {
            workspaceId,
            projectId: note.projectId,
            eventType: "note.restored",
            action: "note.restore",
            outcome: "succeeded",
            actor,
            targetType: "note",
            targetId: note.id,
            reasonCode: null,
            payload: {
              noteId: note.id,
              noteVersion: restored.version,
              title: restored.title,
            },
          });
          return {
            ok: true,
            data: {
              contractVersion: CONTRACT_VERSION,
              itemType: "note",
              id: note.id,
              restored: true,
            },
          };
        }

        const task = await repos.tasks.findByIdIncludingDeleted(
          itemId as TaskPublicId,
        );
        if (!task || task.workspaceId !== workspaceId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (task.deletedAt === null) {
          return fail(409, "CONFLICT", "error.conflict");
        }
        const project = await resolveTrashTaskProjectInTx(repos, task);
        if (!project || project.workspaceId !== workspaceId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const role = await resolveActorProjectRole(repos, actor.userId, project);
        const preRestoreReadAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "task",
          resourceId: task.id,
          resourceVersion: task.version,
          action: "read",
          legacyAllowed: canReadProject(role),
        });
        if (!preRestoreReadAuthz.allowed) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const preRestoreWriteAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "task",
          resourceId: task.id,
          resourceVersion: task.version,
          action: "write",
          legacyAllowed: canWriteProjectTasks(role),
        });
        if (!preRestoreWriteAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: workspaceId, projectId: project.id, actor,
            eventType: "task.restore.denied", action: "task.restore", outcome: "denied",
            targetType: "task", targetId: task.id,
            reasonCode: preRestoreWriteAuthz.deniedByDualEnforcement ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN", payload: {},
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const deleted = await repos.tasks.listDeletedByWorkspace(workspaceId);
        const batchIds =
          task.deletedBatchId !== null
            ? deleted
                .filter(
                  (candidate) =>
                    candidate.deletedBatchId === task.deletedBatchId &&
                    candidate.workspaceId === workspaceId,
                )
                .map((candidate) => candidate.id)
            : [task.id];
        const restoreIds = new Set<TaskPublicId>(batchIds);
        restoreIds.add(task.id);

        // Acquire project locks (`FOR KEY SHARE` / `projects -> tasks` order) BEFORE
        // locking trashed tasks `FOR UPDATE` so concurrent `deleteProjectSection`
        // cannot trigger a PostgreSQL lock-order deadlock (40P01).
        const preProjectIds = new Set<ProjectId>([project.id]);
        for (const id of restoreIds) {
          const candidate =
            id === task.id
              ? task
              : await repos.tasks.findByIdIncludingDeleted(id);
          if (!candidate || candidate.workspaceId !== workspaceId) {
            continue;
          }
          const resolved = await resolveTrashTaskProjectInTx(repos, candidate);
          if (resolved && resolved.workspaceId === workspaceId) {
            preProjectIds.add(resolved.id);
          }
        }
        const sortedPreProjectIds = Array.from(preProjectIds).sort((a, b) =>
          a < b ? -1 : a > b ? 1 : 0,
        );
        const lockedProjectIds = new Set<ProjectId>();
        for (const pid of sortedPreProjectIds) {
          const lockedProj = await repos.projects.lockForTaskWrite(pid);
          if (lockedProj) {
            lockedProjectIds.add(pid);
          }
        }
        const lockedPrimary = await repos.projects.findById(project.id);
        if (!lockedPrimary || lockedPrimary.workspaceId !== workspaceId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const lockedRole = await resolveActorProjectRole(
          repos,
          actor.userId,
          lockedPrimary,
        );
        const lockedRestoreReadAuthz = await evaluateProjectAuthz(
          repos,
          actor,
          lockedPrimary,
          {
            resourceType: "task",
            resourceId: task.id,
            resourceVersion: task.version,
            action: "read",
            legacyAllowed: canReadProject(lockedRole),
          },
        );
        if (!lockedRestoreReadAuthz.allowed) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const lockedRestoreWriteAuthz = await evaluateProjectAuthz(
          repos,
          actor,
          lockedPrimary,
          {
            resourceType: "task",
            resourceId: task.id,
            resourceVersion: task.version,
            action: "write",
            legacyAllowed: canWriteProjectTasks(lockedRole),
          },
        );
        if (!lockedRestoreWriteAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: workspaceId, projectId: lockedPrimary.id, actor,
            eventType: "task.restore.denied", action: "task.restore", outcome: "denied",
            targetType: "task", targetId: task.id,
            reasonCode: lockedRestoreWriteAuthz.deniedByDualEnforcement ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN", payload: {},
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        // Lock the restore batch AND its full ancestor chains `FOR UPDATE` in
        // canonical ascending ID order so concurrent `deleteTask()` on an active
        // ancestor serializes cleanly on PostgreSQL instead of leaving a restored
        // child beneath a deleted parent.
        let lockedRestoredRecords: TaskRecord[] | null = null;
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const idsToLock = new Set<TaskPublicId>(restoreIds);
          for (const id of Array.from(restoreIds)) {
            let cur = await repos.tasks.findByIdIncludingDeleted(id);
            const seen = new Set<TaskPublicId>();
            while (cur && cur.parentTaskId !== null) {
              if (seen.has(cur.id)) {
                return fail(409, "CONFLICT", "error.conflict");
              }
              seen.add(cur.id);
              idsToLock.add(cur.parentTaskId);
              cur = await repos.tasks.findByIdIncludingDeleted(cur.parentTaskId);
            }
          }

          const lockedRows = await repos.tasks.lockByIdsForUpdate(
            Array.from(idsToLock),
            { includeDeleted: true },
          );
          const lockedById = new Map<TaskPublicId, TaskRecord>(
            lockedRows.map((row) => [row.id, row]),
          );

          const batchRecords: TaskRecord[] = [];
          for (const id of restoreIds) {
            const lockedRec = lockedById.get(id);
            if (
              !lockedRec ||
              lockedRec.workspaceId !== workspaceId ||
              lockedRec.deletedAt === null
            ) {
              return fail(409, "CONFLICT", "error.conflict");
            }
            batchRecords.push(lockedRec);
          }

          let needsRelock = false;
          const validatedAncestors = new Set<TaskPublicId>();
          for (const rec of batchRecords) {
            let cursor: TaskRecord = rec;
            const visited = new Set<TaskPublicId>();
            while (cursor.parentTaskId !== null) {
              if (visited.has(cursor.id)) {
                return fail(409, "CONFLICT", "error.conflict");
              }
              visited.add(cursor.id);
              if (validatedAncestors.has(cursor.parentTaskId)) {
                break;
              }
              if (!idsToLock.has(cursor.parentTaskId)) {
                needsRelock = true;
                break;
              }
              const parent = lockedById.get(cursor.parentTaskId);
              if (!parent || parent.workspaceId !== workspaceId) {
                return fail(409, "CONFLICT", "error.conflict");
              }
              if (parent.deletedAt === null) {
                validatedAncestors.add(parent.id);
                break;
              }
              if (restoreIds.has(parent.id)) {
                cursor = parent;
                continue;
              }
              return fail(409, "CONFLICT", "error.conflict");
            }
            if (needsRelock) {
              break;
            }
            for (const seen of visited) {
              validatedAncestors.add(seen);
            }
          }

          if (!needsRelock) {
            lockedRestoredRecords = batchRecords;
            break;
          }
        }
        if (!lockedRestoredRecords) {
          return fail(409, "CONFLICT", "error.conflict");
        }

        const restoredRecords = lockedRestoredRecords;
        const projectGroups = new Map<
          ProjectId,
          { project: ProjectRecord; tasks: TaskRecord[] }
        >();
        for (const rec of restoredRecords) {
          const effective = await resolveTrashTaskProjectInTx(repos, rec);
          if (!effective || effective.workspaceId !== workspaceId) {
            continue;
          }
          if (!lockedProjectIds.has(effective.id)) {
            throw new StartLockOrderRetryError();
          }
          const group = projectGroups.get(effective.id);
          if (group) {
            group.tasks.push(rec);
          } else {
            projectGroups.set(effective.id, { project: effective, tasks: [rec] });
          }
        }
        const orderedGroups = Array.from(projectGroups.values()).sort((a, b) =>
          a.project.id < b.project.id ? -1 : a.project.id > b.project.id ? 1 : 0,
        );

        // Deleted descendants do not participate in a parent's project move.
        // Reconcile only stale inherited choices under the same restore locks.
        const remapped = new Map<TaskPublicId, StatusId | null>();
        for (const group of orderedGroups) {
          const inherited = group.tasks.filter(rec => !rec.projectId && rec.statusId);
          if (!inherited.length) continue;
          const target = await repos.statuses.listByProject(group.project.id);
          const current = new Set(target.map(stage => stage.id));
          const resolveStatus = movedSubtaskStatusResolver(target);
          const bySource = new Map<StatusId, StatusId | null>();
          for (const rec of inherited) {
            if (!rec.statusId || current.has(rec.statusId)) continue;
            if (!bySource.has(rec.statusId)) {
              const source = await repos.statuses.findById(rec.statusId);
              bySource.set(rec.statusId, resolveStatus(source));
            }
            remapped.set(rec.id, bySource.get(rec.statusId) ?? null);
          }
        }
        const restoredAt = deps.clock.now().toISOString();
        const restoredCount = await repos.tasks.restoreByIds(
          Array.from(restoreIds),
          restoredAt,
          remapped,
        );
        if (restoredCount === 0) {
          return fail(409, "CONFLICT", "error.conflict");
        }
        const sectionCache = new Map<string, ProjectSectionRecord | null>();
        const staleSectionTaskIds: TaskPublicId[] = [];
        for (const group of orderedGroups) {
          for (const rec of group.tasks) {
            if (rec.sectionId === null) {
              continue;
            }
            let section = sectionCache.get(rec.sectionId);
            if (section === undefined) {
              section = await repos.sections.findById(rec.sectionId);
              sectionCache.set(rec.sectionId, section);
            }
            if (!section || section.projectId !== group.project.id) {
              staleSectionTaskIds.push(rec.id);
            }
          }
        }
        if (staleSectionTaskIds.length > 0) {
          await repos.tasks.clearSectionIds(staleSectionTaskIds, restoredAt);
        }
        if (issueKeyHelpers) {
          for (const group of orderedGroups) {
            const [first, ...rest] = group.tasks;
            if (first) {
              await issueKeyHelpers.assignMissingKeysForSubtreeInTx(
                repos,
                first,
                rest,
                group.project,
                restoredAt,
              );
            }
          }
        }
        const lockedTask =
          restoredRecords.find((candidate) => candidate.id === task.id) ?? task;
        await appendOutbox(repos, {
          workspaceId,
          projectId: project.id,
          eventType: "task.restored",
          action: "task.restore",
          outcome: "succeeded",
          actor,
          targetType: "task",
          targetId: task.id,
          reasonCode: null,
          payload: {
            taskId: task.id,
            taskVersion:
              lockedTask.version +
              (staleSectionTaskIds.includes(task.id) ? 2 : 1),
            projectId: project.id,
            restoredTaskIds: Array.from(restoreIds),
            deletedBatchId: task.deletedBatchId,
          },
        });
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            itemType: "task",
            id: task.id,
            restored: true,
          },
        };
          });
        } catch (error) {
          if (error instanceof StartLockOrderRetryError) {
            continue;
          }
          throw error;
        }
      }
      return fail(409, "CONFLICT", "error.conflict");
    },

    async purgeTrashItem(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      itemType: TrashItemType,
      itemId: string,
    ): Promise<WorkUseCaseResult<PurgeTrashResponse>> {
      if (itemType !== "task" && itemType !== "note") {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (itemType === "task" && !isValidEntityId("tsk", itemId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (itemType === "note" && !isValidEntityId("not", itemId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const blocked =
        await checkAuditBackpressure<PurgeTrashResponse>("trash.purge");
      if (blocked) return blocked;
      return trackedUow.run(async (repos) => {
        const context = await resolveWorkspaceContextInTx(
          repos,
          actor,
          workspaceId,
        );
        if (!context.ok) {
          return context.result;
        }
        if (!actor.userId) {
          return fail(401, "UNAUTHORIZED", "error.unauthorized");
        }

        if (itemType === "note") {
          const note = await repos.notes.findById(itemId as NoteId, true);
          if (!note || note.workspaceId !== workspaceId) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          if (note.deletedAt === null) {
            return fail(409, "CONFLICT", "error.conflict");
          }
          let canRead = false;
          let canWrite = false;
          if (note.projectId) {
            const project = await repos.projects.findById(note.projectId);
            if (!project || project.workspaceId !== workspaceId) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            const role = await resolveActorProjectRole(
              repos,
              actor.userId,
              project,
            );
            const notePurgeReadAuthz = await evaluateProjectAuthz(repos, actor, project, {
              resourceType: "note",
              resourceId: note.id,
              resourceVersion: note.version,
              action: "read",
              legacyAllowed: canReadProject(role),
            });
            const notePurgeDeleteAuthz = notePurgeReadAuthz.allowed
              ? await evaluateProjectAuthz(repos, actor, project, {
                  resourceType: "note",
                  resourceId: note.id,
                  resourceVersion: note.version,
                  action: "delete",
                  legacyAllowed: canWriteProjectTasks(role),
                })
              : { allowed: false };
            canRead = notePurgeReadAuthz.allowed;
            canWrite = notePurgeDeleteAuthz.allowed;
          } else {
            const membership = await repos.memberships.findByWorkspaceAndUser(
              workspaceId,
              actor.userId,
            );
            canRead = membership !== null;
            canWrite =
              membership?.role === "admin" || membership?.role === "member";
          }
          if (!canRead) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          if (!canWrite) {
            return fail(403, "FORBIDDEN", "error.forbidden");
          }
          const purgedAt = deps.clock.now().toISOString();
          const purged = await repos.notes.purgeById(note.id);
          if (!purged) {
            return fail(409, "CONFLICT", "error.conflict");
          }
          await repos.attachments.markDeletingByOwners("note", [note.id], purgedAt);
          await appendOutbox(repos, {
            workspaceId,
            projectId: note.projectId,
            eventType: "note.purged",
            action: "note.purge",
            outcome: "succeeded",
            actor,
            targetType: "note",
            targetId: note.id,
            reasonCode: null,
            payload: {
              noteId: note.id,
            },
          });
          return {
            ok: true,
            data: {
              contractVersion: CONTRACT_VERSION,
              itemType: "note",
              id: note.id,
              purged: true,
            },
          };
        }

        const task = await repos.tasks.findByIdIncludingDeleted(
          itemId as TaskPublicId,
        );
        if (!task || task.workspaceId !== workspaceId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (task.deletedAt === null) {
          return fail(409, "CONFLICT", "error.conflict");
        }
        const project = await resolveTrashTaskProjectInTx(repos, task);
        if (!project || project.workspaceId !== workspaceId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const role = await resolveActorProjectRole(repos, actor.userId, project);
        const taskPurgeReadAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "task",
          resourceId: task.id,
          resourceVersion: task.version,
          action: "read",
          legacyAllowed: canReadProject(role),
        });
        if (!taskPurgeReadAuthz.allowed) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const taskPurgeDeleteAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "task",
          resourceId: task.id,
          resourceVersion: task.version,
          action: "delete",
          legacyAllowed: canWriteProjectTasks(role),
        });
        if (!taskPurgeDeleteAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId, projectId: project.id, actor,
            eventType: "task.purge.denied", action: "task.purge", outcome: "denied",
            targetType: "task", targetId: task.id,
            reasonCode: taskPurgeDeleteAuthz.deniedByDualEnforcement ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN",
            payload: {},
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const purgedAt = deps.clock.now().toISOString();
        const subtreeTaskIds = await repos.tasks.listSubtreeIdsIncludingDeleted(
          task.id,
        );
        // A concurrent restore must not leave a live task with its mail suppressed.
        // Lock in the same order as restore, then recheck before the first write.
        const locked = await repos.tasks.lockByIdsForUpdate(subtreeTaskIds, { includeDeleted: true });
        const root = locked.find(row => row.id === task.id);
        if (!root || root.deletedAt === null || root.version !== task.version ||
            root.deletedBatchId !== task.deletedBatchId || locked.length !== subtreeTaskIds.length ||
            (await resolveTrashTaskProjectInTx(repos, root))?.id !== project.id) {
          return fail(409, "CONFLICT", "error.conflict");
        }
        const suppressedNotifications =
          await repos.notifications.suppressByTaskIds({
            workspaceId,
            taskIds: subtreeTaskIds,
            reason: "task_deleted",
            updatedAt: purgedAt,
          });
        const purgedCount = await repos.tasks.purgeByIds([task.id], subtreeTaskIds, project.id);
        if (purgedCount === 0) {
          return fail(409, "CONFLICT", "error.conflict");
        }
        for (const notif of suppressedNotifications) {
          await appendOutbox(repos, {
            workspaceId,
            projectId: notif.projectId ?? project.id,
            eventType: "notification.email.suppressed",
            action: "notification.email.suppress",
            outcome: "succeeded",
            actor: {
              userId: null,
              actorType: "system",
              channel: "system",
            },
            targetType: "email_notification",
            targetId: notif.id,
            reasonCode: "task_deleted",
            payload: {
              emailNotificationId: notif.id,
              recipientUserId: notif.recipientUserId,
              kind: notif.kind,
              reason: "task_deleted",
              taskId: notif.taskId,
              purged: true,
            },
          });
        }
        await repos.attachments.markDeletingByOwners(
          "task",
          subtreeTaskIds,
          purgedAt,
        );
        await appendOutbox(repos, {
          workspaceId,
          projectId: project.id,
          eventType: "task.purged",
          action: "task.purge",
          outcome: "succeeded",
          actor,
          targetType: "task",
          targetId: task.id,
          reasonCode: null,
          payload: {
            taskId: task.id,
            projectId: project.id,
            deletedBatchId: task.deletedBatchId,
          },
        });
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            itemType: "task",
            id: task.id,
            purged: true,
          },
        };
      });
    },
  };
}
