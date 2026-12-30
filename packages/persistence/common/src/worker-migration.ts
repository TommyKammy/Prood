import { isValidEntityId } from "@prood/domain";
import type { MigrationDefinition } from "./migrations.js";

export const workerMigration: MigrationDefinition = {
  version: 82,
  name: "0082_ai_workers",
  statements: [
    `CREATE TABLE ai_workers (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      display_name TEXT NOT NULL,
      owner_id TEXT NOT NULL REFERENCES users(id),
      backup_owner_id TEXT REFERENCES users(id),
      status TEXT NOT NULL CHECK(status IN ('active','suspended')),
      expires_at TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK(generation >= 0),
      version INTEGER NOT NULL CHECK(version > 0),
      CHECK(owner_id <> backup_owner_id)
    )`,
    "CREATE INDEX workers_workspace ON ai_workers(workspace_id,id)",
    `CREATE TABLE worker_duties (
      id TEXT PRIMARY KEY,
      worker_id TEXT NOT NULL REFERENCES ai_workers(id) ON DELETE CASCADE,
      name TEXT NOT NULL, origins_json TEXT NOT NULL
    )`,
    "CREATE INDEX duties_worker ON worker_duties(worker_id,id)",
    `CREATE TABLE worker_grants (
      duty_id TEXT NOT NULL REFERENCES worker_duties(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      operation TEXT NOT NULL, PRIMARY KEY(duty_id,project_id,operation)
    )`,
    `CREATE TABLE worker_credentials (
      digest TEXT PRIMARY KEY, duty_id TEXT NOT NULL REFERENCES worker_duties(id) ON DELETE CASCADE,
      valid_until TEXT
    )`,
    "CREATE UNIQUE INDEX worker_current_credential ON worker_credentials(duty_id) WHERE valid_until IS NULL",
    "CREATE INDEX worker_duty_credentials ON worker_credentials(duty_id)",
    `CREATE TABLE worker_tokens (
      digest TEXT PRIMARY KEY, credential_digest TEXT NOT NULL REFERENCES worker_credentials(digest) ON DELETE CASCADE,
      audience TEXT NOT NULL, expires_at TEXT NOT NULL
    )`,
    "CREATE INDEX worker_token_lifetime ON worker_tokens(credential_digest,expires_at)",
    "CREATE TABLE worker_limits (bucket TEXT PRIMARY KEY, period TEXT NOT NULL, attempts INTEGER NOT NULL)",
    `CREATE TABLE worker_assignments (
      id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      duty_id TEXT NOT NULL REFERENCES worker_duties(id) ON DELETE CASCADE,
      state TEXT NOT NULL CHECK(state IN ('pending','working','waiting','review','returned','closed')),
      claim_id TEXT, expires_at TEXT, reason TEXT, version INTEGER NOT NULL CHECK(version > 0)
    )`,
    "CREATE UNIQUE INDEX worker_current_assignment ON worker_assignments(task_id) WHERE state NOT IN ('returned','closed')",
    "CREATE INDEX worker_duty_assignments ON worker_assignments(duty_id,state,id)",
    `CREATE TABLE worker_audit (
      id TEXT PRIMARY KEY, occurred_at TEXT NOT NULL, last_at TEXT NOT NULL, attempts INTEGER NOT NULL, worker_id TEXT, duty_id TEXT,
      owner_id TEXT, run_id TEXT, traceparent TEXT, operation TEXT NOT NULL, details_json TEXT NOT NULL
    )`,
    "CREATE INDEX worker_audit_time ON worker_audit(worker_id,occurred_at)",
  ],
};

