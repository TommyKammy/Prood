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
