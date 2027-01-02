import type { MigrationDefinition } from "./migrations.js";

/**
 * Adds durable transient retention introduction grace tracking and supporting
 * expiration/age indexes for periodic operational retention collection (#205 3-B).
 */
export const retentionGraceAndIndexesMigration: MigrationDefinition = {
  version: 90,
  name: "0090_retention_grace_and_indexes",
  statements: [
    "ALTER TABLE retention_progress ADD COLUMN transient_introduced_at TEXT",
    "CREATE INDEX IF NOT EXISTS workflow_deliveries_confirmed_idx ON workflow_deliveries (confirmed_at, seq) WHERE confirmed_at IS NOT NULL",
    "CREATE INDEX IF NOT EXISTS workflow_deliveries_unconfirmed_event_idx ON workflow_deliveries (event_id) WHERE confirmed_at IS NULL",
    "CREATE INDEX IF NOT EXISTS outbox_events_occurred_idx ON outbox_events (occurred_at, event_id)",
    "CREATE INDEX IF NOT EXISTS github_webhook_deliveries_received_idx ON github_webhook_deliveries (received_at, id)",
    "CREATE INDEX IF NOT EXISTS task_recurrence_runs_created_idx ON task_recurrence_runs (created_at, id)",
    'CREATE INDEX IF NOT EXISTS auth_session_expires_idx ON auth_session ("expiresAt")',
    'CREATE INDEX IF NOT EXISTS auth_verification_expires_idx ON auth_verification ("expiresAt")',
    'CREATE INDEX IF NOT EXISTS "oauthAccessToken_expires_idx" ON "oauthAccessToken" ("expiresAt")',
    'CREATE INDEX IF NOT EXISTS "oauthRefreshToken_expires_idx" ON "oauthRefreshToken" ("expiresAt")',
    'CREATE INDEX IF NOT EXISTS "oauthClientAssertion_expires_idx" ON "oauthClientAssertion" ("expiresAt")',
    "CREATE INDEX IF NOT EXISTS password_reset_tokens_expires_idx ON password_reset_tokens (expires_at)",
    "CREATE INDEX IF NOT EXISTS bootstrap_tokens_expires_idx ON bootstrap_tokens (expires_at)",
    "CREATE INDEX IF NOT EXISTS workspace_invitations_expires_idx ON workspace_invitations (expires_at)",
    "CREATE INDEX IF NOT EXISTS business_app_tokens_expires_idx ON business_app_tokens (expires_at)",
    "CREATE INDEX IF NOT EXISTS worker_tokens_expires_idx ON worker_tokens (expires_at)",
    "CREATE INDEX IF NOT EXISTS ai_execution_logs_in_progress_idx ON ai_execution_logs (lease_expires_at, created_at) WHERE outcome = 'in_progress'",
  ],
};
