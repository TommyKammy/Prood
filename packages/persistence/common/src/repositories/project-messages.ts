import type {
  ProjectMessageReactionUserRow,
  ProjectMessageRecord,
  ProjectMessageReplyReactionUserRow,
  ProjectMessageReplyRecord,
  ProjectMessageReplyStatsRow,
  ProjectMessageRepository,
} from "@prood/application";
import type {
  ProjectId,
  ProjectMessageId,
  ProjectMessageReplyId,
  ReactionEmoji,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { sql, type Selectable } from "kysely";
import type {
  ProjectMessageReplyTable,
  ProjectMessageTable,
} from "../schema.js";
import {
  IN_CLAUSE_BATCH_SIZE,
  escapeSqlLikePattern,
  runQuery,
  type KyselyRepoContext,
} from "./shared.js";

function toProjectMessageRecord(
  row: Selectable<ProjectMessageTable>,
): ProjectMessageRecord {
  return {
    id: row.id as ProjectMessageId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    authorUserId: row.author_user_id as UserId,
    title: row.title,
    body: row.body,
    pinnedAt: row.pinned_at ?? null,
    pinnedByUserId: (row.pinned_by_user_id as UserId | null) ?? null,
    convertedTaskId: (row.converted_task_id as TaskPublicId | null) ?? null,
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? null,
  };
}

function toProjectMessageReplyRecord(
  row: Selectable<ProjectMessageReplyTable>,
): ProjectMessageReplyRecord {
  return {
    id: row.id as ProjectMessageReplyId,
    messageId: row.message_id as ProjectMessageId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    authorUserId: row.author_user_id as UserId,
    body: row.body,
    convertedTaskId: (row.converted_task_id as TaskPublicId | null) ?? null,
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? null,
  };
}

export function createProjectMessageRepositories(ctx: KyselyRepoContext): {
  projectMessages: ProjectMessageRepository;
} {
  const { executor, mapError, assertActive } = ctx;

  const projectMessages: ProjectMessageRepository = {
    async create(input) {
      const row = await runQuery(
        () =>
          executor
            .insertInto("project_messages")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              author_user_id: input.authorUserId,
              title: input.title,
              body: input.body,
              pinned_at: null,
              pinned_by_user_id: null,
              converted_task_id: null,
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
      return toProjectMessageRecord(row);
    },

    async findById(id) {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("project_messages")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toProjectMessageRecord(row) : null;
    },

    async listByProject(input) {
      // Allow MAX_PAGE_LIMIT + 1 so callers can fetch the lookahead sentinel row for pagination.
      const limit = Math.max(1, Math.min(input.limit, 101));
      const queryText = input.query?.trim().toLowerCase() ?? "";
      const rows = await runQuery(
        () => {
          let qb = executor
            .selectFrom("project_messages")
            .selectAll()
            .where("project_id", "=", input.projectId)
            .where("deleted_at", "is", null);

          if (input.pinnedOnly) {
            qb = qb.where("pinned_at", "is not", null);
          }

          if (queryText.length > 0) {
            const likePattern = escapeSqlLikePattern(queryText);
            qb = qb.where((eb) =>
              eb.or([
                sql<boolean>`lower(${sql.ref("title")}) like ${likePattern} escape '\\'`,
                sql<boolean>`lower(${sql.ref("body")}) like ${likePattern} escape '\\'`,
              ]),
            );
          }

          if (input.cursor) {
            const c = input.cursor;
            if (c.isPinned && c.pinnedAt !== null) {
              const pinnedAt = c.pinnedAt;
              qb = qb.where((eb) =>
                eb.or([
                  eb("pinned_at", "is", null),
                  eb.and([
                    eb("pinned_at", "is not", null),
                    eb.or([
                      eb("pinned_at", "<", pinnedAt),
                      eb.and([
                        eb("pinned_at", "=", pinnedAt),
                        eb.or([
                          eb("created_at", "<", c.createdAt),
                          eb.and([
                            eb("created_at", "=", c.createdAt),
                            eb("id", "<", c.id),
                          ]),
                        ]),
                      ]),
                    ]),
                  ]),
                ]),
              );
            } else {
              qb = qb.where((eb) =>
                eb.and([
                  eb("pinned_at", "is", null),
                  eb.or([
                    eb("created_at", "<", c.createdAt),
                    eb.and([
                      eb("created_at", "=", c.createdAt),
                      eb("id", "<", c.id),
                    ]),
                  ]),
                ]),
              );
            }
          }

          return qb
            .orderBy(sql`CASE WHEN pinned_at IS NOT NULL THEN 0 ELSE 1 END`, "asc")
            .orderBy("pinned_at", "desc")
            .orderBy("created_at", "desc")
            .orderBy("id", "desc")
            .limit(limit)
            .execute();
        },
        mapError,
        assertActive,
      );
      return rows.map(toProjectMessageRecord);
    },

    async update(input) {
      return runQuery(
        async () => {
          const existing = await executor
            .selectFrom("project_messages")
            .select(["id", "version", "deleted_at"])
            .where("id", "=", input.id)
            .executeTakeFirst();
          if (!existing || existing.deleted_at !== null) {
            return { ok: false as const, reason: "NOT_FOUND" as const };
          }
          if (Number(existing.version) !== input.expectedVersion) {
            return {
              ok: false as const,
              reason: "VERSION_CONFLICT" as const,
              currentVersion: Number(existing.version),
            };
          }
          const updated = await executor
            .updateTable("project_messages")
            .set({
              ...(input.title !== undefined ? { title: input.title } : {}),
              ...(input.body !== undefined ? { body: input.body } : {}),
              version: input.expectedVersion + 1,
              updated_at: input.updatedAt,
            })
            .where("id", "=", input.id)
            .where("deleted_at", "is", null)
            .where("version", "=", input.expectedVersion)
            .returningAll()
            .executeTakeFirst();
          if (!updated) {
            const latest = await executor
              .selectFrom("project_messages")
              .select(["version", "deleted_at"])
              .where("id", "=", input.id)
              .executeTakeFirst();
            if (!latest || latest.deleted_at !== null) {
              return { ok: false as const, reason: "NOT_FOUND" as const };
            }
            return {
              ok: false as const,
              reason: "VERSION_CONFLICT" as const,
              currentVersion: Number(latest.version),
            };
          }
          return { ok: true as const, record: toProjectMessageRecord(updated) };
        },
        mapError,
        assertActive,
      );
    },

    async setPinned(input) {
      return runQuery(
        async () => {
          const existing = await executor
            .selectFrom("project_messages")
            .select(["id", "version", "deleted_at"])
            .where("id", "=", input.id)
            .executeTakeFirst();
          if (!existing || existing.deleted_at !== null) {
            return { ok: false as const, reason: "NOT_FOUND" as const };
          }
          if (Number(existing.version) !== input.expectedVersion) {
            return {
              ok: false as const,
              reason: "VERSION_CONFLICT" as const,
              currentVersion: Number(existing.version),
            };
          }
          const updated = await executor
            .updateTable("project_messages")
            .set({
              pinned_at: input.pinnedAt,
              pinned_by_user_id: input.pinnedByUserId,
              version: input.expectedVersion + 1,
              updated_at: input.updatedAt,
            })
            .where("id", "=", input.id)
            .where("deleted_at", "is", null)
            .where("version", "=", input.expectedVersion)
            .returningAll()
            .executeTakeFirst();
          if (!updated) {
            const latest = await executor
              .selectFrom("project_messages")
              .select(["version", "deleted_at"])
              .where("id", "=", input.id)
              .executeTakeFirst();
            if (!latest || latest.deleted_at !== null) {
              return { ok: false as const, reason: "NOT_FOUND" as const };
            }
            return {
              ok: false as const,
              reason: "VERSION_CONFLICT" as const,
              currentVersion: Number(latest.version),
            };
          }
          return { ok: true as const, record: toProjectMessageRecord(updated) };
        },
        mapError,
        assertActive,
      );
    },

    async softDelete(input) {
      return runQuery(
        async () => {
          const existing = await executor
            .selectFrom("project_messages")
            .select(["id", "version", "deleted_at"])
            .where("id", "=", input.id)
            .executeTakeFirst();
          if (!existing || existing.deleted_at !== null) {
            return { ok: false as const, reason: "NOT_FOUND" as const };
          }
          if (Number(existing.version) !== input.expectedVersion) {
            return {
              ok: false as const,
              reason: "VERSION_CONFLICT" as const,
              currentVersion: Number(existing.version),
            };
          }
          const updated = await executor
            .updateTable("project_messages")
            .set({
              deleted_at: input.deletedAt,
              pinned_at: null,
              pinned_by_user_id: null,
              version: input.expectedVersion + 1,
              updated_at: input.deletedAt,
            })
            .where("id", "=", input.id)
            .where("deleted_at", "is", null)
            .where("version", "=", input.expectedVersion)
            .returningAll()
            .executeTakeFirst();
          if (!updated) {
            const latest = await executor
              .selectFrom("project_messages")
              .select(["version", "deleted_at"])
              .where("id", "=", input.id)
              .executeTakeFirst();
            if (!latest || latest.deleted_at !== null) {
              return { ok: false as const, reason: "NOT_FOUND" as const };
            }
            return {
              ok: false as const,
              reason: "VERSION_CONFLICT" as const,
              currentVersion: Number(latest.version),
            };
          }
          return { ok: true as const, record: toProjectMessageRecord(updated) };
        },
        mapError,
        assertActive,
      );
    },

    async setConvertedTaskId(input) {
      const updated = await runQuery(
        () => {
          let qb = executor
            .updateTable("project_messages")
            .set({
              converted_task_id: input.convertedTaskId,
              version: sql`version + 1`,
              updated_at: input.updatedAt,
            })
            .where("id", "=", input.id)
            .where("version", "=", input.expectedVersion)
            .where("deleted_at", "is", null);
          qb =
            input.expectedConvertedTaskId === null
              ? qb.where("converted_task_id", "is", null)
              : qb.where("converted_task_id", "=", input.expectedConvertedTaskId);
          return qb.returningAll().executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return updated ? toProjectMessageRecord(updated) : null;
    },

    async createReply(input) {
      const row = await runQuery(
        () =>
          executor
            .insertInto("project_message_replies")
            .values({
              id: input.id,
              message_id: input.messageId,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              author_user_id: input.authorUserId,
              body: input.body,
              converted_task_id: null,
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
      return toProjectMessageReplyRecord(row);
    },

    async findReplyById(id) {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("project_message_replies")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toProjectMessageReplyRecord(row) : null;
    },

    async listRepliesByMessage(messageId) {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("project_message_replies")
            .selectAll()
            .where("message_id", "=", messageId)
            .where("deleted_at", "is", null)
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toProjectMessageReplyRecord);
    },

    async listReplyStatsByMessageIds(messageIds) {
      const uniqueIds = Array.from(new Set(messageIds));
      if (uniqueIds.length === 0) return [];
      const stats: ProjectMessageReplyStatsRow[] = [];
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("project_message_replies")
              .select((eb) => [
                "message_id",
                eb.fn.count<number>("id").as("reply_count"),
                eb.fn.max("created_at").as("last_reply_at"),
              ])
              .where("message_id", "in", chunk)
              .where("deleted_at", "is", null)
              .groupBy("message_id")
              .execute(),
          mapError,
          assertActive,
        );
        for (const r of rows) {
          stats.push({
            messageId: r.message_id as ProjectMessageId,
            replyCount: Number(r.reply_count ?? 0),
            lastReplyAt: r.last_reply_at ?? null,
          });
        }
      }
      return stats;
    },

    async listParticipantUserIds(messageId) {
      const [msgRow, replyRows] = await Promise.all([
        runQuery(
          () =>
            executor
              .selectFrom("project_messages")
              .select("author_user_id")
              .where("id", "=", messageId)
              .executeTakeFirst(),
          mapError,
          assertActive,
        ),
        runQuery(
          () =>
            executor
              .selectFrom("project_message_replies")
              .select("author_user_id")
              .distinct()
              .where("message_id", "=", messageId)
              .where("deleted_at", "is", null)
              .execute(),
          mapError,
          assertActive,
        ),
      ]);
      const set = new Set<UserId>();
      if (msgRow?.author_user_id) set.add(msgRow.author_user_id as UserId);
      for (const r of replyRows) {
        if (r.author_user_id) set.add(r.author_user_id as UserId);
      }
      return Array.from(set);
    },

    async updateReply(input) {
      return runQuery(
        async () => {
          const existing = await executor
            .selectFrom("project_message_replies")
            .select(["id", "version", "deleted_at"])
            .where("id", "=", input.id)
            .executeTakeFirst();
          if (!existing || existing.deleted_at !== null) {
            return { ok: false as const, reason: "NOT_FOUND" as const };
          }
          if (Number(existing.version) !== input.expectedVersion) {
            return {
              ok: false as const,
              reason: "VERSION_CONFLICT" as const,
              currentVersion: Number(existing.version),
            };
          }
          const updated = await executor
            .updateTable("project_message_replies")
            .set({
              body: input.body,
              version: input.expectedVersion + 1,
              updated_at: input.updatedAt,
            })
            .where("id", "=", input.id)
            .where("deleted_at", "is", null)
            .where("version", "=", input.expectedVersion)
            .returningAll()
            .executeTakeFirst();
          if (!updated) {
            const latest = await executor
              .selectFrom("project_message_replies")
              .select(["version", "deleted_at"])
              .where("id", "=", input.id)
              .executeTakeFirst();
            if (!latest || latest.deleted_at !== null) {
              return { ok: false as const, reason: "NOT_FOUND" as const };
            }
            return {
              ok: false as const,
              reason: "VERSION_CONFLICT" as const,
              currentVersion: Number(latest.version),
            };
          }
          return { ok: true as const, record: toProjectMessageReplyRecord(updated) };
        },
        mapError,
        assertActive,
      );
    },

    async softDeleteReply(input) {
      return runQuery(
        async () => {
          const existing = await executor
            .selectFrom("project_message_replies")
            .select(["id", "version", "deleted_at"])
            .where("id", "=", input.id)
            .executeTakeFirst();
          if (!existing || existing.deleted_at !== null) {
            return { ok: false as const, reason: "NOT_FOUND" as const };
          }
          if (Number(existing.version) !== input.expectedVersion) {
            return {
              ok: false as const,
              reason: "VERSION_CONFLICT" as const,
              currentVersion: Number(existing.version),
            };
          }
          const updated = await executor
            .updateTable("project_message_replies")
            .set({
              deleted_at: input.deletedAt,
              version: input.expectedVersion + 1,
              updated_at: input.deletedAt,
            })
            .where("id", "=", input.id)
            .where("deleted_at", "is", null)
            .where("version", "=", input.expectedVersion)
            .returningAll()
            .executeTakeFirst();
          if (!updated) {
            const latest = await executor
              .selectFrom("project_message_replies")
              .select(["version", "deleted_at"])
              .where("id", "=", input.id)
              .executeTakeFirst();
            if (!latest || latest.deleted_at !== null) {
              return { ok: false as const, reason: "NOT_FOUND" as const };
            }
            return {
              ok: false as const,
              reason: "VERSION_CONFLICT" as const,
              currentVersion: Number(latest.version),
            };
          }
          return { ok: true as const, record: toProjectMessageReplyRecord(updated) };
        },
        mapError,
        assertActive,
      );
    },

    async setReplyConvertedTaskId(input) {
      const updated = await runQuery(
        () => {
          let qb = executor
            .updateTable("project_message_replies")
            .set({
              converted_task_id: input.convertedTaskId,
              version: sql`version + 1`,
              updated_at: input.updatedAt,
            })
            .where("id", "=", input.id)
            .where("version", "=", input.expectedVersion)
            .where("deleted_at", "is", null);
          qb =
            input.expectedConvertedTaskId === null
              ? qb.where("converted_task_id", "is", null)
              : qb.where("converted_task_id", "=", input.expectedConvertedTaskId);
          return qb.returningAll().executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return updated ? toProjectMessageReplyRecord(updated) : null;
    },

    async addMessageReaction(input) {
      const result = await runQuery(
        () =>
          executor
            .insertInto("project_message_reactions")
            .values({
              message_id: input.messageId,
              workspace_id: input.workspaceId,
              user_id: input.userId,
              emoji: input.emoji,
              created_at: input.createdAt,
            })
            .onConflict((oc) =>
              oc.columns(["message_id", "user_id", "emoji"]).doNothing(),
            )
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numInsertedOrUpdatedRows ?? 0) > 0;
    },

    async removeMessageReaction(input) {
      const result = await runQuery(
        () =>
          executor
            .deleteFrom("project_message_reactions")
            .where("message_id", "=", input.messageId)
            .where("user_id", "=", input.userId)
            .where("emoji", "=", input.emoji)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numDeletedRows ?? 0) > 0;
    },

    async listMessageReactionsByMessageIds(messageIds) {
      const uniqueIds = Array.from(new Set(messageIds));
      if (uniqueIds.length === 0) return [];
      const out: ProjectMessageReactionUserRow[] = [];
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("project_message_reactions as r")
              .innerJoin("users as u", "u.id", "r.user_id")
              .select([
                "r.message_id",
                "r.workspace_id",
                "r.user_id",
                "u.display_name",
                "r.emoji",
                "r.created_at",
              ])
              .where("r.message_id", "in", chunk)
              .orderBy("r.created_at", "asc")
              .orderBy("r.user_id", "asc")
              .execute(),
          mapError,
          assertActive,
        );
        for (const r of rows) {
          out.push({
            messageId: r.message_id as ProjectMessageId,
            workspaceId: r.workspace_id as WorkspaceId,
            userId: r.user_id as UserId,
            displayName: r.display_name,
            emoji: r.emoji as ReactionEmoji,
            createdAt: r.created_at,
          });
        }
      }
      return out;
    },

    async addReplyReaction(input) {
      const result = await runQuery(
        () =>
          executor
            .insertInto("project_message_reply_reactions")
            .values({
              reply_id: input.replyId,
              message_id: input.messageId,
              workspace_id: input.workspaceId,
              user_id: input.userId,
              emoji: input.emoji,
              created_at: input.createdAt,
            })
            .onConflict((oc) =>
              oc.columns(["reply_id", "user_id", "emoji"]).doNothing(),
            )
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numInsertedOrUpdatedRows ?? 0) > 0;
    },

    async removeReplyReaction(input) {
      const result = await runQuery(
        () =>
          executor
            .deleteFrom("project_message_reply_reactions")
            .where("reply_id", "=", input.replyId)
            .where("user_id", "=", input.userId)
            .where("emoji", "=", input.emoji)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numDeletedRows ?? 0) > 0;
    },

    async listReplyReactionsByMessageId(messageId) {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("project_message_reply_reactions as r")
            .innerJoin("users as u", "u.id", "r.user_id")
            .select([
              "r.reply_id",
              "r.message_id",
              "r.workspace_id",
              "r.user_id",
              "u.display_name",
              "r.emoji",
              "r.created_at",
            ])
            .where("r.message_id", "=", messageId)
            .orderBy("r.created_at", "asc")
            .orderBy("r.user_id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map((r) => ({
        replyId: r.reply_id as ProjectMessageReplyId,
        messageId: r.message_id as ProjectMessageId,
        workspaceId: r.workspace_id as WorkspaceId,
        userId: r.user_id as UserId,
        displayName: r.display_name,
        emoji: r.emoji as ReactionEmoji,
        createdAt: r.created_at,
      }));
    },
  };

  return { projectMessages };
}
