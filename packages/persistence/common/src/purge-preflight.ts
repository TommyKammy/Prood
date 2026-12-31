import { sql } from "kysely";
import type { KyselyBackedDatabaseClient } from "./migrations.js";

type Source = Pick<KyselyBackedDatabaseClient, "driver" | "kysely">;

// Inspect one consistent snapshot. Only aggregate counts leave the database.
// A hit is evidence of an unsanitized record, never authorization to delete it.
export async function readPurgePreflight(db: Source, schema?: string) {
  return db.kysely.transaction().execute(async tx => {
    if (db.driver === "postgres") {
      await sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`.execute(tx);
      if (schema) await sql`SET LOCAL search_path TO ${sql.id(schema)}`.execute(tx);
    }
    // Match structured fields only. Never search for a free-text marker in production data.
    const hasContent = db.driver === "postgres"
      ? sql.join(["title", "description", "body", "content", "comment", "text"].map(field =>
          sql`jsonb_path_exists(payload_json::jsonb, ${'$.**.' + field + ' ? (@ != null && @ != "")'}::jsonpath)`), sql` OR `)
      : sql`EXISTS (SELECT 1 FROM json_tree(payload_json) j
          WHERE j.key IN ('title','description','body','content','comment','text') AND j.value<>'')`;
    // Template, message conversion and bulk replies can target a different entity.
    const nestedTasks = db.driver === "postgres" ? sql`
      SELECT r.workspace_id, 'task', item->>'id'
      FROM idempotency_records r
      CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(r.response_json::jsonb)='object' THEN r.response_json::jsonb ELSE '{}'::jsonb END) AS fields(name, field)
      CROSS JOIN LATERAL jsonb_path_query(field, '$[*]') AS items(item)
      WHERE r.target_type IN ('task','project_message','bulk_task_operation')
        AND fields.name IN ('task','tasks','subtasks') AND substr(item->>'id',1,4)='tsk_'`
      : sql`
      SELECT r.workspace_id, 'task', child.value
      FROM idempotency_records r, json_tree(r.response_json) child
      WHERE r.target_type IN ('task','project_message','bulk_task_operation')
        AND child.key='id' AND substr(child.value,1,4)='tsk_'
        AND (child.path='$.task' OR child.path GLOB '$.tasks[[]*]' OR child.path GLOB '$.subtasks[[]*]')`;
    const result = await sql<{ kind: string; verdict: string; total: string | number }>`
      WITH audit AS (
        SELECT workspace_id, target_type, target_id, event_type, action, outcome FROM outbox_events
          WHERE event_type IN ('task.purged','note.purged')
        UNION
        SELECT workspace_id, target_type, target_id, event_type, action, outcome FROM retention_audit_archive
          WHERE event_type IN ('task.purged','note.purged')
      ), proof AS (
        SELECT DISTINCT workspace_id AS ws, target_type AS kind, target_id AS rid
        FROM audit WHERE outcome='succeeded' AND workspace_id IS NOT NULL
          AND target_id IS NOT NULL AND trim(target_id)<>''
          AND target_type IN ('task','note') AND event_type=target_type || '.purged'
          AND action=target_type || '.purge'
      ), links AS (
        SELECT workspace_id AS ws, owner_type AS kind, owner_id AS rid, id AS linked
          FROM attachments
        UNION ALL
        SELECT workspace_id, 'task', task_id, id FROM email_notifications WHERE task_id IS NOT NULL
      ), projections AS (
        SELECT workspace_id, target_type, target_id, payload_json FROM outbox_events
        UNION ALL SELECT workspace_id, target_type, target_id, payload_json FROM retention_audit_archive
        UNION ALL SELECT workspace_id, target_type, target_id, payload_json FROM realtime_events
          WHERE event_type IN ('task.purged','note.purged')
      ), residues AS (
        SELECT workspace_id AS ws, target_type AS kind, target_id AS rid FROM projections
          WHERE target_id IS NOT NULL AND (${hasContent})
        UNION ALL
        SELECT workspace_id AS ws, target_type AS kind, target_id AS rid FROM idempotency_records
          WHERE request_fingerprint<>'purged' OR response_json<>'{}'
        UNION ALL
        ${nestedTasks}
        UNION ALL
        SELECT o.workspace_id, CASE WHEN substr(b.subject_id,1,4)='tsk_' THEN 'task' ELSE 'note' END, b.subject_id
          FROM business_event_data b JOIN outbox_events o ON b.event_id=o.event_id
          WHERE substr(b.subject_id,1,4) IN ('tsk_', 'not_')
        UNION ALL
        SELECT o.workspace_id, o.target_type, o.target_id FROM business_event_data b
          JOIN outbox_events o ON b.event_id=o.event_id
        UNION ALL
        SELECT r.workspace_id, r.target_type, r.target_id FROM realtime_events r
          LEFT JOIN outbox_events o ON r.event_id=o.event_id AND r.workspace_id=o.workspace_id
          WHERE r.event_type NOT IN ('task.purged','note.purged')
            AND r.payload_json<>'{}' AND r.payload_json<>COALESCE(o.payload_json,'{}')
        UNION ALL
        SELECT workspace_id, owner_type, owner_id FROM attachments
          WHERE filename<>'deleted' OR upload_status<>'deleting'
        UNION ALL
        SELECT workspace_id, 'task', task_id FROM email_notifications
          WHERE payload_json<>'{}' OR last_error IS NOT NULL
        UNION ALL
        SELECT workspace_id, source_type, source_id FROM ai_proposals WHERE source_type IN ('task','note')
        UNION ALL
        SELECT workspace_id, 'note', saved_note_id FROM ai_proposals WHERE saved_note_id IS NOT NULL
      ), hits AS (
        SELECT ws, kind, rid FROM residues WHERE kind IN ('task','note') AND rid IS NOT NULL AND rid<>'purged'
        UNION
        SELECT l.ws, l.kind, l.rid FROM links l JOIN residues r ON r.ws=l.ws AND r.rid=l.linked
      ), candidates AS (
        SELECT ws, kind, rid FROM proof UNION SELECT ws, kind, rid FROM hits
      ), classified AS (
        SELECT c.kind, CASE
          WHEN p.rid IS NULL OR t.id IS NOT NULL OR n.id IS NOT NULL THEN 'unverified'
          WHEN h.rid IS NOT NULL THEN 'residual'
          ELSE 'noDirectHit' END AS verdict
        FROM candidates c
        LEFT JOIN proof p ON p.ws=c.ws AND p.kind=c.kind AND p.rid=c.rid
        LEFT JOIN hits h ON h.ws=c.ws AND h.kind=c.kind AND h.rid=c.rid
        LEFT JOIN tasks t ON c.kind='task' AND t.id=c.rid
        LEFT JOIN notes n ON c.kind='note' AND n.id=c.rid
        WHERE p.rid IS NOT NULL OR c.ws IS NULL OR
          (c.kind='task' AND (t.id IS NULL OR t.workspace_id<>c.ws)) OR
          (c.kind='note' AND (n.id IS NULL OR n.workspace_id<>c.ws))
      )
      SELECT kind, verdict, count(*) AS total FROM classified GROUP BY kind, verdict
    `.execute(tx);
    const counts = () => ({ residual: 0, noDirectHit: 0, unverified: 0 });
    const report = { task: counts(), note: counts(), historicalCoverage: "partial" as const };
    for (const { kind, verdict, total } of result.rows) {
      if ((kind !== "task" && kind !== "note") ||
          (verdict !== "residual" && verdict !== "noDirectHit" && verdict !== "unverified"))
        throw new Error("Invalid purge classification");
      report[kind][verdict] = Number(total);
    }
    return report;
  });
}
