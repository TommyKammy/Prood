import type { RetentionRepository, RetentionPreview, RetentionCutoffs } from "@prood/application";
import { sql, type RawBuilder } from "kysely";
import { collectReplayReceipts } from "../replay-policy.js";
import { runQuery, type KyselyRepoContext } from "./shared.js";

export function aged(column: RawBuilder<unknown>, c: RetentionCutoffs) {
  return sql`(${column} <= ${c.fiveYears} OR COALESCE(${column} BETWEEN ${c.leapStart} AND ${c.leapEnd}, FALSE))`;
}

// Only projected audit fields, never the business snapshot or transport errors.
const archiveColumns = sql`event_id, schema_version, workspace_id, project_id, event_type,
  action, outcome, actor_user_id, actor_type, channel, target_type, target_id,
  reason_code, payload_json, occurred_at`;

export async function archiveAudit(ctx: KyselyRepoContext, filter: RawBuilder<unknown>) {
  await runQuery(() => sql`
    INSERT INTO retention_audit_archive (${archiveColumns})
    SELECT ${archiveColumns} FROM outbox_events o WHERE ${filter}
    ON CONFLICT(event_id) DO NOTHING
  `.execute(ctx.executor), ctx.mapError, ctx.assertActive);
}

export function retentionRepository(ctx: KyselyRepoContext): RetentionRepository {
  const { executor, mapError, assertActive } = ctx;
  return {
    async collectReplayReceipts() {
      await runQuery(() => collectReplayReceipts(executor, ctx.driver), mapError, assertActive);
    },
    async progress() {
      const result = await runQuery(() => sql<{last_success: string; last_preview: string; counts_json: string}>`
        SELECT last_success, last_preview, counts_json FROM retention_progress WHERE singleton=1
      `.execute(executor), mapError, assertActive);
      const row = result.rows[0];
      return row ? {
        lastSuccess: row.last_success, lastPreview: row.last_preview,
        counts: JSON.parse(row.counts_json) as RetentionPreview,
      } : null;
    },

    async checkpoint(c) {
      // Backfill pending and failed deliveries too, without claiming dispatch success.
      await archiveAudit(ctx, sql`NOT ${aged(sql`o.occurred_at`, c)}
        AND NOT EXISTS (SELECT 1 FROM retention_audit_archive a WHERE a.event_id=o.event_id)
        ORDER BY o.occurred_at, o.event_id LIMIT 500`);
      const prev = await this.progress();
      const refresh = !prev || Date.parse(c.at) - Date.parse(prev.lastPreview) >= 3600000;
      const counts = refresh ? await this.preview(c) : prev.counts;
      const sampled = refresh ? c.at : prev.lastPreview;
      await runQuery(() => sql`
        INSERT INTO retention_progress (singleton,last_success,last_preview,counts_json)
        VALUES (1,${c.at},${sampled},${JSON.stringify(counts)})
        ON CONFLICT(singleton) DO UPDATE SET last_success=excluded.last_success,
          last_preview=excluded.last_preview, counts_json=excluded.counts_json
        WHERE retention_progress.last_success < excluded.last_success
      `.execute(executor), mapError, assertActive);
    },

    async collectTransient(c, introducedAt) {
      if (!Number.isFinite(Date.parse(introducedAt)) || Date.parse(introducedAt) > Date.parse(c.month)) return;
      // Recheck the predicates at delete time. No project, trash or replay data here.
      const inbox = sql`(read_at <= ${c.month} OR created_at <= ${c.unread})`;
      await runQuery(() => sql`DELETE FROM inbox_items WHERE ${inbox}
        AND id IN (SELECT id FROM inbox_items WHERE ${inbox} ORDER BY created_at,id LIMIT 500)
      `.execute(executor), mapError, assertActive);
      await runQuery(() => sql`DELETE FROM user_recent_items WHERE last_opened_at <= ${c.month}
        AND (workspace_id,user_id,target_type,target_id) IN (
          SELECT workspace_id,user_id,target_type,target_id FROM user_recent_items
          WHERE last_opened_at <= ${c.month} ORDER BY last_opened_at LIMIT 500)
      `.execute(executor), mapError, assertActive);
      await runQuery(() => sql`DELETE FROM timeline_cursors WHERE expires_at <= ${c.at}
        AND token IN (SELECT token FROM timeline_cursors WHERE expires_at <= ${c.at}
          ORDER BY expires_at LIMIT 500)
      `.execute(executor), mapError, assertActive);
      // This standalone store is itself the local audit archive. A refusal
      // bucket remains in scope until its last event reaches five years.
      await runQuery(() => sql`DELETE FROM worker_audit WHERE ${aged(sql`last_at`, c)} AND id IN (
        SELECT id FROM worker_audit WHERE ${aged(sql`last_at`, c)} ORDER BY last_at,id LIMIT 500)
      `.execute(executor), mapError, assertActive);
      await runQuery(() => sql`DELETE FROM retention_audit_archive WHERE event_id IN (
        SELECT event_id FROM retention_audit_archive WHERE ${aged(sql`occurred_at`, c)}
        ORDER BY occurred_at LIMIT 500)
      `.execute(executor), mapError, assertActive);
    },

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
          ((SELECT count(*) FROM timeline_cursors WHERE expires_at <= ${c.warn})
            + (SELECT count(*) FROM user_recent_items WHERE last_opened_at <= ${c.overdueMonth})
            + (SELECT count(*) FROM inbox_items WHERE read_at <= ${c.overdueMonth}
              OR created_at <= ${c.overdueUnread})) AS "overdueTransient",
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
