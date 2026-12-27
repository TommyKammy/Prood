import type { RetentionRepository, RetentionPreview, RetentionCutoffs } from "@prood/application";
import { sql, type RawBuilder } from "kysely";
import { runQuery, type KyselyRepoContext } from "./shared.js";

export function aged(column: RawBuilder<unknown>, c: RetentionCutoffs) {
  return sql`(${column} <= ${c.fiveYears} OR ${column} BETWEEN ${c.leapStart} AND ${c.leapEnd})`;
}

export function retentionRepository(ctx: KyselyRepoContext): RetentionRepository {
  const { executor, mapError, assertActive } = ctx;
  return {
    async preview(c) {
      // Only count roots. Never materialize titles, response bodies or identifiers.
      const result = await runQuery(() => sql<RetentionPreview>`
        WITH expired AS (
          SELECT workspace_id, id FROM projects
          WHERE deleted_at IS NULL AND ${aged(sql`archived_at`, c)}
        )
        SELECT
          (SELECT count(*) FROM expired) AS projects,
          (SELECT count(*) FROM portfolios WHERE deleted_at IS NULL
            AND ${aged(sql`archived_at`, c)}) AS portfolios,
          (SELECT count(*) FROM tasks t JOIN expired p
            ON p.id=t.project_id AND p.workspace_id=t.workspace_id
            WHERE t.deleted_at IS NULL AND NOT EXISTS (
              SELECT 1 FROM task_project_placements a
              WHERE a.task_id=t.id AND NOT EXISTS (
                SELECT 1 FROM expired e WHERE e.id=a.project_id AND e.workspace_id=t.workspace_id
              )
            )) AS tasks,
          (SELECT count(*) FROM notes n JOIN expired p
            ON p.id=n.project_id AND p.workspace_id=n.workspace_id WHERE n.deleted_at IS NULL) AS notes,
          (SELECT count(*) FROM tasks WHERE deleted_at <= ${c.month}) AS "trashTasks",
          (SELECT count(*) FROM notes WHERE deleted_at <= ${c.month}) AS "trashNotes",
          (SELECT count(*) FROM inbox_items WHERE read_at <= ${c.month}
            OR created_at <= ${c.unread}) AS inbox,
          (SELECT count(*) FROM user_recent_items WHERE last_opened_at <= ${c.month}) AS recent,
          (SELECT count(*) FROM timeline_cursors WHERE expires_at <= ${c.at}) AS cursors,
          (SELECT count(*) FROM idempotency_records WHERE created_at <= ${c.month}) AS responses,
          (SELECT count(*) FROM users WHERE disabled_at <= ${c.month}) AS "disabledUsers",
          (SELECT count(*) FROM automation_deliveries WHERE dispatch_uncertain=1
            AND run_id IS NULL AND created_at <= ${c.warn}) AS "unknownDay",
          (SELECT count(*) FROM automation_deliveries WHERE dispatch_uncertain=1
            AND run_id IS NULL AND created_at <= ${c.escalate}) AS "unknownWeek"
      `.execute(executor), mapError, assertActive);
      const row = result.rows[0]!;
      for (const key of Object.keys(row) as (keyof RetentionPreview)[]) row[key] = Number(row[key]);
      return row;
    },
  };
}