export function workerJobMigration(pg: boolean): MigrationDefinition {
  function trigger(name: string, target: string, condition: string, body: string) {
    const statement = `CREATE TRIGGER ${name} AFTER UPDATE OF ${target} FOR EACH ROW WHEN (${condition})`;
    return pg
      ? [
          `CREATE FUNCTION ${name}_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} RETURN NEW; END; $$`,
          `${statement} EXECUTE FUNCTION ${name}_fn()`,
        ]
      : [`${statement} BEGIN ${body} END`];
  }
  const end = "claim_id = NULL, expires_at = NULL, review_at = NULL, version = version + 1";
  const open = "state IN ('pending','working','waiting','review')";
  const moved = "NEW.project_id IS NULL OR NEW.project_id <> OLD.project_id";
  const closed = `NEW.deleted_at IS NOT NULL OR NEW.completed_at IS NOT NULL OR NEW.triage_state NOT IN ('none','accepted') OR ${moved}`;
  return {
    version: 83,
    name: "0083_worker_jobs",
    statements: [
      ...[
        "release_note TEXT",
        "requested_by TEXT",
        "review_at TEXT",
        "answer TEXT",
        "base_version INTEGER",
        "input_hash TEXT",
      ].map((field) => "ALTER TABLE worker_assignments ADD COLUMN " + field),
      `CREATE TABLE worker_operations (
      duty_id TEXT NOT NULL REFERENCES worker_duties(id) ON DELETE CASCADE, key_digest TEXT NOT NULL,
      assignment_id TEXT NOT NULL REFERENCES worker_assignments(id) ON DELETE CASCADE, operation TEXT NOT NULL,
      fingerprint TEXT NOT NULL, claim_id TEXT, task_version INTEGER NOT NULL, state TEXT NOT NULL,
      lease_until TEXT, input_hash TEXT NOT NULL, expires_at TEXT NOT NULL, PRIMARY KEY(duty_id,key_digest)
    )`,
      "CREATE INDEX worker_operations_expiry ON worker_operations(expires_at)",
      "CREATE INDEX worker_operations_assignment ON worker_operations(assignment_id)",
      "CREATE INDEX worker_jobs_expiry ON worker_assignments(state,expires_at)",
      ...trigger(
        "end_worker_task",
        "project_id, completed_at, deleted_at, triage_state, assignee_id ON tasks",
        `${closed} OR NEW.assignee_id IS NULL`,
        `UPDATE worker_assignments SET ${end}, state = CASE WHEN ${closed} THEN 'closed' ELSE 'returned' END,
        reason = CASE WHEN ${closed} THEN 'task_closed' ELSE 'unassigned' END
        WHERE task_id = NEW.id AND ${open} AND (state <> 'review' OR ${closed});`,
      ),
      ...trigger(
        "end_worker_project",
        "archived_at, deleted_at ON projects",
        "NEW.archived_at IS NOT NULL OR NEW.deleted_at IS NOT NULL",
        `UPDATE worker_assignments SET ${end}, state = 'closed', reason = 'project_closed'
        WHERE project_id = NEW.id AND ${open};`,
      ),
    ],
  };
}

// A round trip to another project must not expose the previous project's results.
export function workerResultMigration(pg: boolean): MigrationDefinition {
  const trigger = `CREATE TRIGGER hide_moved_worker_results AFTER UPDATE OF project_id ON tasks
    FOR EACH ROW WHEN (OLD.project_id IS NOT NULL AND (NEW.project_id IS NULL OR NEW.project_id <> OLD.project_id))`;
  const hide = `UPDATE worker_results SET hidden = 1 WHERE assignment_id IN
    (SELECT id FROM worker_assignments WHERE task_id = NEW.id)`;
  return {
    version: 84,
    name: "0084_worker_results",
    statements: [
      "ALTER TABLE worker_assignments ADD COLUMN revision_reason TEXT",
      `CREATE TABLE worker_results (
        assignment_id TEXT PRIMARY KEY REFERENCES worker_assignments(id) ON DELETE CASCADE,
        claim_id TEXT NOT NULL UNIQUE, base_version INTEGER NOT NULL, input_hash TEXT NOT NULL,
        submitted_at TEXT NOT NULL, summary TEXT NOT NULL, links_json TEXT NOT NULL, artifacts_json TEXT NOT NULL,
        hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0,1)),
        returned_by TEXT, returned_at TEXT, return_reason TEXT
      )`,
      "CREATE INDEX worker_assignment_history ON worker_assignments(task_id, project_id)",
      ...(pg
        ? [
            `CREATE FUNCTION hide_moved_worker_results_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${hide}; RETURN NEW; END; $$`,
            `${trigger} EXECUTE FUNCTION hide_moved_worker_results_fn()`,
          ]
        : [`${trigger} BEGIN ${hide}; END`]),
    ],
  };
}

