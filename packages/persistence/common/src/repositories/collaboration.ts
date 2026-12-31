import { prepareContentPurge } from "./purge-content.js";
import { activityEvents, toActivity } from "../task-activity.js";
import { type KyselyRepoContext, IN_CLAUSE_BATCH_SIZE, buildSqliteFtsMatch, computeTextMatchRank, escapeSqlLikePattern, escapeSqlPrefixPattern, runQuery } from "./shared.js";
import { MAX_PARENT_HOPS } from "../task-filter.js";
import { sql } from "kysely";
import type {
  AttachmentRecord,
  AttachmentRepository,
  CreateInboxItemInput,
  CreateNoteRecordInput,
  CreateNoteRevisionInput,
  CreateTaskCommentInput,
  CreateUploadingAttachmentInput,
  DueSoonCandidateTaskRecord,
  InboxItemRecord,
  InboxItemRepository,
  ListProjectAttachmentsInput,
  NoteRecord,
  NoteRepository,
  NoteRevisionRecord,
  ProjectAttachmentRecord,
  RestoreAttachmentResult,
  SoftDeleteAttachmentResult,
  SoftDeleteNoteResult,
  TaskCommentRecord,
  TaskCommentRepository,
  TaskFollowerRecord,
  TaskFollowerRepository,
  TaskCommentReactionUserRow,
  TaskReactionRepository,
  TaskReactionUserRow,
  TaskTimelineRepository,
  TimelineCommentSubmissionRecord,
  TimelineCursorRecord,
  UpdateNoteRecordInput,
  UpdateNoteRecordResult,
  UpdateTaskCommentResult,
  UpsertTaskFollowerInput,
} from "@prood/application";
import {
  normalizeSearchText,
  type AttachmentId,
  type AttachmentOwnerType,
  type AttachmentUploadStatus,
  type InboxItemId,
  type InboxItemKind,
  type NoteId,
  type NoteRevisionId,
  type ProjectId,
  type ProjectMessageId,
  type ProjectMessageReplyId,
  type ReactionEmoji,
  type TaskApprovalId,
  type TaskCommentId,
  type TaskFollowerSource,
  type TaskFollowerState,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type {
  InboxItemTable,
  NoteRevisionTable,
  NoteTable,
  TaskCommentTable,
  TaskFollowerTable,
} from "../schema.js";

function parseMentionedUserIds(raw: string): UserId[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((entry): entry is UserId => typeof entry === "string");
  } catch {
    return [];
  }
}

function toTaskCommentRecord(
  row: import("kysely").Selectable<TaskCommentTable>,
): TaskCommentRecord {
  return {
    id: row.id as TaskCommentId,
    workspaceId: row.workspace_id as WorkspaceId,
    taskId: row.task_id as TaskPublicId,
    authorUserId: row.author_user_id as UserId,
    body: row.body,
    mentionedUserIds: parseMentionedUserIds(row.mentioned_user_ids_json),
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? null,
  };
}

