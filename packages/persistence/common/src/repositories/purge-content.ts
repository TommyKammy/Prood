import { sql, type RawBuilder } from "kysely";
import { runQuery, type KyselyRepoContext } from "./shared.js";

// Capture links before ON DELETE CASCADE / SET NULL severs them. The returned
// operation runs only after the guarded root DELETE succeeds, in the same UoW.
export async function prepareContentPurge(
  ctx: KyselyRepoContext, kind: "task" | "note", ids: readonly string[], effectiveProjectId?: string,
) {
  if (!ids.length || ctx.schemaCapabilities?.hasBusinessEvents === false) return async () => {};
  const { driver, executor, mapError, assertActive } = ctx;
  const execute = <T>(statement: RawBuilder<T>) =>
    runQuery(() => statement.execute(executor), mapError, assertActive);
  // A single bind per set also supports subtrees larger than SQLite's parameter limit.
  const members = (values: readonly string[]) => driver === "postgres"
    ? sql`SELECT jsonb_array_elements_text(${JSON.stringify(values)}::jsonb) AS value`
    : sql`SELECT value FROM json_each(${JSON.stringify(values)})`;
  const roots = members(ids);
  const table = kind === "task" ? sql`tasks` : sql`notes`;
  const locked = await execute(sql<{id:string; workspace_id:string; project_id:string|null}>`
    SELECT id, workspace_id, project_id FROM ${table} WHERE id IN (${roots})
    ORDER BY id ${driver === "postgres" ? sql`FOR UPDATE` : sql``}
  `);
  if (!locked.rows.length) return async () => {};
  const workspace = locked.rows[0]!.workspace_id;
  if (locked.rows.length !== ids.length || locked.rows.some(r => r.workspace_id !== workspace)) {
    throw new Error("Purge scope changed");
  }
  // A child attached between enumeration and locking must not cascade without
  // its links being collected. A concurrent reparent out is checked below.
  if (kind === "task") {
    const omitted = await execute(sql`SELECT 1 FROM tasks
      WHERE parent_task_id IN (${roots}) AND id NOT IN (${roots}) LIMIT 1`);
    if (omitted.rows.length) throw new Error("Purge scope changed");
  }
  const refs = await execute(sql<{id:string}>`
    SELECT id FROM attachments WHERE workspace_id=${workspace} AND owner_type=${kind} AND owner_id IN (${roots})
    UNION ALL SELECT id FROM ai_proposals WHERE workspace_id=${workspace} AND (source_id IN (${roots}) OR saved_note_id IN (${roots}))
    UNION ALL SELECT id FROM task_comments WHERE task_id IN (${roots})
    UNION ALL SELECT id FROM task_approvals WHERE task_id IN (${roots})
    UNION ALL SELECT id FROM approval_operations WHERE task_id IN (${roots})
    UNION ALL SELECT id FROM email_notifications WHERE task_id IN (${roots})
    UNION ALL SELECT id FROM inbox_items WHERE task_id IN (${roots})
  `);
  const related = members([...ids, ...refs.rows.map(r => r.id)]);
  const projects = new Set(locked.rows.flatMap(r => r.project_id ? [r.project_id] : []));
  if (kind === "task") {
    // A purged subtask can inherit its only project from a surviving ancestor.
    if (effectiveProjectId) projects.add(effectiveProjectId);
    const placements = await execute(sql<{project_id:string}>`
      SELECT DISTINCT project_id FROM task_project_placements WHERE task_id IN (${roots})
    `);
    for (const row of placements.rows) projects.add(row.project_id);
  }

  return async () => {
    const survivor = await execute(sql`SELECT 1 FROM ${table} WHERE id IN (${roots}) LIMIT 1`);
    if (survivor.rows.length) throw new Error("Purge scope changed");
    // Request fingerprints can be canonical JSON with the original body. A
    // non-JSON sentinel keeps the unique key occupied and forces a conflict.
    // Message conversion targets the message; applying a template targets
    // the parent even when a single saved subtask is later purged.
    // Bulk edits target the operation ID. Match each saved DTO by ID, not
    // by a substring in user-authored content or by the operation's project.
    const arrayKey = sql`CASE WHEN target_type='bulk_task_operation' THEN 'tasks' ELSE 'subtasks' END`;
    const items = sql`response_json::jsonb -> (${arrayKey})`;
    const nested = driver === "postgres"
      ? sql`(response_json::jsonb #>> '{task,id}') IN (${roots}) OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${items})='array'
            THEN ${items} ELSE '[]'::jsonb END) child
          WHERE child->>'id' IN (${roots}))`
      : sql`json_extract(response_json,'$.task.id') IN (${roots}) OR EXISTS (
          SELECT 1 FROM json_each(response_json, '$.' || (${arrayKey})) child
          WHERE child.type='object' AND json_extract(child.value,'$.id') IN (${roots}))`;
    await execute(sql`UPDATE idempotency_records SET request_fingerprint='purged', response_json='{}'
      WHERE workspace_id=${workspace} AND (target_id IN (${related})
        OR (target_type IN ('task','project_message','bulk_task_operation') AND (${nested})))`);
    await execute(sql`UPDATE attachments SET filename='deleted'
      WHERE workspace_id=${workspace} AND owner_type=${kind} AND owner_id IN (${roots})`);
    // Some events target a project or a batch. Only follow typed identity
    // fields, never a coincidence in a title, comment or document body.
    const references = (json: RawBuilder<unknown>) => driver === "postgres"
      ? sql`EXISTS (SELECT 1 FROM jsonb_each(CASE WHEN jsonb_typeof(${json}::jsonb)='object' THEN ${json}::jsonb ELSE '{}'::jsonb END) f
          CROSS JOIN LATERAL jsonb_array_elements_text(
            CASE WHEN jsonb_typeof(f.value)='array' THEN f.value ELSE jsonb_build_array(f.value) END
          ) AS v(id) WHERE f.key IN ('taskId','noteId','sourceTaskIds','sourceNoteIds','taskIds','deletedDescendantIds','targetIds','commentId','attachmentId','approvalId','ownerId')
          AND v.id IN (${related}))`
      : sql`EXISTS (SELECT 1 FROM json_each(${json}) f
          JOIN json_each(CASE WHEN f.type='array' THEN f.value ELSE json_array(f.value) END) v
          WHERE f.key IN ('taskId','noteId','sourceTaskIds','sourceNoteIds','taskIds','deletedDescendantIds','targetIds','commentId','attachmentId','approvalId','ownerId')
          AND v.value IN (${related}))`;
    const cites = driver === "postgres"
      ? sql`EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(content_json::jsonb->'citations')='array'
          THEN content_json::jsonb->'citations' ELSE '[]'::jsonb END) citation
          WHERE citation->>'id' IN (${roots}))`
      : sql`EXISTS (SELECT 1 FROM json_each(content_json,'$.citations') citation
          WHERE citation.type='object' AND json_extract(citation.value,'$.id') IN (${roots}))`;
    await execute(sql`DELETE FROM ai_proposals WHERE workspace_id=${workspace} AND
      (source_id IN (${roots}) OR id IN (${related}) OR ${references(sql`content_json`)} OR ${cites})`);
    await execute(sql`DELETE FROM user_recent_items WHERE workspace_id=${workspace} AND target_id IN (${related})`);
    if (kind === "task") {
      await execute(sql`UPDATE email_notifications SET payload_json='{}', last_error=NULL
        WHERE workspace_id=${workspace} AND id IN (${related})`);
      await execute(sql`DELETE FROM user_favorites WHERE workspace_id=${workspace}
        AND target_type='task' AND target_id IN (${roots})`);
      await execute(sql`DELETE FROM timeline_task_events WHERE workspace_id=${workspace} AND task_id IN (${roots})`);
      // CSV rows do not carry stable task IDs. Revoke affected project downloads.
      if (projects.size) await execute(sql`DELETE FROM csv_export_jobs
        WHERE workspace_id=${workspace} AND project_id IN (${members([...projects])})`);
    }
    if (ctx.schemaCapabilities?.hasTaskActivity !== false) {
      // A bulk event may still belong to other tasks. Keep only its routing
      // metadata for those tasks, never the original shared changes.
      const affected = sql`a.workspace_id=${workspace}
        AND (a.target_id IN (${related}) OR a.task_id IN (${roots}) OR ${references(sql`a.payload_json`)})`;
      const remaining = sql`FROM timeline_task_events t
        WHERE t.workspace_id=a.workspace_id AND t.event_id=a.event_id`;
      const minimal = driver === "postgres"
        ? sql`json_build_object('taskIds',json_agg(t.task_id ORDER BY t.task_id))::text`
        : sql`json_object('taskIds',json_group_array(t.task_id))`;
      await execute(sql`UPDATE task_activity_events AS a
        SET task_id=NULL, target_id=NULL, payload_json=(SELECT ${minimal} ${remaining})
        WHERE ${affected} AND EXISTS (SELECT 1 ${remaining})`);
      await execute(sql`DELETE FROM task_activity_events AS a
        WHERE ${affected} AND NOT EXISTS (SELECT 1 ${remaining})`);
    }
    await execute(sql`DELETE FROM business_event_data WHERE event_id IN (
      SELECT o.event_id FROM outbox_events o JOIN business_event_data b ON b.event_id=o.event_id
      WHERE o.workspace_id=${workspace} AND (o.target_id IN (${related})
        OR b.subject_id IN (${roots}) OR ${references(sql`b.snapshot_json`)}))`);
    // Preserve SSE sequence numbers and the audit projection needed for routing.
    await execute(sql`UPDATE realtime_events SET payload_json=COALESCE((
      SELECT o.payload_json FROM outbox_events o WHERE o.event_id=realtime_events.event_id
        AND o.workspace_id=realtime_events.workspace_id), '{}')
      WHERE workspace_id=${workspace} AND (target_id IN (${related})
        OR ${references(sql`realtime_events.payload_json`)})`);
  };
}