export function workerInboxMigration(pg: boolean): MigrationDefinition {
  function hide(name: string, event: string, condition: string, scope: string) {
    const trigger =
      "CREATE TRIGGER " + name + " " + event + " FOR EACH ROW" + (condition ? " WHEN (" + condition + ")" : "");
    const body =
      "UPDATE worker_assignments SET inbox_hidden=1 WHERE state='returned' AND inbox_hidden=0 AND " + scope + ";";
    return pg
      ? [
          "CREATE FUNCTION " +
            name +
            "_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN " +
            body +
            " RETURN NEW; END; $$",
          trigger + " EXECUTE FUNCTION " + name + "_fn()",
        ]
      : [trigger + " BEGIN " + body + " END"];
  }
  return {
    version: 85,
    name: "0085_worker_inbox",
    statements: [
      "ALTER TABLE worker_assignments ADD COLUMN inbox_hidden INTEGER NOT NULL DEFAULT 0 CHECK(inbox_hidden IN (0,1))",
      "CREATE INDEX worker_inbox ON worker_assignments(project_id,state,task_id)",
      ...hide(
        "worker_reassigned",
        "AFTER INSERT ON worker_assignments",
        "NEW.state = 'pending'",
        "task_id=NEW.task_id",
      ),
      ...hide(
        "worker_return_end",
        "AFTER UPDATE OF project_id,completed_at,deleted_at,triage_state ON tasks",
        "NEW.project_id IS NULL OR NEW.project_id <> OLD.project_id OR NEW.completed_at IS NOT NULL OR NEW.deleted_at IS NOT NULL OR NEW.triage_state NOT IN ('none','accepted')",
        "task_id=NEW.id",
      ),
      ...hide(
        "worker_return_archive",
        "AFTER UPDATE OF archived_at,deleted_at ON projects",
        "NEW.archived_at IS NOT NULL OR NEW.deleted_at IS NOT NULL",
        "project_id=NEW.id",
      ),
    ],
  };
}

export const workerAuditMigration: MigrationDefinition = {
  version: 86,
  name: "0086_worker_audit_workspace",
  statements: [
    "ALTER TABLE worker_audit ADD COLUMN workspace_id TEXT",
    "CREATE INDEX worker_audit_workspace_time ON worker_audit(workspace_id,occurred_at,id)",
    "CREATE INDEX worker_audit_expiry ON worker_audit(last_at,id)",
  ],
  async up({ db }) {
    // Read the original JSON with the writer's parser. Free text may contain
    // escaped NUL or surrogate code units that PostgreSQL cannot cast to text.
    let after = "";
    for (;;) {
      const rows = await db
        .selectFrom("worker_audit")
        .select(["id", "details_json"])
        .where("id", ">", after)
        .orderBy("id")
        .limit(500)
        .execute();
      if (!rows.length) return;
      const groups = new Map<string, string[]>();
      for (const row of rows) {
        const workspace = JSON.parse(row.details_json)?.workspaceId;
        if (typeof workspace !== "string" || !isValidEntityId("wks", workspace)) continue;
        if (!groups.has(workspace)) groups.set(workspace, []);
        groups.get(workspace)!.push(row.id);
      }
      for (const [workspace, ids] of groups)
        await db.updateTable("worker_audit").set({ workspace_id: workspace }).where("id", "in", ids).execute();
      after = rows.at(-1)!.id;
    }
  },
};
