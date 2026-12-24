import { MAX_TASK_PROJECT_HOPS } from "@prood/application";
import { isValidIsoTimestamp } from "@prood/domain";
import { sql } from "kysely";
import type { KyselyBackedDatabaseClient } from "./migrations.js";

type Source = "neither" | "timestampOnly" | "doneOnly" | "both";
type Issue = "unresolvedProject" | "invalidStatus" | "missingCompletedAt" | "invalidCompletedAt";

interface CompletionPreflightRow {
  workspace_id: string;
  project_id: string | null;
  deleted: number;
  subtask: number;
  completed_at: string | null;
  done: number;
  issue: Issue | null;
  task_id: string | null;
  task_version: number | null;
}

/**
 * One snapshot, including soft-deleted tasks. Start at every explicitly owned
 * task and follow only inheriting children. A child has one parent, so a cycle
 * cannot be reached from a seed. Unreachable rows still surface via LEFT JOIN.
 * Do not join placements: a task can appear in multiple projects.
 */
function completionPreflightQuery(details: boolean) {
  return sql.raw<CompletionPreflightRow>(`
    WITH RECURSIVE scope(id, workspace_id, project_id, depth, deleted) AS (
      SELECT t.id, t.workspace_id, p.id, 0,
             CASE WHEN t.deleted_at IS NOT NULL OR p.deleted_at IS NOT NULL THEN 1 ELSE 0 END
      FROM tasks t JOIN projects p ON p.id = t.project_id AND p.workspace_id = t.workspace_id
      UNION ALL
      SELECT c.id, c.workspace_id, parent.project_id, parent.depth + 1,
             CASE WHEN c.deleted_at IS NOT NULL THEN 1 ELSE parent.deleted END
      FROM tasks c JOIN scope parent ON c.parent_task_id = parent.id
        AND c.workspace_id = parent.workspace_id
      WHERE c.project_id IS NULL AND parent.depth + 1 < ${MAX_TASK_PROJECT_HOPS}
    )
    SELECT t.workspace_id, scope.project_id, t.completed_at,
      CASE WHEN t.deleted_at IS NOT NULL OR scope.deleted = 1 THEN 1 ELSE 0 END AS deleted,
      CASE WHEN t.parent_task_id IS NULL THEN 0 ELSE 1 END AS subtask,
      CASE WHEN s.category = 'done' THEN 1 ELSE 0 END AS done,
      CASE WHEN scope.id IS NULL THEN 'unresolvedProject'
           WHEN t.status_id IS NOT NULL AND
             (s.id IS NULL OR s.project_id <> scope.project_id OR s.workspace_id <> t.workspace_id)
             THEN 'invalidStatus'
      END AS issue,
      ${details ? "t.id" : "NULL"} AS task_id,
      ${details ? "t.version" : "NULL"} AS task_version
    FROM tasks t
    LEFT JOIN scope ON scope.id = t.id
    LEFT JOIN project_statuses s ON s.id = t.status_id
    ORDER BY t.workspace_id, scope.project_id, deleted, task_id
  `);
}

type PreflightDatabase = Pick<KyselyBackedDatabaseClient, "driver" | "kysely">;

// Validate each timestamp with the domain parser without buffering the task table.
async function scanTasks(
  db: PreflightDatabase, details: boolean, schema: string | undefined,
  visit: (row: CompletionPreflightRow) => void,
) {
  const query = completionPreflightQuery(details);
  if (db.driver === "sqlite") {
    const source = sql<CompletionPreflightRow>`(${query})`.as("preflight");
    for await (const row of db.kysely.selectFrom(source).selectAll().stream()) visit(row);
    return;
  }
  await db.kysely.transaction().execute(async tx => {
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    // Fail if a policy would filter the inventory. This grants no additional access.
    await sql`SET LOCAL row_security = off`.execute(tx);
    if (schema) await sql`SET LOCAL search_path TO ${sql.id(schema)}`.execute(tx);
    await sql`DECLARE completion_scan NO SCROLL CURSOR FOR ${query}`.execute(tx);
    for (;;) {
      const { rows } = await sql<CompletionPreflightRow>`FETCH FORWARD 2048 FROM completion_scan`.execute(tx);
      for (const row of rows) visit(row);
      if (rows.length < 2048) break;
    }
  });
}

function counts() {
  return {
    total: 0, neither: 0, timestampOnly: 0, doneOnly: 0, both: 0,
    currentCompleted: 0, timestampCompleted: 0, subtasks: 0, reviewRequired: 0,
  };
}

export async function readCompletionPreflight(db: PreflightDatabase, details: boolean, schema?: string) {
  const totals = counts();
  const groups = new Map<string, {
    workspaceId: string; projectId: string | null; deleted: boolean;
    counts: ReturnType<typeof counts>;
  }>();
  const review: Array<{
    workspaceId: string; projectId: string | null; taskId: string; version: number;
    deleted: boolean; subtask: boolean; source: Source; issue: Issue;
  }> = [];
  await scanTasks(db, details, schema, row => {
    const workspaceId = row.workspace_id;
    const projectId = row.project_id;
    const deleted = row.deleted === 1;
    const key = JSON.stringify([workspaceId, projectId, deleted]);
    let group = groups.get(key);
    if (!group) {
      group = { workspaceId, projectId, deleted, counts: counts() };
      groups.set(key, group);
    }
    // Legacy SQL counts every non-NULL value, including malformed timestamps.
    const dated = row.completed_at !== null;
    const source: Source = dated ? (row.done ? "both" : "timestampOnly") : (row.done ? "doneOnly" : "neither");
    let issue = row.issue;
    if (!issue && row.completed_at !== null && !isValidIsoTimestamp(row.completed_at)) issue = "invalidCompletedAt";
    if (!issue && source === "doneOnly") issue = "missingCompletedAt";
    for (const c of [totals, group.counts]) {
      c.total++;
      c[source]++;
      if (source !== "neither") c.currentCompleted++;
      if (dated) c.timestampCompleted++;
      if (row.subtask) c.subtasks++;
      if (issue) c.reviewRequired++;
    }
    if (details && issue) {
      if (!row.task_id || row.task_version === null) throw new Error("Incomplete task identity");
      review.push({ workspaceId, projectId, taskId: row.task_id, version: row.task_version, deleted,
        subtask: row.subtask === 1, source, issue });
    }
  });
  return { totals, groups: [...groups.values()], ...(details ? { review } : {}) };
}