function toTaskFollowerRecord(
  row: import("kysely").Selectable<TaskFollowerTable>,
): TaskFollowerRecord {
  return {
    taskId: row.task_id as TaskPublicId,
    workspaceId: row.workspace_id as WorkspaceId,
    userId: row.user_id as UserId,
    state: row.state as TaskFollowerState,
    source: row.source as TaskFollowerSource,
    addedByUserId: (row.added_by_user_id as UserId | null) ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toInboxItemRecord(
  row: import("kysely").Selectable<InboxItemTable>,
): InboxItemRecord {
  return {
    id: row.id as InboxItemId,
    workspaceId: row.workspace_id as WorkspaceId,
    recipientUserId: row.recipient_user_id as UserId,
    kind: row.kind as InboxItemKind,
    actorUserId: (row.actor_user_id as UserId | null) ?? null,
    projectId: (row.project_id as ProjectId | null) ?? null,
    taskId: (row.task_id as TaskPublicId | null) ?? null,
    commentId: (row.comment_id as TaskCommentId | null) ?? null,
    approvalId: (row.approval_id as TaskApprovalId | null) ?? null,
    messageId: (row.message_id as ProjectMessageId | null) ?? null,
    replyId: (row.reply_id as ProjectMessageReplyId | null) ?? null,
    title: row.title,
    bodyPreview: row.body_preview,
    readAt: row.read_at ?? null,
    archivedAt: row.archived_at ?? null,
    dedupeKey: row.dedupe_key ?? null,
    createdAt: row.created_at,
  };
}

import { prepareReplayKey } from "../replay-policy.js";

export function createCollaborationRepositories(ctx: KyselyRepoContext) {
  const { executor, mapError, assertActive, driver } = ctx;
  function toAttachmentRecord(row: {
    id: string;
    workspace_id: string;
    project_id: string | null;
    owner_type: string;
    owner_id: string;
    storage_key: string;
    filename: string;
    declared_mime: string | null;
    verified_mime: string;
    is_inline_image: number;
    size_bytes: number | string;
    sha256: string;
    upload_status: string;
    version: number;
    uploaded_by: string | null;
    idempotency_actor_id: string | null;
    idempotency_key: string | null;
    created_at: string;
    updated_at: string;
    deleted_at: string | null;
  }): AttachmentRecord {
    return {
      id: row.id as AttachmentId,
      workspaceId: row.workspace_id as WorkspaceId,
      projectId: row.project_id as ProjectId | null,
      ownerType: row.owner_type as AttachmentOwnerType,
      ownerId: row.owner_id,
      storageKey: row.storage_key,
      filename: row.filename,
      declaredMime: row.declared_mime,
      verifiedMime: row.verified_mime,
      isInlineImage: Number(row.is_inline_image) === 1,
      sizeBytes: Number(row.size_bytes),
      sha256: row.sha256,
      uploadStatus: row.upload_status as AttachmentUploadStatus,
      version: Number(row.version),
      uploadedBy: row.uploaded_by as UserId | null,
      idempotencyActorId: row.idempotency_actor_id as UserId | null,
      idempotencyKey: row.idempotency_key,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      deletedAt: row.deleted_at,
    };
  }

  const attachments: AttachmentRepository = {
    async createUploading(
      input: CreateUploadingAttachmentInput,
    ): Promise<AttachmentRecord> {
      const reservationKey = input.idempotencyKey
        ? (await prepareReplayKey(executor, driver, "attachment.upload", input.idempotencyKey, ctx.schemaCapabilities?.hasReplayCutover)).key : null;
      const row = await runQuery(
        () =>
          executor
            .insertInto("attachments")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              owner_type: input.ownerType,
              owner_id: input.ownerId,
              storage_key: input.storageKey,
              filename: input.filename,
              declared_mime: input.declaredMime,
              verified_mime: input.verifiedMime,
              is_inline_image: input.isInlineImage ? 1 : 0,
              size_bytes: input.sizeBytes,
              sha256: input.sha256,
              upload_status: "uploading",
              version: 1,
              uploaded_by: input.uploadedBy,
              idempotency_actor_id: input.idempotencyActorId,
              idempotency_key: reservationKey,
              created_at: input.createdAt,
              updated_at: input.createdAt,
              deleted_at: null,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toAttachmentRecord(row);
    },

    async findById(id: AttachmentId): Promise<AttachmentRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("attachments")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toAttachmentRecord(row) : null;
    },

    async findByStorageKey(storageKey: string): Promise<AttachmentRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("attachments")
            .selectAll()
            .where("storage_key", "=", storageKey)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toAttachmentRecord(row) : null;
    },

    async listReadyByOwner(
      ownerType: AttachmentOwnerType,
      ownerId: string,
    ): Promise<AttachmentRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("attachments")
            .selectAll()
            .where("owner_type", "=", ownerType)
            .where("owner_id", "=", ownerId)
            .where("upload_status", "=", "ready")
            .where("deleted_at", "is", null)
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toAttachmentRecord);
    },

    async listByProject(
      input: ListProjectAttachmentsInput,
    ): Promise<ProjectAttachmentRecord[]> {
      const fetchLimit = input.limit + 1;
      const status = input.status ?? "active";
      const isDeleted = status === "deleted";
      const type = input.type ?? "all";
      const qTrim = input.q?.trim().toLowerCase() ?? "";
      const likePattern = qTrim ? escapeSqlLikePattern(qTrim) : null;
      const sortCol = isDeleted ? "attachments.deleted_at" : "attachments.created_at";

      const cycleGuard =
        driver === "postgres"
          ? sql`strpos(scope.path, '|' || child.id || '|') = 0`
          : sql`instr(scope.path, '|' || child.id || '|') = 0`;

      const taskScopeCond = sql<boolean>`${sql.ref("tasks.id")} IN (
        WITH RECURSIVE project_scope(id, depth, path) AS (
          SELECT base.id, 0, '|' || base.id || '|'
          FROM tasks base
          WHERE base.workspace_id = ${input.workspaceId}
            AND base.deleted_at IS NULL
            AND (
              base.project_id = ${input.projectId}
              OR EXISTS (
                SELECT 1 FROM task_project_placements tpp
                WHERE tpp.task_id = base.id
                  AND tpp.project_id = ${input.projectId}
              )
            )
          UNION ALL
          SELECT child.id, scope.depth + 1, scope.path || child.id || '|'
          FROM tasks child
          INNER JOIN project_scope scope ON child.parent_task_id = scope.id
          WHERE scope.depth < ${MAX_PARENT_HOPS}
            AND child.workspace_id = ${input.workspaceId}
            AND child.deleted_at IS NULL
            AND child.project_id IS NULL
            AND ${cycleGuard}
        )
        SELECT id FROM project_scope
      )`;

      const taskRows = await runQuery(
        () => {
          let query = executor
            .selectFrom("attachments")
            .innerJoin("tasks", "tasks.id", "attachments.owner_id")
            .leftJoin("task_issue_keys", "task_issue_keys.task_id", "tasks.id")
            .leftJoin(
              "issue_key_namespaces",
              "issue_key_namespaces.id",
              "task_issue_keys.namespace_id",
            )
            .leftJoin("users", "users.id", "attachments.uploaded_by")
            .selectAll("attachments")
            .select([
              "tasks.title as owner_title",
              "tasks.version as owner_version",
              "issue_key_namespaces.current_prefix as issue_key_prefix",
              "task_issue_keys.issue_number as issue_key_number",
              "users.display_name as uploaded_by_display_name",
            ])
            .where("attachments.workspace_id", "=", input.workspaceId)
            .where("attachments.owner_type", "=", "task")
            .where("attachments.upload_status", "=", "ready")
            .where("tasks.workspace_id", "=", input.workspaceId)
            .where("tasks.deleted_at", "is", null)
            .where(taskScopeCond);
          if (isDeleted) {
            query = query.where("attachments.deleted_at", "is not", null);
          } else {
            query = query.where("attachments.deleted_at", "is", null);
          }
          if (type === "image") {
            query = query.where("attachments.is_inline_image", "=", 1);
          } else if (type === "pdf") {
            query = query.where("attachments.verified_mime", "=", "application/pdf");
          } else if (type === "other") {
            query = query
              .where("attachments.is_inline_image", "=", 0)
              .where("attachments.verified_mime", "!=", "application/pdf");
          }
          if (likePattern) {
            query = query.where(
              sql<boolean>`lower(${sql.ref("attachments.filename")}) like ${likePattern} escape '\\'`,
            );
          }
          if (input.cursor) {
            const c = input.cursor;
            query = query.where((eb) =>
              eb.or([
                eb(sortCol, "<", c.createdAt),
                eb.and([
                  eb(sortCol, "=", c.createdAt),
                  eb("attachments.id", "<", c.id),
                ]),
              ]),
            );
          }
          return query
            .orderBy(sortCol, "desc")
            .orderBy("attachments.id", "desc")
            .limit(fetchLimit)
            .execute();
        },
        mapError,
        assertActive,
      );

      const noteRows = await runQuery(
        () => {
          let query = executor
            .selectFrom("attachments")
            .innerJoin("notes", "notes.id", "attachments.owner_id")
            .leftJoin("users", "users.id", "attachments.uploaded_by")
            .selectAll("attachments")
            .select([
              "notes.title as owner_title",
              sql<string | null>`null`.as("owner_issue_key"),
              "notes.version as owner_version",
              "users.display_name as uploaded_by_display_name",
            ])
            .where("attachments.workspace_id", "=", input.workspaceId)
            .where("attachments.owner_type", "=", "note")
            .where("attachments.upload_status", "=", "ready")
            .where("notes.workspace_id", "=", input.workspaceId)
            .where("notes.project_id", "=", input.projectId)
            .where("notes.deleted_at", "is", null);
          if (isDeleted) {
            query = query.where("attachments.deleted_at", "is not", null);
          } else {
            query = query.where("attachments.deleted_at", "is", null);
          }
          if (type === "image") {
            query = query.where("attachments.is_inline_image", "=", 1);
          } else if (type === "pdf") {
            query = query.where("attachments.verified_mime", "=", "application/pdf");
          } else if (type === "other") {
            query = query
              .where("attachments.is_inline_image", "=", 0)
              .where("attachments.verified_mime", "!=", "application/pdf");
          }
          if (likePattern) {
            query = query.where(
              sql<boolean>`lower(${sql.ref("attachments.filename")}) like ${likePattern} escape '\\'`,
            );
          }
          if (input.cursor) {
            const c = input.cursor;
            query = query.where((eb) =>
              eb.or([
                eb(sortCol, "<", c.createdAt),
                eb.and([
                  eb(sortCol, "=", c.createdAt),
                  eb("attachments.id", "<", c.id),
                ]),
              ]),
            );
          }
          return query
            .orderBy(sortCol, "desc")
            .orderBy("attachments.id", "desc")
            .limit(fetchLimit)
            .execute();
        },
        mapError,
        assertActive,
      );

      const merged: ProjectAttachmentRecord[] = [
        ...taskRows.map((row) => ({
          record: toAttachmentRecord(row),
          ownerTitle: row.owner_title,
          ownerIssueKey:
            row.issue_key_prefix && row.issue_key_number !== null && row.issue_key_number !== undefined
              ? `${row.issue_key_prefix}-${row.issue_key_number}`
              : null,
          ownerVersion: Number(row.owner_version),
          uploadedByDisplayName: row.uploaded_by_display_name ?? null,
        })),
        ...noteRows.map((row) => ({
          record: toAttachmentRecord(row),
          ownerTitle: row.owner_title,
          ownerIssueKey: null,
          ownerVersion: Number(row.owner_version),
          uploadedByDisplayName: row.uploaded_by_display_name ?? null,
        })),
      ];
      const sortTs = (rec: AttachmentRecord) =>
        isDeleted ? (rec.deletedAt ?? rec.createdAt) : rec.createdAt;
      merged.sort((a, b) => {
        const aTs = sortTs(a.record);
        const bTs = sortTs(b.record);
        if (aTs !== bTs) {
          return aTs > bTs ? -1 : 1;
        }
        return a.record.id > b.record.id ? -1 : a.record.id < b.record.id ? 1 : 0;
      });
      return merged.slice(0, fetchLimit);
    },

    async markReadyFromUploading(
      id: AttachmentId,
      updatedAt: string,
    ): Promise<AttachmentRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("attachments")
            .set({
              upload_status: "ready",
              idempotency_key: null, idempotency_actor_id: null,
              updated_at: updatedAt,
            })
            .where("id", "=", id)
            .where("upload_status", "=", "uploading")
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toAttachmentRecord(row) : null;
    },

    async markDeletingFromUploading(
      id: AttachmentId,
      updatedAt: string,
      options?: { createdBeforeIso?: string },
    ): Promise<AttachmentRecord | null> {
      const row = await runQuery(
        () => {
          let query = executor
            .updateTable("attachments")
            .set({
              upload_status: "deleting",
              updated_at: updatedAt,
            })
            .where("id", "=", id)
            .where("upload_status", "=", "uploading");
          if (options?.createdBeforeIso !== undefined) {
            query = query.where("created_at", "<", options.createdBeforeIso);
          }
          return query.returningAll().executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? toAttachmentRecord(row) : null;
    },

    async markDeletingFromDeletedReady(
      id: AttachmentId,
      deletedBeforeIso: string,
      updatedAt: string,
    ): Promise<AttachmentRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("attachments")
            .set({
              upload_status: "deleting",
              updated_at: updatedAt,
            })
            .where("id", "=", id)
            .where("upload_status", "=", "ready")
            .where("deleted_at", "is not", null)
            .where("deleted_at", "<", deletedBeforeIso)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toAttachmentRecord(row) : null;
    },

    async softDelete(input: {
      id: AttachmentId;
      expectedVersion?: number;
      deletedAt: string;
    }): Promise<SoftDeleteAttachmentResult> {
      const row = await runQuery(
        () => {
          let query = executor
            .updateTable("attachments")
            .set({
              deleted_at: input.deletedAt,
              updated_at: input.deletedAt,
              version: sql`version + 1`,
            })
            .where("id", "=", input.id)
            .where("upload_status", "=", "ready")
            .where("deleted_at", "is", null);
          if (input.expectedVersion !== undefined) {
            query = query.where("version", "=", input.expectedVersion);
          }
          return query.returningAll().executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      if (row) {
        return { ok: true, record: toAttachmentRecord(row) };
      }
      if (input.expectedVersion !== undefined) {
        const current = await runQuery(
          () =>
            executor
              .selectFrom("attachments")
              .select(["version", "upload_status", "deleted_at"])
              .where("id", "=", input.id)
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        if (
          current &&
          current.upload_status === "ready" &&
          current.deleted_at === null
        ) {
          return {
            ok: false,
            reason: "VERSION_CONFLICT",
            currentVersion: Number(current.version),
          };
        }
      }
      return { ok: false, reason: "NOT_FOUND" };
    },

    async restore(input: {
      id: AttachmentId;
      expectedVersion?: number;
      restoredAt: string;
    }): Promise<RestoreAttachmentResult> {
      const row = await runQuery(
        () => {
          let query = executor
            .updateTable("attachments")
            .set({
              deleted_at: null,
              updated_at: input.restoredAt,
              version: sql`version + 1`,
            })
            .where("id", "=", input.id)
            .where("upload_status", "=", "ready")
            .where("deleted_at", "is not", null);
          if (input.expectedVersion !== undefined) {
            query = query.where("version", "=", input.expectedVersion);
          }
          return query.returningAll().executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      if (row) {
        return { ok: true, record: toAttachmentRecord(row) };
      }
      if (input.expectedVersion !== undefined) {
        const current = await runQuery(
          () =>
            executor
              .selectFrom("attachments")
              .select(["version", "upload_status", "deleted_at"])
              .where("id", "=", input.id)
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        if (
          current &&
          current.upload_status === "ready" &&
          current.deleted_at !== null
        ) {
          return {
            ok: false,
            reason: "VERSION_CONFLICT",
            currentVersion: Number(current.version),
          };
        }
      }
      return { ok: false, reason: "NOT_FOUND" };
    },

    async markDeletingByOwners(
      ownerType: AttachmentOwnerType,
      ownerIds: readonly string[],
      deletedAt: string,
    ): Promise<number> {
      const uniqueIds = Array.from(new Set(ownerIds));
      if (uniqueIds.length === 0) {
        return 0;
      }
      let total = 0;
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .updateTable("attachments")
              .set({
                upload_status: "deleting",
                deleted_at: sql<string>`COALESCE(deleted_at, ${deletedAt})`,
                updated_at: deletedAt,
              })
              .where("owner_type", "=", ownerType)
              .where("owner_id", "in", chunk)
              .where("upload_status", "!=", "deleting")
              .returning("id")
              .execute(),
          mapError,
          assertActive,
        );
        total += rows.length;
      }
      return total;
    },

    async listExpiredUploading(
      createdBeforeIso: string,
      limit = 100,
    ): Promise<AttachmentRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("attachments")
            .selectAll()
            .where("upload_status", "=", "uploading")
            .where("created_at", "<", createdBeforeIso)
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .limit(limit)
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toAttachmentRecord);
    },

    async listExpiredDeletedReady(
      deletedBeforeIso: string,
      limit = 100,
    ): Promise<AttachmentRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("attachments")
            .selectAll()
            .where("upload_status", "=", "ready")
            .where("deleted_at", "is not", null)
            .where("deleted_at", "<", deletedBeforeIso)
            .orderBy("deleted_at", "asc")
            .orderBy("id", "asc")
            .limit(limit)
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toAttachmentRecord);
    },

    async listDeleting(limit = 100): Promise<AttachmentRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("attachments")
            .selectAll()
            .where("upload_status", "=", "deleting")
            .orderBy("updated_at", "asc")
            .orderBy("id", "asc")
            .limit(limit)
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toAttachmentRecord);
    },

    async deleteDeletingRow(id: AttachmentId): Promise<boolean> {
      const result = await runQuery(
        () =>
          executor
            .deleteFrom("attachments")
            .where("id", "=", id)
            .where("upload_status", "=", "deleting")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numDeletedRows) > 0;
    },
  };

  function toNoteRecord(
    row: import("kysely").Selectable<NoteTable>,
  ): NoteRecord {
    return {
      id: row.id as NoteId,
      workspaceId: row.workspace_id as WorkspaceId,
      projectId: row.project_id ? (row.project_id as ProjectId) : null,
      title: row.title,
      icon: row.icon ?? null,
      docJson: row.doc_json,
      searchText: row.search_text,
      version: Number(row.version),
      createdBy: row.created_by ? (row.created_by as UserId) : null,
      updatedBy: row.updated_by ? (row.updated_by as UserId) : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      deletedAt: row.deleted_at ?? null,
    };
  }

  function toNoteRevisionRecord(row: NoteRevisionTable): NoteRevisionRecord {
    return {
      id: row.id as NoteRevisionId,
      noteId: row.note_id as NoteId,
      workspaceId: row.workspace_id as WorkspaceId,
      version: Number(row.version),
      title: row.title,
      docJson: row.doc_json,
      createdBy: row.created_by ? (row.created_by as UserId) : null,
      createdAt: row.created_at,
    };
  }

  const notes: NoteRepository = {
    async create(input: CreateNoteRecordInput): Promise<NoteRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("notes")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              title: input.title,
              icon: input.icon,
              doc_json: input.docJson,
              search_text: input.searchText,
              search_title_norm: normalizeSearchText(input.title),
              search_body_norm: normalizeSearchText(input.searchText),
              version: 1,
              created_by: input.createdBy,
              updated_by: input.createdBy,
              created_at: input.createdAt,
              updated_at: input.createdAt,
              deleted_at: null,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toNoteRecord(row);
    },

    async findById(id: NoteId, lock = false): Promise<NoteRecord | null> {
      const query = executor.selectFrom("notes").selectAll().where("id", "=", id);
      const row = await runQuery(
        () => (lock && driver === "postgres" ? query.forUpdate() : query).executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toNoteRecord(row) : null;
    },

    async findByIds(ids: readonly NoteId[]): Promise<NoteRecord[]> {
      const uniqueIds = Array.from(new Set(ids));
      if (uniqueIds.length === 0) return [];
      const results: NoteRecord[] = [];
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("notes")
              .selectAll()
              .where("id", "in", chunk)
              .execute(),
          mapError,
          assertActive,
        );
        results.push(...rows.map(toNoteRecord));
      }
      return results;
    },

    async listVisible(input: {
      workspaceId: WorkspaceId;
      allowedProjectIds: readonly ProjectId[];
      projectId?: ProjectId | null;
      includeDeleted?: boolean;
      limit?: number;
      before?: { updatedAt: string; id: NoteId };
    }): Promise<NoteRecord[]> {
      const limit = input.limit ?? 200;
      if (limit <= 0) return [];
      const uniqueAllowed = Array.from(new Set(input.allowedProjectIds));

      if (input.projectId !== undefined && input.projectId !== null) {
        if (!uniqueAllowed.includes(input.projectId)) {
          return [];
        }
        const rows = await runQuery(
          () => {
            let qb = executor
              .selectFrom("notes")
              .selectAll()
              .where("workspace_id", "=", input.workspaceId)
              .where("project_id", "=", input.projectId!);
            if (!input.includeDeleted) {
              qb = qb.where("deleted_at", "is", null);
            }
            if (input.before) {
              const before = input.before;
              qb = qb.where((eb) =>
                eb.or([
                  eb("updated_at", "<", before.updatedAt),
                  eb.and([
                    eb("updated_at", "=", before.updatedAt),
                    eb("id", "<", before.id),
                  ]),
                ]),
              );
            }
            return qb
              .orderBy("updated_at", "desc")
              .orderBy("id", "desc")
              .limit(limit)
              .execute();
          },
          mapError,
          assertActive,
        );
        return rows.map(toNoteRecord);
      }

      if (input.projectId === null) {
        const rows = await runQuery(
          () => {
            let qb = executor
              .selectFrom("notes")
              .selectAll()
              .where("workspace_id", "=", input.workspaceId)
              .where("project_id", "is", null);
            if (!input.includeDeleted) {
              qb = qb.where("deleted_at", "is", null);
            }
            if (input.before) {
              const before = input.before;
              qb = qb.where((eb) =>
                eb.or([
                  eb("updated_at", "<", before.updatedAt),
                  eb.and([
                    eb("updated_at", "=", before.updatedAt),
                    eb("id", "<", before.id),
                  ]),
                ]),
              );
            }
            return qb
              .orderBy("updated_at", "desc")
              .orderBy("id", "desc")
              .limit(limit)
              .execute();
          },
          mapError,
          assertActive,
        );
        return rows.map(toNoteRecord);
      }

      const byId = new Map<NoteId, NoteRecord>();
      const chunks: Array<ProjectId[]> = [];
      for (let i = 0; i < uniqueAllowed.length; i += IN_CLAUSE_BATCH_SIZE) {
        chunks.push(uniqueAllowed.slice(i, i + IN_CLAUSE_BATCH_SIZE));
      }
      if (chunks.length === 0) {
        chunks.push([]);
      }
      for (let c = 0; c < chunks.length; c += 1) {
        const chunk = chunks[c]!;
        const includeWorkspaceRoot = c === 0;
        const rows = await runQuery(
          () => {
            let qb = executor
              .selectFrom("notes")
              .selectAll()
              .where("workspace_id", "=", input.workspaceId);
            if (!input.includeDeleted) {
              qb = qb.where("deleted_at", "is", null);
            }
            if (input.before) {
              const before = input.before;
              qb = qb.where((eb) =>
                eb.or([
                  eb("updated_at", "<", before.updatedAt),
                  eb.and([
                    eb("updated_at", "=", before.updatedAt),
                    eb("id", "<", before.id),
                  ]),
                ]),
              );
            }
            if (chunk.length > 0 && includeWorkspaceRoot) {
              qb = qb.where((eb) =>
                eb.or([
                  eb("project_id", "in", chunk),
                  eb("project_id", "is", null),
                ]),
              );
            } else if (chunk.length > 0) {
              qb = qb.where("project_id", "in", chunk);
            } else {
              qb = qb.where("project_id", "is", null);
            }
            return qb
              .orderBy("updated_at", "desc")
              .orderBy("id", "desc")
              .limit(limit)
              .execute();
          },
          mapError,
          assertActive,
        );
        for (const row of rows) {
          const rec = toNoteRecord(row);
          byId.set(rec.id, rec);
        }
      }
      return Array.from(byId.values())
        .sort((a, b) =>
          b.updatedAt !== a.updatedAt
            ? b.updatedAt.localeCompare(a.updatedAt)
            : b.id.localeCompare(a.id),
        )
        .slice(0, limit);
    },

    async searchVisible(input: {
      workspaceId: WorkspaceId;
      allowedProjectIds: readonly ProjectId[];
      projectId?: ProjectId | null;
      query: string;
      allowEmptyQuery?: boolean;
      limit?: number;
      orderByMatchRank?: boolean;
      before?: { updatedAt: string; id: NoteId; matchRank?: number };
    }): Promise<NoteRecord[]> {
      const rawLimit = input.limit ?? 50;
      const limit = Number.isFinite(rawLimit) ? Math.trunc(rawLimit) : 0;
      const trimmed = input.query.trim();
      if (limit <= 0 || (!trimmed && !input.allowEmptyQuery)) return [];
      const uniqueAllowed = Array.from(new Set(input.allowedProjectIds));
      const normQuery = normalizeSearchText(trimmed);
      const prefixPattern = escapeSqlPrefixPattern(normQuery);
      const likePattern = escapeSqlLikePattern(normQuery);
      const ftsMatch =
        driver === "sqlite" && Array.from(normQuery).length >= 3
          ? buildSqliteFtsMatch(normQuery, false)
          : null;
      const rankByMatch = input.orderByMatchRank === true;

      const queryWithScope = async (
        projectChunk: ProjectId[] | null,
        includeWorkspaceRoot: boolean,
      ): Promise<NoteRecord[]> => {
        const rows = await runQuery(
          () => {
            let qb = executor
              .selectFrom("notes")
              .selectAll()
              .where("workspace_id", "=", input.workspaceId)
              .where("deleted_at", "is", null);
            if (projectChunk && projectChunk.length > 0 && includeWorkspaceRoot) {
              qb = qb.where((eb) =>
                eb.or([
                  eb("project_id", "in", projectChunk),
                  eb("project_id", "is", null),
                ]),
              );
            } else if (projectChunk && projectChunk.length > 0) {
              qb = qb.where("project_id", "in", projectChunk);
            } else {
              qb = qb.where("project_id", "is", null);
            }
            if (trimmed.length > 0) {
              if (ftsMatch !== null) {
                qb = qb.where(
                  sql<boolean>`notes.rowid IN (SELECT rowid FROM notes_fts WHERE notes_fts MATCH ${ftsMatch})`,
                );
              }
              qb = qb.where((eb) =>
                eb.or([
                  sql<boolean>`${eb.ref("search_title_norm")} LIKE ${likePattern} ESCAPE '\\'`,
                  sql<boolean>`${eb.ref("search_body_norm")} LIKE ${likePattern} ESCAPE '\\'`,
                ]),
              );
            }
            const rankExpr =
              rankByMatch && trimmed.length > 0
                ? sql<number>`CASE
                  WHEN ${sql.ref("search_title_norm")} = ${normQuery} THEN 0
                  WHEN ${sql.ref("search_title_norm")} LIKE ${prefixPattern} ESCAPE '\\' THEN 1
                  WHEN ${sql.ref("search_title_norm")} LIKE ${likePattern} ESCAPE '\\' THEN 2
                  ELSE 3
                END`
                : null;
            if (input.before) {
              const { updatedAt, id, matchRank } = input.before;
              if (rankExpr !== null && matchRank !== undefined) {
                qb = qb.where((eb) =>
                  eb.or([
                    sql<boolean>`(${rankExpr}) > ${matchRank}`,
                    eb.and([
                      sql<boolean>`(${rankExpr}) = ${matchRank}`,
                      eb("updated_at", "<", updatedAt),
                    ]),
                    eb.and([
                      sql<boolean>`(${rankExpr}) = ${matchRank}`,
                      eb("updated_at", "=", updatedAt),
                      eb("id", "<", id),
                    ]),
                  ]),
                );
              } else {
                qb = qb.where((eb) =>
                  eb.or([
                    eb("updated_at", "<", updatedAt),
                    eb.and([
                      eb("updated_at", "=", updatedAt),
                      eb("id", "<", id),
                    ]),
                  ]),
                );
              }
            }
            if (rankExpr !== null) {
              qb = qb.orderBy(rankExpr, "asc");
            }
            return qb
              .orderBy("updated_at", "desc")
              .orderBy("id", "desc")
              .limit(limit)
              .execute();
          },
          mapError,
          assertActive,
        );
        return rows.map(toNoteRecord);
      };

      if (input.projectId !== undefined && input.projectId !== null) {
        if (!uniqueAllowed.includes(input.projectId)) return [];
        return (await queryWithScope([input.projectId], false)).slice(0, limit);
      }
      if (input.projectId === null) {
        return (await queryWithScope(null, true)).slice(0, limit);
      }

      const byId = new Map<NoteId, NoteRecord>();
      const chunks: Array<ProjectId[]> = [];
      for (let i = 0; i < uniqueAllowed.length; i += IN_CLAUSE_BATCH_SIZE) {
        chunks.push(uniqueAllowed.slice(i, i + IN_CLAUSE_BATCH_SIZE));
      }
      if (chunks.length === 0) chunks.push([]);
      for (let c = 0; c < chunks.length; c += 1) {
        const hits = await queryWithScope(chunks[c]!, c === 0);
        for (const hit of hits) {
          byId.set(hit.id, hit);
        }
      }
      return Array.from(byId.values())
        .sort((a, b) => {
          if (rankByMatch) {
            const rankDiff =
              computeTextMatchRank(normalizeSearchText(a.title), normQuery) -
              computeTextMatchRank(normalizeSearchText(b.title), normQuery);
            if (rankDiff !== 0) return rankDiff;
          }
          return b.updatedAt !== a.updatedAt
            ? b.updatedAt.localeCompare(a.updatedAt)
            : b.id.localeCompare(a.id);
        })
        .slice(0, limit);
    },

    async updateWithVersion(
      input: UpdateNoteRecordInput,
    ): Promise<UpdateNoteRecordResult> {
      const updated = await runQuery(
        () =>
          executor
            .updateTable("notes")
            .set({
              title: input.title,
              icon: input.icon,
              doc_json: input.docJson,
              search_text: input.searchText,
              search_title_norm: normalizeSearchText(input.title),
              search_body_norm: normalizeSearchText(input.searchText),
              version: sql<number>`version + 1`,
              updated_by: input.updatedBy,
              updated_at: input.updatedAt,
            })
            .where("id", "=", input.id)
            .where("deleted_at", "is", null)
            .where("version", "=", input.expectedVersion)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (updated) {
        return { ok: true, record: toNoteRecord(updated) };
      }
      const current = await runQuery(
        () =>
          executor
            .selectFrom("notes")
            .select(["version", "deleted_at"])
            .where("id", "=", input.id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (current && current.deleted_at === null) {
        return {
          ok: false,
          reason: "VERSION_CONFLICT",
          currentVersion: Number(current.version),
        };
      }
      return { ok: false, reason: "NOT_FOUND" };
    },

    async softDelete(input: {
      id: NoteId;
      expectedVersion?: number;
      updatedBy: UserId | null;
      deletedAt: string;
    }): Promise<SoftDeleteNoteResult> {
      let qb = executor
        .updateTable("notes")
        .set({
          deleted_at: input.deletedAt,
          updated_by: input.updatedBy,
          updated_at: input.deletedAt,
          version: sql<number>`version + 1`,
        })
        .where("id", "=", input.id)
        .where("deleted_at", "is", null);
      if (input.expectedVersion !== undefined) {
        qb = qb.where("version", "=", input.expectedVersion);
      }
      const updated = await runQuery(
        () => qb.returningAll().executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (updated) {
        return { ok: true, record: toNoteRecord(updated) };
      }
      if (input.expectedVersion !== undefined) {
        const current = await runQuery(
          () =>
            executor
              .selectFrom("notes")
              .select(["version", "deleted_at"])
              .where("id", "=", input.id)
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        if (current && current.deleted_at === null) {
          return {
            ok: false,
            reason: "VERSION_CONFLICT",
            currentVersion: Number(current.version),
          };
        }
      }
      return { ok: false, reason: "NOT_FOUND" };
    },

    async createRevision(
      input: CreateNoteRevisionInput,
    ): Promise<NoteRevisionRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("note_revisions")
            .values({
              id: input.id,
              note_id: input.noteId,
              workspace_id: input.workspaceId,
              version: input.version,
              title: input.title,
              doc_json: input.docJson,
              created_by: input.createdBy,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toNoteRevisionRecord(row);
    },

    async listRevisions(
      noteId: NoteId,
      limit = 50,
    ): Promise<NoteRevisionRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("note_revisions")
            .selectAll()
            .where("note_id", "=", noteId)
            .orderBy("version", "desc")
            .limit(limit)
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toNoteRevisionRecord);
    },

    async findRevisionById(
      noteId: NoteId,
      revisionId: NoteRevisionId,
    ): Promise<NoteRevisionRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("note_revisions")
            .selectAll()
            .where("note_id", "=", noteId)
            .where("id", "=", revisionId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toNoteRevisionRecord(row) : null;
    },

    async listDeletedByWorkspace(workspaceId: WorkspaceId): Promise<NoteRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("notes")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("deleted_at", "is not", null)
            .orderBy("deleted_at", "desc")
            .orderBy("id", "desc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toNoteRecord);
    },

    async restoreById(id: NoteId, restoredAt: string): Promise<NoteRecord | null> {
      const existing = await runQuery(
        () =>
          executor
            .selectFrom("notes")
            .select(["title", "search_text"])
            .where("id", "=", id)
            .where("deleted_at", "is not", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!existing) {
        return null;
      }
      const row = await runQuery(
        () =>
          executor
            .updateTable("notes")
            .set({
              deleted_at: null,
              updated_at: restoredAt,
              version: sql<number>`version + 1`,
              search_title_norm: normalizeSearchText(existing.title),
              search_body_norm: normalizeSearchText(existing.search_text),
            })
            .where("id", "=", id)
            .where("deleted_at", "is not", null)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toNoteRecord(row) : null;
    },

    async purgeById(id: NoteId): Promise<boolean> {
      const cleanup = await prepareContentPurge(ctx, "note", [id]);
      const row = await runQuery(
        () =>
          executor
            .deleteFrom("notes")
            .where("id", "=", id)
            .where("deleted_at", "is not", null)
            .returning("id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (row) await cleanup();
      return row !== undefined;
    },
  };

  const taskComments: TaskCommentRepository = {
    async create(input: CreateTaskCommentInput): Promise<TaskCommentRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("task_comments")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              task_id: input.taskId,
              author_user_id: input.authorUserId,
              body: input.body,
              mentioned_user_ids_json: JSON.stringify(input.mentionedUserIds),
              version: 1,
              created_at: input.createdAt,
              updated_at: input.createdAt,
              deleted_at: null,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toTaskCommentRecord(row);
    },

    async findById(id: TaskCommentId): Promise<TaskCommentRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("task_comments")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toTaskCommentRecord(row) : null;
    },

    async listByTask(
      taskId: TaskPublicId,
      options?: { includeDeleted?: boolean; limit?: number },
    ): Promise<TaskCommentRecord[]> {
      const explicitLimit =
        options?.limit !== undefined
          ? Math.max(1, Math.min(options.limit, 500))
          : null;
      const rows = await runQuery(
        () => {
          let qb = executor
            .selectFrom("task_comments")
            .selectAll()
            .where("task_id", "=", taskId);
          if (!options?.includeDeleted) {
            qb = qb.where("deleted_at", "is", null);
          }
          if (explicitLimit !== null) {
            return qb
              .orderBy("created_at", "desc")
              .orderBy("id", "desc")
              .limit(explicitLimit)
              .execute();
          }
          return qb
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .execute();
        },
        mapError,
        assertActive,
      );
      const records = rows.map(toTaskCommentRecord);
      return explicitLimit !== null ? records.reverse() : records;
    },

    async updateWithVersion(input: {
      id: TaskCommentId;
      body: string;
      mentionedUserIds: readonly UserId[];
      expectedVersion: number;
      updatedAt: string;
    }): Promise<UpdateTaskCommentResult> {
      const updated = await runQuery(
        () =>
          executor
            .updateTable("task_comments")
            .set({
              body: input.body,
              mentioned_user_ids_json: JSON.stringify(input.mentionedUserIds),
              version: sql<number>`version + 1`,
              updated_at: input.updatedAt,
            })
            .where("id", "=", input.id)
            .where("deleted_at", "is", null)
            .where("version", "=", input.expectedVersion)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (updated) {
        return { ok: true, record: toTaskCommentRecord(updated) };
      }
      const current = await runQuery(
        () =>
          executor
            .selectFrom("task_comments")
            .select(["version", "deleted_at"])
            .where("id", "=", input.id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (current && current.deleted_at === null) {
        return {
          ok: false,
          reason: "VERSION_CONFLICT",
          currentVersion: Number(current.version),
        };
      }
      return { ok: false, reason: "NOT_FOUND" };
    },

    async softDelete(input: {
      id: TaskCommentId;
      expectedVersion?: number;
      deletedAt: string;
    }): Promise<UpdateTaskCommentResult> {
      let qb = executor
        .updateTable("task_comments")
        .set({
          deleted_at: input.deletedAt,
          updated_at: input.deletedAt,
          version: sql<number>`version + 1`,
        })
        .where("id", "=", input.id)
        .where("deleted_at", "is", null);
      if (input.expectedVersion !== undefined) {
        qb = qb.where("version", "=", input.expectedVersion);
      }
      const updated = await runQuery(
        () => qb.returningAll().executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (updated) {
        return { ok: true, record: toTaskCommentRecord(updated) };
      }
      const current = await runQuery(
        () =>
          executor
            .selectFrom("task_comments")
            .select(["version", "deleted_at"])
            .where("id", "=", input.id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (current && current.deleted_at === null) {
        return {
          ok: false,
          reason: "VERSION_CONFLICT",
          currentVersion: Number(current.version),
        };
      }
      return { ok: false, reason: "NOT_FOUND" };
    },
  };

  const inboxItems: InboxItemRepository = {
    async create(input: CreateInboxItemInput): Promise<InboxItemRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("inbox_items")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              recipient_user_id: input.recipientUserId,
              kind: input.kind,
              actor_user_id: input.actorUserId,
              project_id: input.projectId,
              task_id: input.taskId,
              comment_id: input.commentId,
              approval_id: input.approvalId,
              message_id: input.messageId ?? null,
              reply_id: input.replyId ?? null,
              title: input.title,
              body_preview: input.bodyPreview,
              read_at: null,
              ...(input.dedupeKey ? { dedupe_key: input.dedupeKey } : {}),
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toInboxItemRecord(row);
    },

    async createIfAbsent(
      input: CreateInboxItemInput,
    ): Promise<InboxItemRecord | null> {
      if (!input.dedupeKey) {
        return inboxItems.create(input);
      }
      const row = await runQuery(
        () =>
          executor
            .insertInto("inbox_items")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              recipient_user_id: input.recipientUserId,
              kind: input.kind,
              actor_user_id: input.actorUserId,
              project_id: input.projectId,
              task_id: input.taskId,
              comment_id: input.commentId,
              approval_id: input.approvalId,
              message_id: input.messageId ?? null,
              reply_id: input.replyId ?? null,
              title: input.title,
              body_preview: input.bodyPreview,
              read_at: null,
              ...(input.dedupeKey ? { dedupe_key: input.dedupeKey } : {}),
              created_at: input.createdAt,
            })
            .onConflict((oc) =>
              oc
                .columns(["workspace_id", "dedupe_key"])
                .where(sql<boolean>`dedupe_key IS NOT NULL`)
                .doNothing(),
            )
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toInboxItemRecord(row) : null;
    },

    async findById(id: InboxItemId): Promise<InboxItemRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("inbox_items")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toInboxItemRecord(row) : null;
    },

    async listByRecipient(input) {
      const limit = Math.max(1, Math.min(input.limit ?? 200, 500));
      const rows = await runQuery(
        () => {
          let qb = executor
            .selectFrom("inbox_items")
            .selectAll()
            .where("workspace_id", "=", input.workspaceId)
            .where("recipient_user_id", "=", input.recipientUserId)
            .where("archived_at", input.filter === "archived" ? "is not" : "is", null);
          if (input.filter === "unread") {
            qb = qb.where("read_at", "is", null);
          }
          if (input.kinds && input.kinds.length > 0) {
            qb = qb.where("kind", "in", [...input.kinds]);
          }
          if (input.cursor !== undefined) {
            const cursorCreatedAt = input.cursor.createdAt;
            const cursorId = input.cursor.id;
            qb = qb.where((eb) =>
              eb.or([
                eb("created_at", "<", cursorCreatedAt),
                eb.and([
                  eb("created_at", "=", cursorCreatedAt),
                  eb("id", "<", cursorId),
                ]),
              ]),
            );
          }
          return qb
            .orderBy("created_at", "desc")
            .orderBy("id", "desc")
            .limit(limit)
            .execute();
        },
        mapError,
        assertActive,
      );
      return rows.map(toInboxItemRecord);
    },

    async countUnread(
      workspaceId: WorkspaceId,
      recipientUserId: UserId,
    ): Promise<number> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("inbox_items")
            .select((eb) => eb.fn.countAll<number | string>().as("count"))
            .where("workspace_id", "=", workspaceId)
            .where("recipient_user_id", "=", recipientUserId)
            .where("archived_at", "is", null)
            .where("read_at", "is", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(row?.count ?? 0);
    },

    async updateState(input) {
      const column = "readAt" in input.change ? "read_at" : "archived_at";
      const value = "readAt" in input.change ? input.change.readAt : input.change.archivedAt;
      // Only change one dimension and only on a transition. A duplicate POST
      // keeps the original timestamp and must not publish a second SSE event.
      const updated = await runQuery(
        () =>
          executor
            .updateTable("inbox_items")
            .set(column, value)
            .where("id", "=", input.id)
            .where("workspace_id", "=", input.workspaceId)
            .where("recipient_user_id", "=", input.recipientUserId)
            .where(column, value === null ? "is not" : "is", null)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (updated) {
        return { record: toInboxItemRecord(updated), changed: true };
      }
      const existing = await runQuery(
        () =>
          executor
            .selectFrom("inbox_items")
            .selectAll()
            .where("id", "=", input.id)
            .where("workspace_id", "=", input.workspaceId)
            .where("recipient_user_id", "=", input.recipientUserId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return existing ? { record: toInboxItemRecord(existing), changed: false } : null;
    },

    async markAllRead(input: {
      workspaceId: WorkspaceId;
      recipientUserId: UserId;
      readAt: string;
    }): Promise<number> {
      const result = await runQuery(
        () =>
          executor
            .updateTable("inbox_items")
            .set({ read_at: input.readAt })
            .where("workspace_id", "=", input.workspaceId)
            .where("recipient_user_id", "=", input.recipientUserId)
            .where("archived_at", "is", null)
            .where("read_at", "is", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numUpdatedRows ?? 0);
    },

    async markReadByIds(input: {
      workspaceId: WorkspaceId;
      recipientUserId: UserId;
      ids: readonly InboxItemId[];
      readAt: string;
    }): Promise<number> {
      const uniqueIds = Array.from(new Set(input.ids));
      if (uniqueIds.length === 0) {
        return 0;
      }
      let totalUpdated = 0;
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const result = await runQuery(
          () =>
            executor
              .updateTable("inbox_items")
              .set({ read_at: input.readAt })
              .where("workspace_id", "=", input.workspaceId)
              .where("recipient_user_id", "=", input.recipientUserId)
              .where("id", "in", chunk)
              .where("archived_at", "is", null)
              .where("read_at", "is", null)
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        totalUpdated += Number(result.numUpdatedRows ?? 0);
      }
      return totalUpdated;
    },

    async clearBodyPreviewByCommentId(commentId: TaskCommentId): Promise<number> {
      return inboxItems.updateBodyPreviewByCommentId(commentId, "");
    },

    async updateBodyPreviewByCommentId(
      commentId: TaskCommentId,
      bodyPreview: string,
    ): Promise<number> {
      const result = await runQuery(
        () =>
          executor
            .updateTable("inbox_items")
            .set({ body_preview: bodyPreview })
            .where("comment_id", "=", commentId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numUpdatedRows ?? 0);
    },

    async clearBodyPreviewByMessageId(
      messageId: ProjectMessageId,
    ): Promise<number> {
      const result = await runQuery(
        () =>
          executor
            .updateTable("inbox_items")
            .set({ body_preview: "" })
            .where("message_id", "=", messageId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numUpdatedRows ?? 0);
    },

    async updateBodyPreviewByMessageId(
      messageId: ProjectMessageId,
      bodyPreview: string,
    ): Promise<number> {
      const result = await runQuery(
        () =>
          executor
            .updateTable("inbox_items")
            .set({ body_preview: bodyPreview })
            .where("message_id", "=", messageId)
            .where("reply_id", "is", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numUpdatedRows ?? 0);
    },

    async clearBodyPreviewByReplyId(
      replyId: ProjectMessageReplyId,
    ): Promise<number> {
      return inboxItems.updateBodyPreviewByReplyId(replyId, "");
    },

    async updateBodyPreviewByReplyId(
      replyId: ProjectMessageReplyId,
      bodyPreview: string,
    ): Promise<number> {
      const result = await runQuery(
        () =>
          executor
            .updateTable("inbox_items")
            .set({ body_preview: bodyPreview })
            .where("reply_id", "=", replyId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numUpdatedRows ?? 0);
    },

    async updateTitleByMessageId(
      messageId: ProjectMessageId,
      title: string,
    ): Promise<number> {
      const result = await runQuery(
        () =>
          executor
            .updateTable("inbox_items")
            .set({ title })
            .where("message_id", "=", messageId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numUpdatedRows ?? 0);
    },
  };

  const taskTimeline: TaskTimelineRepository = {
    async listActivity(workspaceId, taskId) {
      return runQuery(async () => {
        if (ctx.schemaCapabilities?.hasTaskActivity === false) {
          const rows = await executor.selectFrom(activityEvents(ctx)).selectAll()
            .where("workspace_id", "=", workspaceId).execute();
          return rows.map(toActivity);
        }
        const indexed = executor.selectFrom("timeline_task_events").select("event_id")
          .where("workspace_id", "=", workspaceId).where("task_id", "=", taskId);
        const rows = await executor.selectFrom("task_activity_events").selectAll()
          .where("workspace_id", "=", workspaceId)
          .where(eb => eb.or([eb("task_id", "=", taskId), eb("event_id", "in", indexed)]))
          .orderBy("occurred_at", "desc").orderBy("id", "desc").limit(200).execute();
        return rows.map(toActivity);
      }, mapError, assertActive);
    },

    async bookmarkCommentVersion({ workspaceId, taskId }, id, lock) {
      return runQuery(async () => {
        const query = executor.selectFrom("task_comments").select("version")
          .where("id", "=", id).where("workspace_id", "=", workspaceId)
          .where("task_id", "=", taskId).where("deleted_at", "is", null);
        // Serialize a save with concurrent edits/deletion, without loading the body.
        const row = await (lock && driver === "postgres" ? query.forShare() : query).executeTakeFirst();
        return row?.version ?? null;
      }, mapError, assertActive);
    },
    async readBookmark({ workspaceId, taskId, userId }) {
      return runQuery(async () => (await executor.selectFrom("task_timeline_bookmarks")
        .select(["comment_id as commentId", "projection_version as projectionVersion",
          "revision", "operation_id as operationId"])
        .where("workspace_id", "=", workspaceId).where("task_id", "=", taskId)
        .where("user_id", "=", userId).executeTakeFirst()) ?? null, mapError, assertActive);
    },
    async writeBookmark({ workspaceId, taskId, userId }, next) {
      return runQuery(async () => {
        const values = {
          comment_id: next.commentId, projection_version: next.projectionVersion,
          revision: next.revision, operation_id: next.operationId,
        };
        // Both first creation and replacement must win the compare-and-set.
        const query = next.revision === 1
          ? executor.insertInto("task_timeline_bookmarks")
              .values({ workspace_id: workspaceId, task_id: taskId, user_id: userId, ...values })
              .onConflict(c => c.columns(["workspace_id", "task_id", "user_id"]).doNothing()).returning("revision")
          : executor.updateTable("task_timeline_bookmarks").set(values)
              .where("workspace_id", "=", workspaceId).where("task_id", "=", taskId)
              .where("user_id", "=", userId).where("revision", "=", next.revision - 1)
              .where("operation_id", "!=", next.operationId).returning("revision");
        return !!await query.executeTakeFirst();
      }, mapError, assertActive);
    },

    async deletedVersions(taskId) {
      const rows = await runQuery(() => executor.selectFrom("task_comments")
        .select(["id", "version"]).where("task_id", "=", taskId)
        .where("deleted_at", "is not", null).execute(), mapError, assertActive);
      return rows.map(({ id, version }) => ({ id: id as TaskCommentId, version }));
    },

    async summarize({ workspaceId, taskId, from, until }) {
      // One statement gives both categories and their anchors the same snapshot
      // even on PostgreSQL READ COMMITTED. v57 indexes only task-visible events.
      return runQuery(async () => {
        const comments = sql`workspace_id = ${workspaceId} AND task_id = ${taskId}
          AND deleted_at IS NULL AND created_at >= ${from} AND created_at < ${until}`;
        // Automation can link a note to its source task. Task access alone
        // cannot authorize that note; exclude it even from counts and anchors.
        const activity = sql`event_type NOT LIKE 'note.%' AND workspace_id = ${workspaceId} AND task_id = ${taskId}
          AND occurred_at >= ${from} AND occurred_at < ${until}`;
        const result = await sql<{
          family: "comment" | "activity"; total: number | string; first_id: string | null;
        }>`
          SELECT 'comment' AS family, count(*) AS total,
            (SELECT id FROM task_comments WHERE ${comments} ORDER BY deleted_at, created_at, id LIMIT 1) AS first_id
          FROM task_comments WHERE ${comments}
          UNION ALL
          SELECT 'activity', count(*),
            (SELECT event_id FROM timeline_task_events WHERE ${activity} ORDER BY occurred_at, event_id LIMIT 1)
          FROM timeline_task_events WHERE ${activity}
        `.execute(executor);
        return result.rows.map(row => ({ family: row.family, count: Number(row.total), firstId: row.first_id }));
      }, mapError, assertActive);
    },

    async readWindow({ workspaceId, taskId, anchorId, before, eventTypes, limit, newer }) {
      return runQuery(async () => {
        const includeComments = !eventTypes.length || eventTypes.includes("comment.created");
        const includeEvents = !eventTypes.length || eventTypes.some(type => type !== "comment.created");
        let comments = executor.selectFrom("task_comments").where("task_id", "=", taskId);
        if (newer) comments = comments.where("workspace_id", "=", workspaceId);
        let events = executor.selectFrom("timeline_task_events")
          .where("event_type", "not like", "note.%")
          .where("workspace_id", "=", workspaceId).where("task_id", "=", taskId);
        if (eventTypes.length) events = events.where("event_type", "in", eventTypes);

        // Resolve the anchor only within the authorized task and active filter.
        // Timestamps are stored as UTC ISO strings. IDs break ties in both streams.
        let time: string | undefined;
        let id: string | undefined;
        if (anchorId) {
          id = anchorId;
          if (includeComments) {
            time = (await comments.select("created_at").where("workspace_id", "=", workspaceId).where("id", "=", id)
              .where("deleted_at", "is", null).executeTakeFirst())?.created_at;
          }
          if (!time && includeEvents) {
            time = (await events.select("occurred_at").where("event_id", "=", id)
              .executeTakeFirst())?.occurred_at;
          }
          if (!time) return { comments: [], events: [] };
        } else if (before) {
          const separator = before.indexOf("|");
          time = before.slice(0, separator);
          id = before.slice(separator + 1);
        }
        let hasOlder = false;
        if (time && id) {
          if (newer) {
            // The nextCursor still goes backwards from the retained boundary.
            hasOlder = !!((includeComments && await comments.select("id")
              .where(sql<boolean>`(created_at, id) < (${time}, ${id})`).limit(1).executeTakeFirst()) ||
              (includeEvents && await events.select("event_id")
                .where(sql<boolean>`(occurred_at, event_id) < (${time}, ${id})`).limit(1).executeTakeFirst()));
            // Keep the constant NULL column in the index order. Otherwise
            // PostgreSQL can sort the entire suffix before applying LIMIT.
            comments = comments.where("deleted_at", "is", null).orderBy("deleted_at");
          }
          const op = newer ? sql`>=` : anchorId ? sql`<=` : sql`<`;
          comments = comments.where(sql<boolean>`(created_at, id) ${op} (${time}, ${id})`);
          events = events.where(sql<boolean>`(occurred_at, event_id) ${op} (${time}, ${id})`);
        }
        const direction = newer ? "asc" : "desc";
        // Task IDs are globally unique. Bound the authorized task window before
        // checking its workspace again. Combining both predicates on older pages
        // can cause a PostgreSQL bitmap scan and sort of the entire history.
        const commentPage = comments.selectAll()
          .orderBy("created_at", direction).orderBy("id", direction).limit(limit);
        const commentRows = includeComments ? await executor.selectFrom(commentPage.as("page"))
          .where("workspace_id", "=", workspaceId).selectAll().execute() : [];
        const eventRows = includeEvents ? await executor.selectFrom(events
          .select("event_id").orderBy("occurred_at", direction).orderBy("event_id", direction)
          .limit(limit).as("page"))
          .innerJoin(activityEvents(ctx), "e.event_id", "page.event_id")
          .where("e.workspace_id", "=", workspaceId).selectAll("e").execute() : [];
        return { comments: commentRows.map(toTaskCommentRecord), events: eventRows.map(toActivity), hasOlder };
      }, mapError, assertActive);
    },

    async createCursor(
      input: TimelineCursorRecord,
    ): Promise<TimelineCursorRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("timeline_cursors")
            .values({
              token: input.token,
              workspace_id: input.workspaceId,
              task_id: input.taskId,
              viewer_user_id: input.viewerUserId,
              view_id: input.viewId,
              access_version: input.accessVersion,
              filter_json: input.filterJson,
              upper_sort_key: input.upperSortKey,
              last_sort_key: input.lastSortKey,
              expires_at: input.expiresAt,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return {
        token: row.token,
        workspaceId: row.workspace_id as WorkspaceId,
        taskId: row.task_id as TaskPublicId,
        viewerUserId: row.viewer_user_id as UserId,
        viewId: row.view_id,
        accessVersion: row.access_version,
        filterJson: row.filter_json,
        upperSortKey: row.upper_sort_key,
        lastSortKey: row.last_sort_key,
        expiresAt: row.expires_at,
        createdAt: row.created_at,
      };
    },

    async findCursorByToken(
      token: string,
    ): Promise<TimelineCursorRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("timeline_cursors")
            .selectAll()
            .where("token", "=", token)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!row) return null;
      return {
        token: row.token,
        workspaceId: row.workspace_id as WorkspaceId,
        taskId: row.task_id as TaskPublicId,
        viewerUserId: row.viewer_user_id as UserId,
        viewId: row.view_id,
        accessVersion: row.access_version,
        filterJson: row.filter_json,
        upperSortKey: row.upper_sort_key,
        lastSortKey: row.last_sort_key,
        expiresAt: row.expires_at,
        createdAt: row.created_at,
      };
    },

    async deleteExpiredCursors(nowIso: string): Promise<number> {
      const res = await runQuery(
        () =>
          executor
            .deleteFrom("timeline_cursors")
            .where("expires_at", "<=", nowIso)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(res.numDeletedRows ?? 0);
    },

    async findSubmission(
      workspaceId: WorkspaceId,
      actorUserId: UserId,
      submissionId: string,
    ): Promise<TimelineCommentSubmissionRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("timeline_comment_submissions")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("actor_user_id", "=", actorUserId)
            .where("submission_id", "=", submissionId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!row) return null;
      return {
        workspaceId: row.workspace_id as WorkspaceId,
        actorUserId: row.actor_user_id as UserId,
        submissionId: row.submission_id,
        taskId: row.task_id as TaskPublicId,
        audience: row.audience,
        bodyFormat: row.body_format,
        requestFingerprint: row.request_fingerprint,
        status: row.status,
        commentId: row.comment_id as TaskCommentId | null,
        committedAt: row.committed_at,
        rejectedCode: row.rejected_code,
        rejectedMessage: row.rejected_message,
        createdAt: row.created_at,
      };
    },

    async createSubmissionIfAbsent(
      input: TimelineCommentSubmissionRecord,
    ): Promise<boolean> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("timeline_comment_submissions")
            .values({
              workspace_id: input.workspaceId,
              actor_user_id: input.actorUserId,
              submission_id: input.submissionId,
              task_id: input.taskId,
              audience: input.audience,
              body_format: input.bodyFormat,
              request_fingerprint: input.requestFingerprint,
              status: input.status,
              comment_id: input.commentId,
              committed_at: input.committedAt,
              rejected_code: input.rejectedCode,
              rejected_message: input.rejectedMessage,
              created_at: input.createdAt,
            })
            .onConflict((oc) =>
              oc
                .columns(["workspace_id", "actor_user_id", "submission_id"])
                .doNothing(),
            )
            .returning(["submission_id"])
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row !== undefined;
    },
  };

  const taskFollowers: TaskFollowerRepository = {
    async listByTask(taskId: TaskPublicId): Promise<TaskFollowerRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("task_followers")
            .selectAll()
            .where("task_id", "=", taskId)
            .where("state", "=", "following")
            .orderBy("created_at", "asc")
            .orderBy("user_id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toTaskFollowerRecord);
    },

    async find(
      taskId: TaskPublicId,
      userId: UserId,
    ): Promise<TaskFollowerRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("task_followers")
            .selectAll()
            .where("task_id", "=", taskId)
            .where("user_id", "=", userId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toTaskFollowerRecord(row) : null;
    },

    async autoFollowIfAbsent(input: UpsertTaskFollowerInput): Promise<boolean> {
      const inserted = await runQuery(
        () =>
          executor
            .insertInto("task_followers")
            .values({
              task_id: input.taskId,
              workspace_id: input.workspaceId,
              user_id: input.userId,
              state: "following",
              source: input.source,
              added_by_user_id: input.addedByUserId,
              created_at: input.nowIso,
              updated_at: input.nowIso,
            })
            .onConflict((oc) =>
              oc.columns(["task_id", "user_id"]).doNothing(),
            )
            .returning(["task_id"])
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return inserted !== undefined;
    },

    async upsertFollow(
      input: UpsertTaskFollowerInput,
    ): Promise<TaskFollowerRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("task_followers")
            .values({
              task_id: input.taskId,
              workspace_id: input.workspaceId,
              user_id: input.userId,
              state: "following",
              source: input.source,
              added_by_user_id: input.addedByUserId,
              created_at: input.nowIso,
              updated_at: input.nowIso,
            })
            .onConflict((oc) =>
              oc.columns(["task_id", "user_id"]).doUpdateSet({
                state: "following",
                source: input.source,
                added_by_user_id: input.addedByUserId,
                updated_at: input.nowIso,
              }),
            )
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toTaskFollowerRecord(row);
    },

    async setUnfollowed(input): Promise<void> {
      await runQuery(
        () =>
          executor
            .insertInto("task_followers")
            .values({
              task_id: input.taskId,
              workspace_id: input.workspaceId,
              user_id: input.userId,
              state: "unfollowed",
              source: "manual",
              added_by_user_id: input.addedByUserId,
              created_at: input.nowIso,
              updated_at: input.nowIso,
            })
            .onConflict((oc) =>
              oc.columns(["task_id", "user_id"]).doUpdateSet({
                state: "unfollowed",
                added_by_user_id: input.addedByUserId,
                updated_at: input.nowIso,
              }),
            )
            .execute(),
        mapError,
        assertActive,
      );
    },

    async listFollowingUserIdsByTask(taskId: TaskPublicId): Promise<UserId[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("task_followers")
            .select("user_id")
            .where("task_id", "=", taskId)
            .where("state", "=", "following")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map((row) => row.user_id as UserId);
    },

    async listAllWorkspaceTimezones(): Promise<
      Array<{ workspaceId: WorkspaceId; timezone: string }>
    > {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("workspaces as w")
            .leftJoin("workspace_settings as ws", "ws.workspace_id", "w.id")
            .select(["w.id as workspace_id", "ws.timezone as timezone"])
            .orderBy("w.id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map((row) => ({
        workspaceId: row.workspace_id as WorkspaceId,
        timezone: row.timezone ?? "UTC",
      }));
    },

    async listDueSoonCandidateTasks(
      workspaceId: WorkspaceId,
      dueDates: readonly string[],
      options?: {
        limit?: number;
        after?: { dueOn: string; taskId: TaskPublicId };
      },
    ): Promise<DueSoonCandidateTaskRecord[]> {
      if (dueDates.length === 0) {
        return [];
      }
      const limit = Math.max(1, Math.min(options?.limit ?? 50, 200));
      const after = options?.after;
      const rows = await runQuery(
        () => {
          let qb = executor
            .selectFrom("tasks as t")
            .leftJoin("projects as p", "p.id", "t.project_id")
            .select([
              "t.id as task_id",
              "t.workspace_id as workspace_id",
              "t.project_id as project_id",
              "t.parent_task_id as parent_task_id",
              "t.title as title",
              "t.due_on as due_on",
              "t.assignee_id as assignee_id",
              "t.version as version",
            ])
            .where("t.workspace_id", "=", workspaceId)
            .where("t.deleted_at", "is", null)
            .where("t.completed_at", "is", null)
            .where("t.due_on", "in", [...dueDates])
            .where((eb) =>
              eb.or([
                eb("t.project_id", "is", null),
                eb.and([
                  eb("p.deleted_at", "is", null),
                  eb("p.archived_at", "is", null),
                ]),
              ]),
            )
            .where(
              sql<boolean>`(
                (t.assignee_id IS NOT NULL
                  AND NOT EXISTS (
                    SELECT 1 FROM task_followers af
                    WHERE af.task_id = t.id AND af.user_id = t.assignee_id AND af.state = 'unfollowed'
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM inbox_items ii
                    WHERE ii.workspace_id = t.workspace_id
                      AND ii.recipient_user_id = t.assignee_id
                      AND ii.dedupe_key = ('due_soon:' || t.id || ':' || t.due_on || ':' || t.assignee_id)
                  ))
                OR EXISTS (
                  SELECT 1 FROM task_followers f
                  WHERE f.task_id = t.id AND f.state = 'following'
                    AND NOT EXISTS (
                      SELECT 1 FROM inbox_items ii
                      WHERE ii.workspace_id = t.workspace_id
                        AND ii.recipient_user_id = f.user_id
                        AND ii.dedupe_key = ('due_soon:' || t.id || ':' || t.due_on || ':' || f.user_id)
                    )
                )
              )`,
            );
          if (after) {
            qb = qb.where((eb) =>
              eb.or([
                eb("t.due_on", ">", after.dueOn),
                eb.and([
                  eb("t.due_on", "=", after.dueOn),
                  eb("t.id", ">", after.taskId),
                ]),
              ]),
            );
          }
          return qb
            .orderBy("t.due_on", "asc")
            .orderBy("t.id", "asc")
            .limit(limit)
            .execute();
        },
        mapError,
        assertActive,
      );
      return rows
        .filter((row): row is typeof row & { due_on: string } => row.due_on !== null)
        .map((row) => ({
          taskId: row.task_id as TaskPublicId,
          workspaceId: row.workspace_id as WorkspaceId,
          projectId: (row.project_id as ProjectId | null) ?? null,
          parentTaskId: (row.parent_task_id as TaskPublicId | null) ?? null,
          title: row.title,
          dueOn: row.due_on,
          assigneeId: (row.assignee_id as UserId | null) ?? null,
          version: Number(row.version),
        }));
    },
  };

  const taskReactions: TaskReactionRepository = {
    async listByTask(taskId: TaskPublicId): Promise<TaskReactionUserRow[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("task_reactions as r")
            .innerJoin("users as u", "u.id", "r.user_id")
            .select([
              "r.task_id as task_id",
              "r.workspace_id as workspace_id",
              "r.user_id as user_id",
              "u.display_name as display_name",
              "r.emoji as emoji",
              "r.created_at as created_at",
            ])
            .where("r.task_id", "=", taskId)
            .orderBy("r.created_at", "asc")
            .orderBy("r.user_id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map((row) => ({
        taskId: row.task_id as TaskPublicId,
        workspaceId: row.workspace_id as WorkspaceId,
        userId: row.user_id as UserId,
        displayName: row.display_name,
        emoji: row.emoji as ReactionEmoji,
        createdAt: row.created_at,
      }));
    },

    async listCommentReactionsByTask(
      taskId: TaskPublicId,
    ): Promise<TaskCommentReactionUserRow[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("task_comment_reactions as r")
            .innerJoin("task_comments as c", "c.id", "r.comment_id")
            .innerJoin("users as u", "u.id", "r.user_id")
            .select([
              "r.comment_id as comment_id",
              "r.task_id as task_id",
              "r.workspace_id as workspace_id",
              "r.user_id as user_id",
              "u.display_name as display_name",
              "r.emoji as emoji",
              "r.created_at as created_at",
            ])
            .where("r.task_id", "=", taskId)
            .where("c.deleted_at", "is", null)
            .orderBy("r.created_at", "asc")
            .orderBy("r.user_id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map((row) => ({
        commentId: row.comment_id as TaskCommentId,
        taskId: row.task_id as TaskPublicId,
        workspaceId: row.workspace_id as WorkspaceId,
        userId: row.user_id as UserId,
        displayName: row.display_name,
        emoji: row.emoji as ReactionEmoji,
        createdAt: row.created_at,
      }));
    },

    async listByComment(
      commentId: TaskCommentId,
    ): Promise<TaskCommentReactionUserRow[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("task_comment_reactions as r")
            .innerJoin("users as u", "u.id", "r.user_id")
            .select([
              "r.comment_id as comment_id",
              "r.task_id as task_id",
              "r.workspace_id as workspace_id",
              "r.user_id as user_id",
              "u.display_name as display_name",
              "r.emoji as emoji",
              "r.created_at as created_at",
            ])
            .where("r.comment_id", "=", commentId)
            .orderBy("r.created_at", "asc")
            .orderBy("r.user_id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map((row) => ({
        commentId: row.comment_id as TaskCommentId,
        taskId: row.task_id as TaskPublicId,
        workspaceId: row.workspace_id as WorkspaceId,
        userId: row.user_id as UserId,
        displayName: row.display_name,
        emoji: row.emoji as ReactionEmoji,
        createdAt: row.created_at,
      }));
    },

    async addTaskReaction(input): Promise<boolean> {
      const result = await runQuery(
        () =>
          executor
            .insertInto("task_reactions")
            .values({
              task_id: input.taskId,
              workspace_id: input.workspaceId,
              user_id: input.userId,
              emoji: input.emoji,
              created_at: input.createdAt,
            })
            .onConflict((oc) =>
              oc.columns(["task_id", "user_id", "emoji"]).doNothing(),
            )
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numInsertedOrUpdatedRows ?? 0) > 0;
    },

    async removeTaskReaction(input): Promise<boolean> {
      const result = await runQuery(
        () =>
          executor
            .deleteFrom("task_reactions")
            .where("task_id", "=", input.taskId)
            .where("user_id", "=", input.userId)
            .where("emoji", "=", input.emoji)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numDeletedRows ?? 0) > 0;
    },

    async addCommentReaction(input): Promise<boolean> {
      const result = await runQuery(
        () =>
          executor
            .insertInto("task_comment_reactions")
            .values({
              comment_id: input.commentId,
              task_id: input.taskId,
              workspace_id: input.workspaceId,
              user_id: input.userId,
              emoji: input.emoji,
              created_at: input.createdAt,
            })
            .onConflict((oc) =>
              oc.columns(["comment_id", "user_id", "emoji"]).doNothing(),
            )
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numInsertedOrUpdatedRows ?? 0) > 0;
    },

    async removeCommentReaction(input): Promise<boolean> {
      const result = await runQuery(
        () =>
          executor
            .deleteFrom("task_comment_reactions")
            .where("comment_id", "=", input.commentId)
            .where("user_id", "=", input.userId)
            .where("emoji", "=", input.emoji)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numDeletedRows ?? 0) > 0;
    },
  };

  return {
    attachments,
    notes,
    taskComments,
    taskTimeline,
    inboxItems,
    taskFollowers,
    taskReactions,
  };
}
