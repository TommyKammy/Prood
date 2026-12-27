import { createSystemIdGenerator, MAX_TASK_PROJECT_HOPS } from "@prood/application";
import { activeOperator, maintenanceActor } from "./maintenance.js";
import { createKyselyRepositories } from "./repositories.js";
import { OUTBOX_SCHEMA_VERSION, isValidEntityId, isValidIsoTimestamp } from "@prood/domain";
import { sql } from "kysely";
import type { KyselyBackedDatabaseClient, MigrationDefinition } from "./migrations.js";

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
  status_id: string | null;
  task_id: string | null;
  task_version: number | null;
}

/**
 * One snapshot, including soft-deleted tasks. Start at every explicitly owned
 * task and follow only inheriting children. A child has one parent, so a cycle
 * cannot be reached from a seed. Unreachable rows still surface via LEFT JOIN.
 * Do not join placements: a task can appear in multiple projects.
 */
function completionPreflightQuery(details: boolean, mapped: boolean) {
  const status = mapped ? `COALESCE((SELECT st.id FROM task_custom_field_values v
    JOIN project_statuses st ON st.field_id = v.field_id AND st.option_id = v.option_id
    WHERE v.task_id = t.id), t.status_id)` : "t.status_id";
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
           WHEN ${status} IS NOT NULL AND
             (s.id IS NULL OR s.project_id <> scope.project_id OR s.workspace_id <> t.workspace_id)
             THEN 'invalidStatus'
      END AS issue,
      ${details ? status : "NULL"} AS status_id,
      ${details ? "t.id" : "NULL"} AS task_id,
      ${details ? "t.version" : "NULL"} AS task_version
    FROM tasks t
    LEFT JOIN scope ON scope.id = t.id
    LEFT JOIN project_statuses s ON s.id = ${status}
    ORDER BY t.workspace_id, scope.project_id, deleted, task_id
  `);
}

type PreflightDatabase = Pick<KyselyBackedDatabaseClient, "driver" | "kysely">;

// Validate each timestamp with the domain parser without buffering the task table.
async function scanTasks(
  db: PreflightDatabase, details: boolean,
  visit: (row: CompletionPreflightRow) => void,
) {
  const latest = await db.kysely.selectFrom("prood_schema_migrations").select("version")
    .orderBy("version", "desc").executeTakeFirst();
  const query = completionPreflightQuery(details, Number(latest?.version) >= 68);
  if (db.driver === "sqlite") {
    const source = sql<CompletionPreflightRow>`(${query})`.as("preflight");
    for await (const row of db.kysely.selectFrom(source).selectAll().stream()) visit(row);
    return;
  }
  const tx = db.kysely;
  // Fail if a policy would filter the inventory. This grants no additional access.
  await sql`SET LOCAL row_security = off`.execute(tx);
  await sql`DECLARE completion_scan NO SCROLL CURSOR FOR ${query}`.execute(tx);
  for (;;) {
    const { rows } = await sql<CompletionPreflightRow>`FETCH FORWARD 2048 FROM completion_scan`.execute(tx);
    for (const row of rows) visit(row);
    if (rows.length < 2048) break;
  }
  await sql`CLOSE completion_scan`.execute(tx);
}

function counts() {
  return {
    total: 0, neither: 0, timestampOnly: 0, doneOnly: 0, both: 0,
    currentCompleted: 0, timestampCompleted: 0, subtasks: 0, reviewRequired: 0,
  };
}

export async function readCompletionPreflight(db: PreflightDatabase, details: boolean, schema?: string) {
  if (db.driver === "sqlite") return inventory(db, details);
  return db.kysely.transaction().execute(async tx => {
    await sql`SET TRANSACTION READ ONLY`.execute(tx);
    if (schema) await sql`SET LOCAL search_path TO ${sql.id(schema)}`.execute(tx);
    return inventory({ driver: db.driver, kysely: tx }, details);
  });
}

async function inventory(db: PreflightDatabase, details: boolean) {
  const totals = counts();
  const groups = new Map<string, {
    workspaceId: string; projectId: string | null; deleted: boolean;
    counts: ReturnType<typeof counts>;
  }>();
  const review: Array<{
    workspaceId: string; projectId: string | null; taskId: string; statusId: string | null; version: number;
    deleted: boolean; subtask: boolean; source: Source; issue: Issue;
  }> = [];
  await scanTasks(db, details, row => {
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
      review.push({ workspaceId, projectId, taskId: row.task_id, statusId: row.status_id, version: row.task_version, deleted,
        subtask: row.subtask === 1, source, issue });
    }
  });
  return { totals, groups: [...groups.values()], ...(details ? { review } : {}) };
}

// A one-time boundary is essential. After v67 a Done status without a timestamp
// is a legitimate open task and must never be backfilled, even after a restart.
async function lockInventory(db: PreflightDatabase) {
  if (db.driver === "postgres") {
    await sql`SET LOCAL row_security = off`.execute(db.kysely);
    await sql`LOCK TABLE tasks, projects, project_statuses IN SHARE ROW EXCLUSIVE MODE`.execute(db.kysely);
  }
}

export const independentCompletionMigration: MigrationDefinition = {
  version: 67,
  name: "0067_independent_task_completion",
  statements: [],
  async up({ db, driver }) {
    const connection = { driver, kysely: db };
    await lockInventory(connection);
    const { totals } = await inventory(connection, false);
    if (totals.reviewRequired > 0) {
      throw new Error("Completion migration blocked. Run admin completion-preflight --details on v66 before upgrading.");
    }
  },
};

/** Offline, operator-reviewed v66 repair. Does not dispatch task events or create recurring tasks. */
export async function backfillTaskCompletion(db: KyselyBackedDatabaseClient, plan: unknown, actorId: string) {
  const actor = maintenanceActor(actorId);
  const ids = createSystemIdGenerator();
  const action = "maintenance.completionBackfill";
  let reason = "EXECUTION_FAILED";
  try {
    return await db.kysely.transaction().execute(async tx => {
      if (!actor || !await activeOperator(tx, db.driver, actor)) {
        reason = "FORBIDDEN";
        throw new Error("Active instance administrator required");
      }
      reason = "INVALID_PLAN";
      if (!Array.isArray(plan) || !plan.length) throw new Error("Expected a nonempty review array");
      const byTask = new Map<string, Record<string, unknown>>();
      for (const item of plan) {
        if (!item || typeof item !== "object" || typeof item.taskId !== "string" || byTask.has(item.taskId) ||
            item.issue !== "missingCompletedAt" || !isValidIsoTimestamp(item.completedAt)) {
          throw new Error("Invalid completion review");
        }
        byTask.set(item.taskId, item);
      }
      reason = "EXECUTION_FAILED";
      const connection = { driver: db.driver, kysely: tx };
      await lockInventory(connection);
      const latest = await tx.selectFrom("prood_schema_migrations").select("version")
        .orderBy("version", "desc").limit(1).executeTakeFirst();
      reason = "WRONG_SCHEMA";
      if (latest?.version !== 66) throw new Error("Expected schema version 66");
      reason = "EXECUTION_FAILED";
      const { review = [] } = await inventory(connection, true);
      reason = "STALE_REVIEW";
      const repos = createKyselyRepositories(tx, error => { throw error; }, undefined, db.driver, { hasBusinessEvents: false, hasTaskActivity: false });
      if (review.length !== byTask.size) throw new Error("Incomplete review");
      for (const row of review) {
        const entry = byTask.get(row.taskId);
        if (row.issue !== "missingCompletedAt" || !entry || !row.statusId ||
            entry.workspaceId !== row.workspaceId || entry.projectId !== row.projectId ||
            entry.statusId !== row.statusId || entry.version !== row.version ||
            entry.source !== row.source || entry.deleted !== row.deleted || entry.subtask !== row.subtask ||
            typeof entry.completedAt !== "string") {
          throw new Error("Stale or inconsistent completion review");
        }
        if (!row.projectId || !isValidEntityId("prj", row.projectId) || !isValidEntityId("wks", row.workspaceId) ||
            !isValidEntityId("tsk", row.taskId)) throw new Error("Invalid review target");
        reason = "EXECUTION_FAILED";
        const result = await tx.updateTable("tasks")
          .set({ completed_at: entry.completedAt, version: row.version + 1 })
          .where("id", "=", row.taskId).where("version", "=", row.version)
          .where("status_id", "=", row.statusId).where("completed_at", "is", null)
          .executeTakeFirstOrThrow();
        if (result.numUpdatedRows !== 1n) throw new Error("Task changed during review");
        reason = "AUDIT_FAILED";
        await repos.outbox.append({
          id: ids.next("out"), eventId: ids.next("evt"), schemaVersion: OUTBOX_SCHEMA_VERSION,
          workspaceId: row.workspaceId, projectId: row.projectId, actorType: "user", actorUserId: actor,
          action, eventType: "maintenance.completionBackfill.succeeded", outcome: "succeeded",
          targetType: "task", targetId: row.taskId, channel: "system", reasonCode: null,
          payload: { taskId: row.taskId, projectId: row.projectId, previousVersion: row.version,
            version: row.version + 1, changedFields: ["completedAt"] },
          occurredAt: new Date().toISOString(),
        });
        reason = "STALE_REVIEW";
      }
      reason = "EXECUTION_FAILED";
      return { updated: review.length };
    });
  } catch (error) {
    await db.uow.run(async repos => {
      const user = actor && await repos.users.findById(actor);
      const taskIds = Array.isArray(plan) ? plan.flatMap(item =>
        typeof item?.taskId === "string" && isValidEntityId("tsk", item.taskId) ? [item.taskId] : []) : [];
      await repos.outbox.append({
        id: ids.next("out"), eventId: ids.next("evt"), schemaVersion: OUTBOX_SCHEMA_VERSION,
        workspaceId: null, projectId: null, actorUserId: user?.id ?? null, actorType: user ? "user" : "anonymous",
        action, eventType: "maintenance.completionBackfill.denied", outcome: "denied",
        targetType: "task", targetId: taskIds[0] ?? null, channel: "system", reasonCode: reason,
        payload: { taskIds, ...(!user && actor ? { principalId: actor } : {}) },
        occurredAt: new Date().toISOString(),
      });
    });
    throw error;
  }
}
