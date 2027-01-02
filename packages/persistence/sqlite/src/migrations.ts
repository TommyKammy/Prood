import { sql } from "kysely";
import {
  independentCompletionMigration,
  statusFieldMigration,
  taskSourceAliasMigration, taskDeliveryMigration,
  integrationTaskMigration,
  taskSourceMigration,
  replayMigration, replayCutoverMigration, dedicatedReplayMigration,
  retentionGraceAndIndexesMigration,
  workerMigration, workerJobMigration, workerResultMigration, workerInboxMigration, workerAuditMigration,
  businessAppOperationMigration,
  businessAppAuthMigration,
  businessAppMigration,
  taskActivityMigration,
  businessEventMigration,
  timelineIndexMigration,
  projectTabSettingsMigration,
  taskBookmarkMigration,
  projectOverviewsMigration,
  workspaceCustomFieldLibraryMigration,
  projectTemplateVersioningMigration,
  automationMigration,
  backfillV11Data,
  backfillV13Data,
  backfillV20SearchData,
  effectMigration,
  RETENTION_CREATED_AT_DEFAULT,
  type MigrationDefinition,
} from "@prood/persistence-common";

export const SQLITE_MIGRATIONS: readonly MigrationDefinition[] = [
  {
    version: 1,
    name: "0001_init_workspaces",
    statements: [
      `CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT NOT NULL PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
    ],
  },
  {
    version: 2,
    name: "0002_init_workspace_settings",
    statements: [
      `CREATE TABLE IF NOT EXISTS workspace_settings (
        workspace_id TEXT NOT NULL PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
        default_locale TEXT NOT NULL DEFAULT 'en',
        dev_projects_enabled INTEGER NOT NULL DEFAULT 0 CHECK (dev_projects_enabled IN (0, 1)),
        updated_at TEXT NOT NULL
      )`,
      `INSERT INTO workspace_settings (workspace_id, default_locale, dev_projects_enabled, updated_at)
       SELECT id, 'en', 0, created_at
       FROM workspaces
       WHERE NOT EXISTS (
         SELECT 1 FROM workspace_settings ws WHERE ws.workspace_id = workspaces.id
       )`,
    ],
  },
  {
    version: 3,
    name: "0003_init_auth_and_users",
    statements: [
      `CREATE TABLE IF NOT EXISTS auth_user (
        id TEXT NOT NULL PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        emailVerified INTEGER NOT NULL,
        image TEXT,
        createdAt DATE DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updatedAt DATE DEFAULT CURRENT_TIMESTAMP NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS auth_session (
        id TEXT NOT NULL PRIMARY KEY,
        expiresAt DATE NOT NULL,
        token TEXT NOT NULL UNIQUE,
        createdAt DATE DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updatedAt DATE NOT NULL,
        ipAddress TEXT,
        userAgent TEXT,
        userId TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE
      )`,
      `CREATE INDEX IF NOT EXISTS auth_session_userId_idx ON auth_session (userId)`,
      `CREATE TABLE IF NOT EXISTS auth_account (
        id TEXT NOT NULL PRIMARY KEY,
        accountId TEXT NOT NULL,
        providerId TEXT NOT NULL,
        userId TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
        accessToken TEXT,
        refreshToken TEXT,
        idToken TEXT,
        accessTokenExpiresAt DATE,
        refreshTokenExpiresAt DATE,
        scope TEXT,
        password TEXT,
        createdAt DATE DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updatedAt DATE NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS auth_account_userId_idx ON auth_account (userId)`,
      `CREATE TABLE IF NOT EXISTS auth_verification (
        id TEXT NOT NULL PRIMARY KEY,
        identifier TEXT NOT NULL,
        value TEXT NOT NULL,
        expiresAt DATE NOT NULL,
        createdAt DATE DEFAULT CURRENT_TIMESTAMP NOT NULL,
        updatedAt DATE NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS auth_verification_identifier_idx ON auth_verification (identifier)`,
      `CREATE TABLE IF NOT EXISTS users (
        id TEXT NOT NULL PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS auth_identities (
        auth_provider TEXT NOT NULL,
        auth_subject TEXT NOT NULL,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        PRIMARY KEY (auth_provider, auth_subject)
      )`,
      `CREATE INDEX IF NOT EXISTS auth_identities_user_id_idx ON auth_identities (user_id)`,
      `CREATE TABLE IF NOT EXISTS workspace_memberships (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('admin', 'member', 'viewer')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (workspace_id, user_id)
      )`,
      `CREATE INDEX IF NOT EXISTS workspace_memberships_user_id_idx ON workspace_memberships (user_id)`,
    ],
  },
  {
    version: 4,
    name: "0004_init_oauth_provider",
    statements: [
      `CREATE TABLE IF NOT EXISTS jwks (
        id TEXT NOT NULL PRIMARY KEY,
        publicKey TEXT NOT NULL,
        privateKey TEXT NOT NULL,
        createdAt DATE DEFAULT CURRENT_TIMESTAMP NOT NULL,
        expiresAt DATE,
        alg TEXT,
        crv TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS oauthClient (
        id TEXT NOT NULL PRIMARY KEY,
        clientId TEXT NOT NULL UNIQUE,
        clientSecret TEXT,
        clientDiscoveryId TEXT,
        disabled INTEGER,
        skipConsent INTEGER,
        enableEndSession INTEGER,
        subjectType TEXT,
        scopes TEXT,
        clientCredentialsScopes TEXT,
        userId TEXT REFERENCES auth_user(id) ON DELETE CASCADE,
        createdAt DATE,
        updatedAt DATE,
        name TEXT,
        uri TEXT,
        icon TEXT,
        contacts TEXT,
        tos TEXT,
        policy TEXT,
        softwareId TEXT,
        softwareVersion TEXT,
        softwareStatement TEXT,
        redirectUris TEXT NOT NULL,
        postLogoutRedirectUris TEXT,
        backchannelLogoutUri TEXT,
        backchannelLogoutSessionRequired INTEGER,
        tokenEndpointAuthMethod TEXT,
        applicationType TEXT,
        jwks TEXT,
        jwksUri TEXT,
        grantTypes TEXT,
        responseTypes TEXT,
        requirePKCE INTEGER,
        dpopBoundAccessTokens INTEGER,
        referenceId TEXT,
        metadata TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS oauthClient_userId_idx ON oauthClient (userId)`,
      `CREATE TABLE IF NOT EXISTS oauthResource (
        id TEXT NOT NULL PRIMARY KEY,
        identifier TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        accessTokenTtl INTEGER,
        refreshTokenTtl INTEGER,
        signingAlgorithm TEXT,
        signingKeyId TEXT,
        allowedScopes TEXT,
        customClaims TEXT,
        dpopBoundAccessTokensRequired INTEGER,
        disabled INTEGER,
        createdAt DATE,
        updatedAt DATE,
        policyVersion INTEGER,
        metadata TEXT
      )`,
      `CREATE TABLE IF NOT EXISTS oauthClientResource (
        id TEXT NOT NULL PRIMARY KEY,
        clientId TEXT NOT NULL REFERENCES oauthClient(clientId) ON DELETE CASCADE,
        resourceId TEXT NOT NULL REFERENCES oauthResource(identifier) ON DELETE CASCADE,
        metadata TEXT,
        createdAt DATE
      )`,
      `CREATE INDEX IF NOT EXISTS oauthClientResource_clientId_idx ON oauthClientResource (clientId)`,
      `CREATE INDEX IF NOT EXISTS oauthClientResource_resourceId_idx ON oauthClientResource (resourceId)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS oauthClientResource_clientId_resourceId_uidx ON oauthClientResource (clientId, resourceId)`,
      `CREATE TABLE IF NOT EXISTS oauthRefreshToken (
        id TEXT NOT NULL PRIMARY KEY,
        token TEXT NOT NULL UNIQUE,
        clientId TEXT NOT NULL REFERENCES oauthClient(clientId) ON DELETE CASCADE,
        sessionId TEXT REFERENCES auth_session(id) ON DELETE SET NULL,
        userId TEXT NOT NULL REFERENCES auth_user(id) ON DELETE CASCADE,
        referenceId TEXT,
        authorizationCodeId TEXT,
        resources TEXT,
        requestedUserInfoClaims TEXT,
        expiresAt DATE NOT NULL,
        createdAt DATE NOT NULL,
        revoked DATE,
        rotatedAt DATE,
        rotationReplayResponse TEXT,
        rotationReplayExpiresAt DATE,
        authTime DATE,
        confirmation TEXT,
        scopes TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS oauthRefreshToken_clientId_idx ON oauthRefreshToken (clientId)`,
      `CREATE INDEX IF NOT EXISTS oauthRefreshToken_sessionId_idx ON oauthRefreshToken (sessionId)`,
      `CREATE INDEX IF NOT EXISTS oauthRefreshToken_userId_idx ON oauthRefreshToken (userId)`,
      `CREATE INDEX IF NOT EXISTS oauthRefreshToken_authorizationCodeId_idx ON oauthRefreshToken (authorizationCodeId)`,
      `CREATE TABLE IF NOT EXISTS oauthAccessToken (
        id TEXT NOT NULL PRIMARY KEY,
        token TEXT NOT NULL UNIQUE,
        clientId TEXT NOT NULL REFERENCES oauthClient(clientId) ON DELETE CASCADE,
        sessionId TEXT REFERENCES auth_session(id) ON DELETE SET NULL,
        userId TEXT REFERENCES auth_user(id) ON DELETE CASCADE,
        referenceId TEXT,
        authorizationCodeId TEXT,
        resources TEXT,
        requestedUserInfoClaims TEXT,
        refreshId TEXT REFERENCES oauthRefreshToken(id) ON DELETE CASCADE,
        expiresAt DATE NOT NULL,
        createdAt DATE NOT NULL,
        revoked DATE,
        confirmation TEXT,
        scopes TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS oauthAccessToken_clientId_idx ON oauthAccessToken (clientId)`,
      `CREATE INDEX IF NOT EXISTS oauthAccessToken_sessionId_idx ON oauthAccessToken (sessionId)`,
      `CREATE INDEX IF NOT EXISTS oauthAccessToken_userId_idx ON oauthAccessToken (userId)`,
      `CREATE INDEX IF NOT EXISTS oauthAccessToken_authorizationCodeId_idx ON oauthAccessToken (authorizationCodeId)`,
      `CREATE INDEX IF NOT EXISTS oauthAccessToken_refreshId_idx ON oauthAccessToken (refreshId)`,
      `CREATE TABLE IF NOT EXISTS oauthConsent (
        id TEXT NOT NULL PRIMARY KEY,
        clientId TEXT NOT NULL REFERENCES oauthClient(clientId) ON DELETE CASCADE,
        userId TEXT REFERENCES auth_user(id) ON DELETE CASCADE,
        referenceId TEXT,
        resources TEXT,
        requestedUserInfoClaims TEXT,
        scopes TEXT NOT NULL,
        createdAt DATE NOT NULL,
        updatedAt DATE NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS oauthConsent_clientId_idx ON oauthConsent (clientId)`,
      `CREATE INDEX IF NOT EXISTS oauthConsent_userId_idx ON oauthConsent (userId)`,
      `CREATE TABLE IF NOT EXISTS oauthClientAssertion (
        id TEXT NOT NULL PRIMARY KEY,
        expiresAt DATE NOT NULL
      )`,
    ],
  },
  {
    version: 5,
    name: "0005_init_work_items_and_outbox",
    statements: [
      `CREATE TABLE IF NOT EXISTS projects (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('general', 'development')),
        visibility TEXT NOT NULL CHECK (visibility IN ('workspace', 'private')),
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        archived_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS projects_workspace_idx ON projects (workspace_id, created_at, id)`,
      `CREATE TABLE IF NOT EXISTS project_memberships (
        id TEXT NOT NULL PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('admin', 'member', 'viewer')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (project_id, user_id)
      )`,
      `CREATE INDEX IF NOT EXISTS project_memberships_user_idx ON project_memberships (user_id)`,
      `CREATE TABLE IF NOT EXISTS project_statuses (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        category TEXT NOT NULL CHECK (category IN ('todo', 'in_progress', 'done')),
        position INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (project_id, name)
      )`,
      `CREATE INDEX IF NOT EXISTS project_statuses_project_idx ON project_statuses (project_id, position, id)`,
      `CREATE TABLE IF NOT EXISTS tasks (
        id TEXT NOT NULL PRIMARY KEY CHECK (length(id) = 30 AND substr(id, 1, 4) = 'tsk_'),
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
        parent_task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
        status_id TEXT REFERENCES project_statuses(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        assignee_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        due_on TEXT,
        completed_at TEXT,
        position INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS tasks_project_idx ON tasks (project_id, position, created_at, id)`,
      `CREATE INDEX IF NOT EXISTS tasks_parent_idx ON tasks (parent_task_id, position, created_at, id)`,
      `CREATE TABLE IF NOT EXISTS outbox_events (
        id TEXT NOT NULL PRIMARY KEY,
        event_id TEXT NOT NULL UNIQUE,
        schema_version INTEGER NOT NULL DEFAULT 1,
        workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        event_type TEXT NOT NULL,
        action TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('succeeded', 'denied')),
        actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'agent', 'anonymous', 'system')),
        channel TEXT NOT NULL CHECK (channel IN ('web', 'mcp', 'api', 'automation', 'system')),
        target_type TEXT NOT NULL,
        target_id TEXT,
        reason_code TEXT,
        payload_json TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        delivery_status TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending', 'leased', 'delivered', 'failed')),
        attempts INTEGER NOT NULL DEFAULT 0,
        lease_owner TEXT,
        lease_expires_at TEXT,
        next_attempt_at TEXT NOT NULL,
        delivered_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS outbox_events_delivery_idx ON outbox_events (delivery_status, next_attempt_at, id)`,
      `CREATE INDEX IF NOT EXISTS outbox_events_workspace_idx ON outbox_events (workspace_id, occurred_at, id)`,
      `CREATE INDEX IF NOT EXISTS outbox_events_target_idx ON outbox_events (target_type, target_id)`,
    ],
  },
  {
    version: 6,
    name: "0006_init_dev_projects_and_issue_keys",
    statements: [
      `CREATE TABLE IF NOT EXISTS issue_key_namespaces (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT UNIQUE REFERENCES projects(id) ON DELETE SET NULL,
        current_prefix TEXT NOT NULL CHECK (length(current_prefix) BETWEEN 2 AND 10 AND current_prefix GLOB '[A-Z]*' AND current_prefix NOT GLOB '*[^A-Z0-9]*'),
        branch_prefix TEXT NOT NULL CHECK (length(branch_prefix) BETWEEN 2 AND 10 AND branch_prefix GLOB '[a-z]*' AND branch_prefix NOT GLOB '*[^a-z0-9]*'),
        start_status_id TEXT REFERENCES project_statuses(id) ON DELETE SET NULL,
        enabled_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        enabled_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS issue_key_namespaces_workspace_idx ON issue_key_namespaces (workspace_id, id)`,
      `CREATE TABLE IF NOT EXISTS issue_key_counters (
        namespace_id TEXT NOT NULL PRIMARY KEY REFERENCES issue_key_namespaces(id) ON DELETE CASCADE,
        next_number INTEGER NOT NULL DEFAULT 1 CHECK (next_number > 0)
      )`,
      `CREATE TABLE IF NOT EXISTS issue_key_prefixes (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        prefix TEXT NOT NULL CHECK (length(prefix) BETWEEN 2 AND 10 AND prefix GLOB '[A-Z]*' AND prefix NOT GLOB '*[^A-Z0-9]*'),
        namespace_id TEXT NOT NULL REFERENCES issue_key_namespaces(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, prefix)
      )`,
      `CREATE INDEX IF NOT EXISTS issue_key_prefixes_namespace_idx ON issue_key_prefixes (namespace_id, created_at, prefix)`,
      `CREATE TABLE IF NOT EXISTS task_issue_keys (
        task_id TEXT NOT NULL PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
        namespace_id TEXT NOT NULL REFERENCES issue_key_namespaces(id) ON DELETE CASCADE,
        issue_number INTEGER NOT NULL CHECK (issue_number > 0),
        created_at TEXT NOT NULL,
        UNIQUE (namespace_id, issue_number)
      )`,
    ],
  },
  {
    version: 7,
    name: "0007_init_idempotency_records",
    statements: [
      `CREATE TABLE IF NOT EXISTS idempotency_records (
        actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        operation TEXT NOT NULL CHECK (length(trim(operation)) > 0),
        idempotency_key TEXT NOT NULL CHECK (length(trim(idempotency_key)) BETWEEN 1 AND 128),
        request_fingerprint TEXT NOT NULL CHECK (length(request_fingerprint) > 0),
        workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        target_type TEXT NOT NULL CHECK (length(trim(target_type)) > 0),
        target_id TEXT NOT NULL CHECK (length(trim(target_id)) > 0),
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (actor_user_id, operation, idempotency_key)
      )`,
      `CREATE INDEX IF NOT EXISTS idempotency_records_target_idx ON idempotency_records (target_type, target_id)`,
    ],
  },
  automationMigration,
  effectMigration,
  {
    version: 10,
    name: "0010_init_realtime_events",
    statements: [
      `CREATE TABLE IF NOT EXISTS realtime_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        txid TEXT NOT NULL DEFAULT '0',
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        event_id TEXT NOT NULL UNIQUE,
        event_type TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT,
        payload_json TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS realtime_events_workspace_seq_idx ON realtime_events (workspace_id, seq)`,
      `CREATE INDEX IF NOT EXISTS realtime_events_created_at_idx ON realtime_events (created_at, seq)`,
      `CREATE TABLE IF NOT EXISTS realtime_retention_state (
        id INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
        pruned_through_txid TEXT NOT NULL DEFAULT '0',
        pruned_through_seq INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      )`,
      `INSERT OR IGNORE INTO realtime_retention_state (id, pruned_through_txid, pruned_through_seq, updated_at)
       VALUES (1, '0', 0, '1970-01-01T00:00:00.000Z')`,
    ],
  },
  {
    version: 11,
    name: "0011_stage2_core_contracts",
    disableForeignKeys: true,
    statements: [
      // Parent tables: ALTER TABLE ADD COLUMN only (never drop/recreate).
      `ALTER TABLE tasks ADD COLUMN deleted_at TEXT`,
      `ALTER TABLE tasks ADD COLUMN deleted_batch_id TEXT`,
      `ALTER TABLE tasks ADD COLUMN sort_order TEXT NOT NULL DEFAULT ''`,
      `DROP INDEX IF EXISTS tasks_project_idx`,
      `DROP INDEX IF EXISTS tasks_parent_idx`,
      `CREATE INDEX IF NOT EXISTS tasks_project_sort_idx ON tasks (project_id, sort_order, id)`,
      `CREATE INDEX IF NOT EXISTS tasks_parent_sort_idx ON tasks (parent_task_id, sort_order, id)`,
      `CREATE INDEX IF NOT EXISTS tasks_deleted_at_idx ON tasks (workspace_id, deleted_at)`,
      `ALTER TABLE workspace_settings ADD COLUMN timezone TEXT NOT NULL DEFAULT 'UTC'`,
      `ALTER TABLE realtime_retention_state ADD COLUMN epoch TEXT NOT NULL DEFAULT ''`,
      // Child table rebuild: outbox_events (workspace_id ON DELETE RESTRICT; project_id/actor_user_id ON DELETE SET NULL).
      `CREATE TABLE outbox_events_v11 (
        id TEXT NOT NULL PRIMARY KEY,
        event_id TEXT NOT NULL UNIQUE,
        schema_version INTEGER NOT NULL DEFAULT 1,
        workspace_id TEXT REFERENCES workspaces(id) ON DELETE RESTRICT,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        event_type TEXT NOT NULL,
        action TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('succeeded', 'denied')),
        actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'agent', 'anonymous', 'system')),
        channel TEXT NOT NULL CHECK (channel IN ('web', 'mcp', 'api', 'automation', 'system')),
        target_type TEXT NOT NULL,
        target_id TEXT,
        reason_code TEXT,
        payload_json TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        delivery_status TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending', 'leased', 'delivered', 'failed')),
        attempts INTEGER NOT NULL DEFAULT 0,
        lease_owner TEXT,
        lease_expires_at TEXT,
        next_attempt_at TEXT NOT NULL,
        delivered_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL
      )`,
      `INSERT INTO outbox_events_v11 (
        id, event_id, schema_version, workspace_id, project_id, event_type,
        action, outcome, actor_user_id, actor_type, channel, target_type,
        target_id, reason_code, payload_json, occurred_at, delivery_status,
        attempts, lease_owner, lease_expires_at, next_attempt_at, delivered_at,
        last_error, created_at
      )
      SELECT
        id, event_id, schema_version, workspace_id, project_id, event_type,
        action, outcome, actor_user_id, actor_type, channel, target_type,
        target_id, reason_code, payload_json, occurred_at, delivery_status,
        attempts, lease_owner, lease_expires_at, next_attempt_at, delivered_at,
        last_error, created_at
      FROM outbox_events`,
      `DROP TABLE outbox_events`,
      `ALTER TABLE outbox_events_v11 RENAME TO outbox_events`,
      `CREATE INDEX IF NOT EXISTS outbox_events_delivery_idx ON outbox_events (delivery_status, next_attempt_at, id)`,
      `CREATE INDEX IF NOT EXISTS outbox_events_workspace_idx ON outbox_events (workspace_id, occurred_at, id)`,
      `CREATE INDEX IF NOT EXISTS outbox_events_target_idx ON outbox_events (target_type, target_id)`,
      // Child table rebuild: automation_deliveries (drop hard FK from event -> outbox_events(event_id)
      // so independent outbox retention pruning never collides with automation deliveries/receipts).
      `CREATE TABLE automation_deliveries_v11 (
        workspace TEXT NOT NULL REFERENCES workspaces(id),
        project TEXT NOT NULL REFERENCES projects(id),
        event TEXT NOT NULL,
        rule TEXT NOT NULL,
        envelope TEXT NOT NULL,
        token TEXT,
        expires TEXT,
        run TEXT,
        reason TEXT,
        PRIMARY KEY(event, rule),
        UNIQUE(workspace, run)
      )`,
      `INSERT INTO automation_deliveries_v11 (
        workspace, project, event, rule, envelope, token, expires, run, reason
      )
      SELECT
        workspace, project, event, rule, envelope, token, expires, run, reason
      FROM automation_deliveries`,
      `DROP TABLE automation_deliveries`,
      `ALTER TABLE automation_deliveries_v11 RENAME TO automation_deliveries`,
      `CREATE INDEX automation_pending ON automation_deliveries(workspace, expires, event, rule) WHERE run IS NULL AND reason IS NULL`,
    ],
    up: backfillV11Data,
  },
  {
    version: 12,
    name: "0012_admin_members_invites_tokens",
    statements: [
      // Parent table `users`: strictly ALTER TABLE ADD COLUMN (never recreate).
      `ALTER TABLE users ADD COLUMN disabled_at TEXT`,
      `ALTER TABLE users ADD COLUMN is_instance_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_instance_admin IN (0, 1))`,
      `ALTER TABLE users ADD COLUMN tokens_valid_after TEXT`,
      `CREATE INDEX IF NOT EXISTS users_disabled_at_idx ON users (disabled_at)`,
      `CREATE TABLE IF NOT EXISTS instance_settings (
        id INTEGER NOT NULL PRIMARY KEY CHECK (id = 1),
        signup_mode TEXT NOT NULL DEFAULT 'invite_only' CHECK (signup_mode IN ('invite_only', 'allowed_domains')),
        allowed_domains_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL
      )`,
      `INSERT OR IGNORE INTO instance_settings (id, signup_mode, allowed_domains_json, updated_at)
       VALUES (1, 'invite_only', '[]', '1970-01-01T00:00:00.000Z')`,
      `CREATE TABLE IF NOT EXISTS bootstrap_tokens (
        id TEXT NOT NULL PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        used_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS workspace_invitations (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        email TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'member', 'viewer')),
        token_hash TEXT NOT NULL UNIQUE,
        invited_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        expires_at TEXT NOT NULL,
        accepted_at TEXT,
        accepted_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS workspace_invitations_workspace_idx ON workspace_invitations (workspace_id, created_at, id)`,
      `CREATE INDEX IF NOT EXISTS workspace_invitations_email_idx ON workspace_invitations (email)`,
      `CREATE TABLE IF NOT EXISTS password_reset_tokens (
        id TEXT NOT NULL PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        workspace_id TEXT REFERENCES workspaces(id) ON DELETE SET NULL,
        token_hash TEXT NOT NULL UNIQUE,
        issued_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        revoked_at TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS password_reset_tokens_user_idx ON password_reset_tokens (user_id, created_at)`,
    ],
  },
  {
    version: 13,
    name: "0013_worker_retention_timestamps",
    statements: [
      // Child tables only: parent tables (workspaces/projects/users/tasks) are untouched.
      `ALTER TABLE automation_deliveries ADD COLUMN created_at TEXT NOT NULL DEFAULT '${RETENTION_CREATED_AT_DEFAULT}'`,
      `ALTER TABLE automation_receipts ADD COLUMN created_at TEXT NOT NULL DEFAULT '${RETENTION_CREATED_AT_DEFAULT}'`,
      `CREATE INDEX IF NOT EXISTS outbox_events_delivery_delivered_idx ON outbox_events (delivery_status, delivered_at)`,
      `CREATE INDEX IF NOT EXISTS automation_deliveries_created_at_idx ON automation_deliveries (created_at)`,
      `CREATE INDEX IF NOT EXISTS automation_receipts_created_at_idx ON automation_receipts (created_at)`,
    ],
    up: backfillV13Data,
  },
  {
    version: 14,
    name: "0014_project_dashboard_layouts",
    statements: [
      // New child table only: parent tables (workspaces/projects/users/tasks)
      // are never recreated during this migration.
      `CREATE TABLE IF NOT EXISTS dashboard_layouts (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        layout_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, user_id)
      )`,
      `CREATE INDEX IF NOT EXISTS dashboard_layouts_workspace_user_idx ON dashboard_layouts (workspace_id, user_id)`,
      `CREATE INDEX IF NOT EXISTS dashboard_layouts_user_idx ON dashboard_layouts (user_id)`,
    ],
  },
  {
    version: 15,
    name: "0015_attachments",
    statements: [
      // New child table only: parent tables (workspaces/projects/users/tasks)
      // are never recreated during this migration.
      `CREATE TABLE IF NOT EXISTS attachments (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        owner_type TEXT NOT NULL CHECK (owner_type IN ('task', 'note')),
        owner_id TEXT NOT NULL,
        storage_key TEXT NOT NULL UNIQUE,
        filename TEXT NOT NULL,
        declared_mime TEXT,
        verified_mime TEXT NOT NULL,
        is_inline_image INTEGER NOT NULL CHECK (is_inline_image IN (0, 1)),
        size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
        sha256 TEXT NOT NULL,
        upload_status TEXT NOT NULL CHECK (upload_status IN ('uploading', 'ready', 'deleting')),
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        uploaded_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        idempotency_actor_id TEXT,
        idempotency_key TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS attachments_owner_idx ON attachments (owner_type, owner_id, upload_status, deleted_at, created_at, id)`,
      `CREATE INDEX IF NOT EXISTS attachments_workspace_idx ON attachments (workspace_id, created_at, id)`,
      `CREATE INDEX IF NOT EXISTS attachments_status_created_idx ON attachments (upload_status, created_at)`,
      `CREATE INDEX IF NOT EXISTS attachments_deleted_idx ON attachments (deleted_at)`,
    ],
  },
  {
    version: 16,
    name: "0016_notes",
    statements: [
      // New child tables only: parent tables (workspaces/projects/users)
      // are never recreated during this migration.
      `CREATE TABLE IF NOT EXISTS notes (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        icon TEXT,
        doc_json TEXT NOT NULL,
        search_text TEXT NOT NULL DEFAULT '',
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS notes_workspace_updated_idx ON notes (workspace_id, deleted_at, updated_at, id)`,
      `CREATE INDEX IF NOT EXISTS notes_project_updated_idx ON notes (project_id, deleted_at, updated_at, id)`,
      `CREATE TABLE IF NOT EXISTS note_revisions (
        id TEXT NOT NULL PRIMARY KEY,
        note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        version INTEGER NOT NULL CHECK (version >= 1),
        title TEXT NOT NULL,
        doc_json TEXT NOT NULL,
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        UNIQUE (note_id, version)
      )`,
      `CREATE INDEX IF NOT EXISTS note_revisions_note_version_idx ON note_revisions (note_id, version)`,
    ],
  },
  {
    version: 17,
    name: "0017_task_schedule_dependencies",
    statements: [
      `ALTER TABLE tasks ADD COLUMN start_on TEXT`,
      `CREATE TABLE IF NOT EXISTS task_dependencies (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        blocker_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        blocked_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        CHECK (blocker_task_id <> blocked_task_id),
        UNIQUE (blocker_task_id, blocked_task_id)
      )`,
      `CREATE INDEX IF NOT EXISTS task_dependencies_workspace_idx ON task_dependencies (workspace_id, created_at, id)`,
      `CREATE INDEX IF NOT EXISTS task_dependencies_blocker_idx ON task_dependencies (blocker_task_id)`,
      `CREATE INDEX IF NOT EXISTS task_dependencies_blocked_idx ON task_dependencies (blocked_task_id)`,
    ],
  },
  {
    version: 18,
    name: "0018_collaboration_approvals_inbox",
    statements: [
      // New child tables only: parent tables are never recreated during this migration.
      `CREATE TABLE IF NOT EXISTS task_comments (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        author_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        body TEXT NOT NULL,
        mentioned_user_ids_json TEXT NOT NULL DEFAULT '[]',
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS task_comments_task_idx ON task_comments (task_id, deleted_at, created_at, id)`,
      `CREATE INDEX IF NOT EXISTS task_comments_workspace_idx ON task_comments (workspace_id, created_at, id)`,
      `CREATE INDEX IF NOT EXISTS task_comments_author_idx ON task_comments (author_user_id, created_at, id)`,
      `CREATE TABLE IF NOT EXISTS task_approvals (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        requested_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        approver_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
        request_note TEXT NOT NULL DEFAULT '',
        decision_note TEXT NOT NULL DEFAULT '',
        decided_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        decided_at TEXT,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS task_approvals_task_idx ON task_approvals (task_id, created_at, id)`,
      `CREATE INDEX IF NOT EXISTS task_approvals_workspace_idx ON task_approvals (workspace_id, status, created_at, id)`,
      `CREATE INDEX IF NOT EXISTS task_approvals_approver_idx ON task_approvals (approver_user_id, status, created_at, id)`,
      `CREATE INDEX IF NOT EXISTS task_approvals_requester_idx ON task_approvals (requested_by, created_at, id)`,
      `CREATE TABLE IF NOT EXISTS inbox_items (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        recipient_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('mention', 'comment', 'approval_requested', 'approval_decided', 'task_assigned')),
        actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
        comment_id TEXT,
        approval_id TEXT,
        title TEXT NOT NULL,
        body_preview TEXT NOT NULL DEFAULT '',
        read_at TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS inbox_items_recipient_idx ON inbox_items (recipient_user_id, workspace_id, read_at, created_at)`,
      `CREATE INDEX IF NOT EXISTS inbox_items_task_idx ON inbox_items (task_id, created_at, id)`,
      `CREATE INDEX IF NOT EXISTS inbox_items_workspace_idx ON inbox_items (workspace_id, created_at, id)`,
    ],
  },
  {
    version: 19,
    name: "0019_ui_preferences_and_view_tabs",
    statements: [
      // New child tables only: parent tables (users/workspaces/projects) are
      // never recreated during this migration.
      `CREATE TABLE IF NOT EXISTS user_ui_preferences (
        user_id TEXT NOT NULL PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        theme TEXT NOT NULL DEFAULT 'light' CHECK (theme IN ('light', 'dark')),
        sidebar_width INTEGER NOT NULL DEFAULT 240 CHECK (sidebar_width >= 180 AND sidebar_width <= 420),
        sidebar_collapsed INTEGER NOT NULL DEFAULT 0 CHECK (sidebar_collapsed IN (0, 1)),
        locale TEXT CHECK (locale IS NULL OR locale IN ('en', 'ja')),
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS project_view_tabs (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        view_kind TEXT NOT NULL CHECK (view_kind IN ('list', 'board', 'timeline', 'calendar', 'dashboard', 'notes')),
        filter_json TEXT NOT NULL DEFAULT '{}',
        position INTEGER NOT NULL,
        is_default INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
        version INTEGER NOT NULL DEFAULT 1,
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS idx_project_view_tabs_project_pos ON project_view_tabs(project_id, position, id)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_project_view_tabs_single_default ON project_view_tabs(project_id) WHERE is_default = 1`,
    ],
  },
  {
    version: 20,
    name: "0020_search_fulltext_indexes",
    statements: [
      // Parent tables: strictly ALTER TABLE ADD COLUMN (never drop/recreate).
      // Generated columns are intentionally avoided so logical snapshot
      // export/import remains a plain column-by-column table copy.
      `ALTER TABLE tasks ADD COLUMN search_title_norm TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE tasks ADD COLUMN search_body_norm TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE notes ADD COLUMN search_title_norm TEXT NOT NULL DEFAULT ''`,
      `ALTER TABLE notes ADD COLUMN search_body_norm TEXT NOT NULL DEFAULT ''`,
      // External-content FTS5 tables keep the parent rowid as the join key.
      `CREATE VIRTUAL TABLE IF NOT EXISTS tasks_fts USING fts5(
        search_title_norm,
        search_body_norm,
        content='tasks',
        content_rowid='rowid',
        tokenize='trigram'
      )`,
      `CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
        search_title_norm,
        search_body_norm,
        content='notes',
        content_rowid='rowid',
        tokenize='trigram'
      )`,
    ],
    async up(ctx) {
      // Backfill normalized columns first (no sync triggers exist yet), then
      // install triggers and rebuild the external-content indexes in one
      // transaction so v19 -> v20 upgrades are immediately searchable.
      await backfillV20SearchData(ctx);
      await sql.raw(
        `CREATE TRIGGER IF NOT EXISTS tasks_fts_ai AFTER INSERT ON tasks BEGIN
          INSERT INTO tasks_fts(rowid, search_title_norm, search_body_norm)
          VALUES (new.rowid, new.search_title_norm, new.search_body_norm);
        END`,
      ).execute(ctx.db);
      await sql.raw(
        `CREATE TRIGGER IF NOT EXISTS tasks_fts_ad AFTER DELETE ON tasks BEGIN
          INSERT INTO tasks_fts(tasks_fts, rowid, search_title_norm, search_body_norm)
          VALUES ('delete', old.rowid, old.search_title_norm, old.search_body_norm);
        END`,
      ).execute(ctx.db);
      await sql.raw(
        `CREATE TRIGGER IF NOT EXISTS tasks_fts_au AFTER UPDATE OF search_title_norm, search_body_norm ON tasks BEGIN
          INSERT INTO tasks_fts(tasks_fts, rowid, search_title_norm, search_body_norm)
          VALUES ('delete', old.rowid, old.search_title_norm, old.search_body_norm);
          INSERT INTO tasks_fts(rowid, search_title_norm, search_body_norm)
          VALUES (new.rowid, new.search_title_norm, new.search_body_norm);
        END`,
      ).execute(ctx.db);
      await sql.raw(
        `CREATE TRIGGER IF NOT EXISTS notes_fts_ai AFTER INSERT ON notes BEGIN
          INSERT INTO notes_fts(rowid, search_title_norm, search_body_norm)
          VALUES (new.rowid, new.search_title_norm, new.search_body_norm);
        END`,
      ).execute(ctx.db);
      await sql.raw(
        `CREATE TRIGGER IF NOT EXISTS notes_fts_ad AFTER DELETE ON notes BEGIN
          INSERT INTO notes_fts(notes_fts, rowid, search_title_norm, search_body_norm)
          VALUES ('delete', old.rowid, old.search_title_norm, old.search_body_norm);
        END`,
      ).execute(ctx.db);
      await sql.raw(
        `CREATE TRIGGER IF NOT EXISTS notes_fts_au AFTER UPDATE OF search_title_norm, search_body_norm ON notes BEGIN
          INSERT INTO notes_fts(notes_fts, rowid, search_title_norm, search_body_norm)
          VALUES ('delete', old.rowid, old.search_title_norm, old.search_body_norm);
          INSERT INTO notes_fts(rowid, search_title_norm, search_body_norm)
          VALUES (new.rowid, new.search_title_norm, new.search_body_norm);
        END`,
      ).execute(ctx.db);
      await sql.raw(`INSERT INTO tasks_fts(tasks_fts) VALUES('rebuild')`).execute(
        ctx.db,
      );
      await sql.raw(`INSERT INTO notes_fts(notes_fts) VALUES('rebuild')`).execute(
        ctx.db,
      );
    },
  },
  {
    version: 21,
    name: "0021_workflow_approval_records",
    statements: [
      // Parent table: strictly ALTER TABLE ADD COLUMN (never drop/recreate).
      `ALTER TABLE tasks ADD COLUMN subject_content_version INTEGER NOT NULL DEFAULT 1`,
      // Rebuild child table task_approvals (zero inbound FKs) to expand status CHECK to include 'expired'
      // and add workflow approval metadata columns.
      `CREATE TABLE task_approvals_v21 (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        requested_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        approver_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled', 'expired')),
        request_note TEXT NOT NULL DEFAULT '',
        decision_note TEXT NOT NULL DEFAULT '',
        decided_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        decided_at TEXT,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'workflow')),
        operation_id TEXT,
        approval_step_id TEXT,
        occurrence INTEGER CHECK (occurrence IS NULL OR occurrence >= 1),
        policy_id TEXT,
        policy_revision INTEGER CHECK (policy_revision IS NULL OR policy_revision >= 1),
        approval_mode TEXT NOT NULL DEFAULT 'single' CHECK (approval_mode IN ('single', 'all', 'any')),
        purpose TEXT,
        subject_content_version INTEGER CHECK (subject_content_version IS NULL OR subject_content_version >= 1),
        due_at_ms INTEGER,
        decided_at_ms INTEGER,
        create_idempotency_key TEXT,
        create_fingerprint TEXT,
        cancel_idempotency_key TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `INSERT INTO task_approvals_v21 (
        id, workspace_id, task_id, requested_by, approver_user_id,
        status, request_note, decision_note, decided_by, decided_at,
        version, created_at, updated_at
      ) SELECT
        id, workspace_id, task_id, requested_by, approver_user_id,
        status, request_note, decision_note, decided_by, decided_at,
        version, created_at, updated_at
      FROM task_approvals`,
      `DROP TABLE task_approvals`,
      `ALTER TABLE task_approvals_v21 RENAME TO task_approvals`,
      `CREATE INDEX IF NOT EXISTS task_approvals_task_idx ON task_approvals (task_id, created_at, id)`,
      `CREATE INDEX IF NOT EXISTS task_approvals_workspace_idx ON task_approvals (workspace_id, status, created_at, id)`,
      `CREATE INDEX IF NOT EXISTS task_approvals_approver_idx ON task_approvals (approver_user_id, status, created_at, id)`,
      `CREATE INDEX IF NOT EXISTS task_approvals_requester_idx ON task_approvals (requested_by, created_at, id)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS task_approvals_workflow_op_uniq ON task_approvals (workspace_id, operation_id, approval_step_id, occurrence) WHERE operation_id IS NOT NULL`,
      `CREATE UNIQUE INDEX IF NOT EXISTS task_approvals_create_key_uniq ON task_approvals (workspace_id, create_idempotency_key) WHERE create_idempotency_key IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS task_approvals_due_pending_idx ON task_approvals (due_at_ms, id) WHERE source = 'workflow' AND status = 'pending' AND due_at_ms IS NOT NULL`,
      `CREATE TABLE IF NOT EXISTS approval_policies (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        policy_id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        mode TEXT NOT NULL CHECK (mode IN ('single', 'all', 'any')),
        approval_ms INTEGER NOT NULL CHECK (approval_ms > 0),
        approvers_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, policy_id)
      )`,
      `CREATE TABLE IF NOT EXISTS approval_operations (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        purpose TEXT NOT NULL,
        requester_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        previous_due_on TEXT,
        requested_due_on TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        subject_content_version INTEGER NOT NULL CHECK (subject_content_version >= 1),
        state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'committed', 'canceled', 'stale')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS approval_operations_workspace_task_idx ON approval_operations (workspace_id, task_id, created_at, id)`,
      `CREATE TABLE IF NOT EXISTS task_approval_assignees (
        approval_id TEXT NOT NULL REFERENCES task_approvals(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        position INTEGER NOT NULL CHECK (position >= 0),
        PRIMARY KEY (approval_id, user_id)
      )`,
      `CREATE INDEX IF NOT EXISTS task_approval_assignees_approval_pos_idx ON task_approval_assignees (approval_id, position)`,
      `CREATE TABLE IF NOT EXISTS task_approval_answers (
        id TEXT NOT NULL PRIMARY KEY,
        approval_id TEXT NOT NULL REFERENCES task_approvals(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        answer TEXT NOT NULL CHECK (answer IN ('approve', 'reject')),
        request_key TEXT NOT NULL,
        seq INTEGER NOT NULL CHECK (seq >= 1),
        decided_result TEXT CHECK (decided_result IS NULL OR decided_result IN ('approved', 'rejected', 'expired', 'canceled')),
        created_at TEXT NOT NULL,
        UNIQUE (workspace_id, request_key),
        UNIQUE (approval_id, actor_user_id),
        UNIQUE (approval_id, seq)
      )`,
      `CREATE TABLE IF NOT EXISTS task_approval_receipts (
        id TEXT NOT NULL PRIMARY KEY,
        approval_id TEXT NOT NULL UNIQUE REFERENCES task_approvals(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        resource_type TEXT NOT NULL,
        resource_id TEXT NOT NULL,
        purpose TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        approval_step_id TEXT NOT NULL,
        occurrence INTEGER NOT NULL CHECK (occurrence >= 1),
        subject_content_version INTEGER NOT NULL CHECK (subject_content_version >= 1),
        definition_id TEXT NOT NULL,
        definition_revision INTEGER NOT NULL CHECK (definition_revision >= 1),
        result TEXT NOT NULL CHECK (result IN ('approved', 'rejected', 'expired', 'canceled')),
        decided_at_ms INTEGER NOT NULL,
        mode TEXT NOT NULL CHECK (mode IN ('single', 'all', 'any')),
        assignees_json TEXT NOT NULL,
        decisions_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS task_approval_receipts_workspace_op_idx ON task_approval_receipts (workspace_id, operation_id, approval_step_id, occurrence)`,
    ],
  },
  {
    version: 22,
    name: "0022_operation_command_results",
    statements: [
      `CREATE TABLE IF NOT EXISTS approval_command_results (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        command_type TEXT NOT NULL CHECK (command_type IN ('execute', 'cancel')),
        command_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        outcome_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, command_type, command_id)
      )`,
      `CREATE INDEX IF NOT EXISTS approval_command_results_operation_idx ON approval_command_results (workspace_id, operation_id)`,
    ],
  },
  {
    version: 23,
    name: "0023_task_timeline_cursors_and_submissions",
    statements: [
      `CREATE TABLE IF NOT EXISTS timeline_cursors (
        token TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        viewer_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        view_id TEXT NOT NULL,
        access_version TEXT NOT NULL,
        filter_json TEXT NOT NULL,
        upper_sort_key TEXT NOT NULL,
        last_sort_key TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS timeline_cursors_expires_idx ON timeline_cursors (expires_at)`,
      `CREATE INDEX IF NOT EXISTS timeline_cursors_scope_idx ON timeline_cursors (workspace_id, task_id, viewer_user_id)`,
      `CREATE TABLE IF NOT EXISTS timeline_comment_submissions (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        submission_id TEXT NOT NULL,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        audience TEXT NOT NULL CHECK (audience IN ('participants', 'internal')),
        body_format TEXT NOT NULL CHECK (body_format IN ('plain')),
        request_fingerprint TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('committed', 'rejected')),
        comment_id TEXT REFERENCES task_comments(id) ON DELETE SET NULL,
        committed_at TEXT,
        rejected_code TEXT,
        rejected_message TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, actor_user_id, submission_id)
      )`,
      `CREATE INDEX IF NOT EXISTS timeline_comment_submissions_task_idx ON timeline_comment_submissions (workspace_id, task_id, created_at)`,
    ],
  },
  {
    version: 24,
    name: "0024_workflow_deliveries_and_commands",
    statements: [
      `CREATE TABLE IF NOT EXISTS workflow_deliveries (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        event_id TEXT NOT NULL,
        event_type TEXT NOT NULL CHECK (event_type IN ('operation.requested', 'approval.decision.committed')),
        payload_json TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
        lease_token TEXT,
        lease_expires_at_ms INTEGER,
        confirmed_lease_token TEXT,
        confirmed_receipt TEXT,
        confirmed_at TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS workflow_deliveries_workspace_due_idx ON workflow_deliveries (workspace_id, seq) WHERE confirmed_at IS NULL`,
      `CREATE INDEX IF NOT EXISTS workflow_deliveries_workspace_id_idx ON workflow_deliveries (workspace_id, id)`,
      `CREATE TABLE IF NOT EXISTS workflow_command_results (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        command_type TEXT NOT NULL CHECK (command_type IN ('apply', 'close', 'record')),
        command_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        fingerprint TEXT NOT NULL,
        outcome_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, command_type, command_id)
      )`,
      `CREATE INDEX IF NOT EXISTS workflow_command_results_operation_idx ON workflow_command_results (workspace_id, operation_id)`,
      `CREATE TABLE IF NOT EXISTS approval_operation_reflections (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        operation_id TEXT NOT NULL REFERENCES approval_operations(id) ON DELETE CASCADE,
        command_id TEXT NOT NULL,
        target TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('reflected', 'failed')),
        reference TEXT,
        recorded_at_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (workspace_id, command_id)
      )`,
      `CREATE INDEX IF NOT EXISTS approval_operation_reflections_op_idx ON approval_operation_reflections (workspace_id, operation_id, seq)`,
    ],
  },
  {
    version: 25,
    name: "0025_agent_change_sets_and_snapshots",
    statements: [
      `ALTER TABLE approval_operations ADD COLUMN operation_type TEXT NOT NULL DEFAULT 'task.dueChange'`,
      `ALTER TABLE approval_operations ADD COLUMN resource_type TEXT NOT NULL DEFAULT 'task'`,
      `ALTER TABLE approval_operations ADD COLUMN resource_id TEXT`,
      `ALTER TABLE approval_operations ADD COLUMN agent_id TEXT`,
      `ALTER TABLE approval_operations ADD COLUMN immutable_snapshot_ref TEXT`,
      `CREATE INDEX IF NOT EXISTS approval_operations_ws_type_idx ON approval_operations (workspace_id, operation_type, created_at, id)`,
      `ALTER TABLE task_approvals ADD COLUMN immutable_snapshot_ref TEXT`,
      `ALTER TABLE task_approval_receipts ADD COLUMN immutable_snapshot_ref TEXT`,
      `CREATE TABLE IF NOT EXISTS approval_operation_changes (
        operation_id TEXT NOT NULL REFERENCES approval_operations(id) ON DELETE CASCADE,
        position INTEGER NOT NULL CHECK (position >= 0),
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        subject_content_version INTEGER NOT NULL CHECK (subject_content_version >= 1),
        has_status_change INTEGER NOT NULL DEFAULT 0 CHECK (has_status_change IN (0, 1)),
        previous_status_id TEXT,
        requested_status_id TEXT,
        has_assignee_change INTEGER NOT NULL DEFAULT 0 CHECK (has_assignee_change IN (0, 1)),
        previous_assignee_id TEXT,
        requested_assignee_id TEXT,
        has_due_on_change INTEGER NOT NULL DEFAULT 0 CHECK (has_due_on_change IN (0, 1)),
        previous_due_on TEXT,
        requested_due_on TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (operation_id, position),
        UNIQUE (operation_id, task_id)
      )`,
      `CREATE INDEX IF NOT EXISTS approval_operation_changes_ws_op_idx ON approval_operation_changes (workspace_id, operation_id, position)`,
      `CREATE TABLE IF NOT EXISTS approval_snapshots (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        operation_id TEXT NOT NULL REFERENCES approval_operations(id) ON DELETE CASCADE,
        approval_id TEXT REFERENCES task_approvals(id) ON DELETE SET NULL,
        operation_type TEXT NOT NULL,
        content_digest TEXT NOT NULL,
        snapshot_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS approval_snapshots_ws_op_idx ON approval_snapshots (workspace_id, operation_id)`,
      `CREATE INDEX IF NOT EXISTS approval_snapshots_approval_idx ON approval_snapshots (approval_id)`,
    ],
  },
  {
    version: 26,
    name: "0026_unify_automation_schema_and_draflow_metadata",
    disableForeignKeys: true,
    statements: [
      // Child-only table rebuilds (ADR-0006 §5): parent tables (workspaces, projects, users, tasks) are untouched.
      `CREATE TABLE automation_rules_v26 (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        project_id TEXT NOT NULL REFERENCES projects(id),
        rule_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        delegation_revision INTEGER NOT NULL,
        actor_user_id TEXT NOT NULL REFERENCES users(id),
        enabled INTEGER NOT NULL,
        definition_json TEXT NOT NULL,
        draflow_workflow_id TEXT,
        draflow_revision INTEGER,
        draflow_review_digest TEXT,
        http_grant_checked_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (project_id, rule_id)
      )`,
      `INSERT INTO automation_rules_v26 (
        workspace_id,
        project_id,
        rule_id,
        revision,
        delegation_revision,
        actor_user_id,
        enabled,
        definition_json,
        draflow_workflow_id,
        draflow_revision,
        draflow_review_digest,
        http_grant_checked_at,
        created_at,
        updated_at
      )
      SELECT
        p.workspace_id,
        r.project,
        r.rule,
        r.revision,
        r.delegation,
        r.actor,
        r.enabled,
        r.definition,
        NULL,
        NULL,
        NULL,
        NULL,
        p.created_at,
        p.updated_at
      FROM automation_rules r
      INNER JOIN projects p ON p.id = r.project`,
      `CREATE TABLE automation_deliveries_v26 (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id),
        project_id TEXT NOT NULL REFERENCES projects(id),
        event_id TEXT NOT NULL,
        rule_id TEXT NOT NULL,
        envelope_json TEXT NOT NULL,
        lease_token TEXT,
        lease_expires_at TEXT,
        run_id TEXT,
        reason TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY (event_id, rule_id),
        UNIQUE (workspace_id, run_id)
      )`,
      `INSERT INTO automation_deliveries_v26 (
        workspace_id,
        project_id,
        event_id,
        rule_id,
        envelope_json,
        lease_token,
        lease_expires_at,
        run_id,
        reason,
        created_at
      )
      SELECT
        workspace,
        project,
        event,
        rule,
        envelope,
        token,
        expires,
        run,
        reason,
        created_at
      FROM automation_deliveries`,
      `CREATE TABLE automation_checks_v26 (
        event_id TEXT NOT NULL,
        rule_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        status TEXT NOT NULL,
        PRIMARY KEY (event_id, rule_id, run_id, status),
        FOREIGN KEY (event_id, rule_id) REFERENCES automation_deliveries(event_id, rule_id)
      )`,
      `INSERT INTO automation_checks_v26 (
        event_id,
        rule_id,
        run_id,
        status
      )
      SELECT
        event,
        rule,
        run,
        status
      FROM automation_checks`,
      `CREATE TABLE automation_receipts_v26 (
        workspace_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        rule_id TEXT NOT NULL,
        result_json TEXT NOT NULL,
        decision TEXT,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        PRIMARY KEY (workspace_id, run_id),
        UNIQUE (event_id, rule_id),
        FOREIGN KEY (event_id, rule_id) REFERENCES automation_deliveries(event_id, rule_id)
      )`,
      `INSERT INTO automation_receipts_v26 (
        workspace_id,
        run_id,
        event_id,
        rule_id,
        result_json,
        decision,
        created_at
      )
      SELECT
        workspace,
        run,
        event,
        rule,
        result,
        decision,
        created_at
      FROM automation_receipts`,
      `DROP TABLE automation_receipts`,
      `DROP TABLE automation_checks`,
      `DROP TABLE automation_deliveries`,
      `DROP TABLE automation_rules`,
      `ALTER TABLE automation_rules_v26 RENAME TO automation_rules`,
      `ALTER TABLE automation_deliveries_v26 RENAME TO automation_deliveries`,
      `ALTER TABLE automation_checks_v26 RENAME TO automation_checks`,
      `ALTER TABLE automation_receipts_v26 RENAME TO automation_receipts`,
      `CREATE INDEX IF NOT EXISTS automation_rules_workspace_idx ON automation_rules (workspace_id, project_id, rule_id)`,
      `CREATE INDEX IF NOT EXISTS automation_pending ON automation_deliveries (workspace_id, lease_expires_at, event_id, rule_id) WHERE run_id IS NULL AND reason IS NULL`,
      `CREATE INDEX IF NOT EXISTS automation_deliveries_created_at_idx ON automation_deliveries (created_at)`,
      `CREATE INDEX IF NOT EXISTS automation_receipts_created_at_idx ON automation_receipts (created_at)`,
    ],
  },
  {
    version: 27,
    name: "create_scheduled_jobs",
    statements: [
      `CREATE TABLE scheduled_jobs (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('cron_rule', 'due_reminder', 'stalled_task', 'recurring_task')),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        cron_expr TEXT NOT NULL,
        misfire_policy TEXT NOT NULL DEFAULT 'fire_once' CHECK (misfire_policy IN ('fire_once', 'skip')),
        config_json TEXT NOT NULL,
        actor_user_id TEXT NOT NULL REFERENCES users(id),
        next_run_at TEXT,
        last_run_at TEXT,
        lease_owner TEXT,
        lease_token TEXT,
        lease_expires_at TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (project_id, name)
      )`,
      `CREATE INDEX IF NOT EXISTS scheduled_jobs_due_idx ON scheduled_jobs (enabled, next_run_at, lease_expires_at)`,
      `CREATE INDEX IF NOT EXISTS scheduled_jobs_workspace_idx ON scheduled_jobs (workspace_id, project_id)`,
      `CREATE TABLE scheduled_job_runs (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES scheduled_jobs(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        slot_key TEXT NOT NULL,
        scheduled_for TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('succeeded', 'skipped', 'denied', 'failed')),
        worker_id TEXT NOT NULL,
        result_json TEXT NOT NULL,
        started_at TEXT NOT NULL,
        finished_at TEXT NOT NULL,
        UNIQUE (job_id, slot_key)
      )`,
      `CREATE INDEX IF NOT EXISTS scheduled_job_runs_workspace_idx ON scheduled_job_runs (workspace_id, project_id, started_at)`,
    ],
  },
  {
    version: 28,
    name: "create_published_rule_revisions",
    statements: [
      `CREATE TABLE published_rule_revisions (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        rule_id TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision >= 1),
        schema_kind TEXT NOT NULL CHECK (schema_kind IN ('draflow.rule', 'draflow.decisionTable')),
        definition_json TEXT NOT NULL,
        content_digest TEXT NOT NULL,
        tests_json TEXT,
        published_by TEXT NOT NULL REFERENCES users(id),
        published_at TEXT NOT NULL,
        UNIQUE (workspace_id, rule_id, revision)
      )`,
      `CREATE INDEX IF NOT EXISTS published_rule_revisions_lookup_idx ON published_rule_revisions (workspace_id, rule_id, revision DESC)`,
    ],
  },
  {
    version: 29,
    name: "create_email_notifications",
    statements: [
      `CREATE TABLE user_notification_preferences (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        delivery_mode TEXT NOT NULL DEFAULT 'immediate' CHECK (delivery_mode IN ('immediate', 'digest', 'off')),
        digest_hour INTEGER NOT NULL DEFAULT 9 CHECK (digest_hour >= 0 AND digest_hour <= 23),
        content_policy TEXT NOT NULL DEFAULT 'minimal' CHECK (content_policy IN ('minimal', 'standard')),
        kinds_json TEXT NOT NULL,
        bounced_at TEXT,
        bounce_reason TEXT,
        bounce_count INTEGER NOT NULL DEFAULT 0 CHECK (bounce_count >= 0),
        delivery_stopped INTEGER NOT NULL DEFAULT 0 CHECK (delivery_stopped IN (0, 1)),
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, user_id)
      )`,
      `CREATE TABLE email_notifications (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        recipient_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('task_assigned', 'mention', 'comment', 'due_reminder', 'approval_requested', 'approval_decided')),
        source_event_id TEXT NOT NULL,
        dedupe_key TEXT NOT NULL,
        task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        comment_id TEXT,
        approval_id TEXT,
        payload_json TEXT NOT NULL,
        delivery_status TEXT NOT NULL DEFAULT 'pending' CHECK (delivery_status IN ('pending', 'leased', 'digest_pending', 'sent', 'suppressed', 'failed', 'bounced')),
        suppression_reason TEXT,
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        lease_owner TEXT,
        lease_token TEXT,
        lease_expires_at TEXT,
        next_attempt_at TEXT NOT NULL,
        sent_at TEXT,
        message_id TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (workspace_id, dedupe_key)
      )`,
      `CREATE INDEX IF NOT EXISTS email_notifications_due_idx ON email_notifications (delivery_status, next_attempt_at, lease_expires_at)`,
      `CREATE INDEX IF NOT EXISTS email_notifications_recipient_idx ON email_notifications (workspace_id, recipient_user_id, delivery_status, created_at)`,
    ],
  },
  {
    version: 30,
    name: "create_ai_gateway_tables",
    statements: [
      `CREATE TABLE workspace_ai_settings (
        workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
        provider_kind TEXT NOT NULL DEFAULT 'litellm' CHECK (provider_kind IN ('litellm', 'openai_compatible')),
        base_url TEXT,
        api_key_encrypted TEXT,
        api_key_last4 TEXT,
        models_json TEXT NOT NULL DEFAULT '{}',
        monthly_budget_micros INTEGER CHECK (monthly_budget_micros IS NULL OR monthly_budget_micros >= 0),
        monthly_token_limit INTEGER CHECK (monthly_token_limit IS NULL OR monthly_token_limit >= 0),
        timeout_ms INTEGER NOT NULL DEFAULT 20000 CHECK (timeout_ms >= 1000 AND timeout_ms <= 120000),
        updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE TABLE ai_proposals (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        purpose TEXT NOT NULL CHECK (purpose IN ('task_summary', 'note_draft', 'search_assist', 'automation_rule_draft')),
        source_type TEXT NOT NULL CHECK (source_type IN ('task', 'note', 'project', 'workspace')),
        source_id TEXT NOT NULL,
        title TEXT NOT NULL,
        content_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'saved_as_note', 'dismissed')),
        saved_note_id TEXT REFERENCES notes(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS ai_proposals_workspace_actor_idx ON ai_proposals (workspace_id, actor_user_id, created_at DESC)`,
      `CREATE TABLE ai_execution_logs (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        purpose TEXT NOT NULL CHECK (purpose IN ('task_summary', 'note_draft', 'search_assist', 'automation_rule_draft')),
        model TEXT NOT NULL,
        target_type TEXT NOT NULL CHECK (target_type IN ('task', 'note', 'project', 'workspace')),
        target_id TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('in_progress', 'succeeded', 'denied', 'failed', 'budget_exceeded', 'timeout')),
        prompt_tokens INTEGER NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
        completion_tokens INTEGER NOT NULL DEFAULT 0 CHECK (completion_tokens >= 0),
        total_tokens INTEGER NOT NULL DEFAULT 0 CHECK (total_tokens >= 0),
        estimated_cost_micros INTEGER NOT NULL DEFAULT 0 CHECK (estimated_cost_micros >= 0),
        result_note_id TEXT REFERENCES notes(id) ON DELETE SET NULL,
        result_proposal_id TEXT REFERENCES ai_proposals(id) ON DELETE SET NULL,
        error_code TEXT,
        lease_expires_at TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS ai_execution_logs_workspace_created_idx ON ai_execution_logs (workspace_id, created_at DESC)`,
      `CREATE INDEX IF NOT EXISTS ai_execution_logs_usage_idx ON ai_execution_logs (workspace_id, outcome, created_at)`,
    ],
  },
  {
    version: 31,
    name: "stage4_hardening_email_and_schedule_indexes",
    statements: [
      `CREATE INDEX IF NOT EXISTS email_notifications_workspace_task_idx ON email_notifications (workspace_id, task_id) WHERE task_id IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS email_notifications_task_idx ON email_notifications (task_id) WHERE task_id IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS scheduled_job_runs_job_started_idx ON scheduled_job_runs (job_id, started_at DESC, id DESC)`,
    ],
  },
  {
    version: 32,
    name: "h2_p1_approval_extensions",
    statements: [
      `CREATE TABLE task_approval_answers_v32 (
        id TEXT NOT NULL PRIMARY KEY,
        approval_id TEXT NOT NULL REFERENCES task_approvals(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        on_behalf_of_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
        slot_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        answer TEXT NOT NULL CHECK (answer IN ('approve', 'reject', 'return')),
        request_key TEXT NOT NULL,
        seq INTEGER NOT NULL CHECK (seq >= 1),
        decided_result TEXT CHECK (decided_result IS NULL OR decided_result IN ('approved', 'rejected', 'expired', 'canceled')),
        created_at TEXT NOT NULL,
        UNIQUE (workspace_id, request_key),
        UNIQUE (approval_id, slot_user_id),
        UNIQUE (approval_id, seq)
      )`,
      `INSERT INTO task_approval_answers_v32 (
        id, approval_id, workspace_id, actor_user_id, on_behalf_of_user_id, slot_user_id, answer, request_key, seq, decided_result, created_at
      )
      SELECT
        id, approval_id, workspace_id, actor_user_id, NULL, actor_user_id, answer, request_key, seq, decided_result, created_at
      FROM task_approval_answers`,
      `DROP TABLE task_approval_answers`,
      `ALTER TABLE task_approval_answers_v32 RENAME TO task_approval_answers`,
      `ALTER TABLE task_approval_receipts ADD COLUMN reason TEXT CHECK (reason IS NULL OR reason IN ('returned'))`,
      `ALTER TABLE task_approval_receipts ADD COLUMN reassignments_json TEXT`,
      `CREATE TABLE IF NOT EXISTS task_approval_reassignments (
        id TEXT NOT NULL PRIMARY KEY,
        approval_id TEXT NOT NULL REFERENCES task_approvals(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        from_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        to_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        reason TEXT NOT NULL,
        reassigned_at_ms INTEGER NOT NULL,
        request_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (workspace_id, request_key)
      )`,
      `CREATE INDEX IF NOT EXISTS task_approval_reassignments_approval_idx ON task_approval_reassignments (approval_id, reassigned_at_ms, id)`,
      `CREATE TABLE IF NOT EXISTS approval_delegations (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        from_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        to_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        starts_at_ms INTEGER NOT NULL,
        ends_at_ms INTEGER NOT NULL,
        revoked_at_ms INTEGER,
        request_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        CHECK (starts_at_ms < ends_at_ms),
        CHECK (from_user_id <> to_user_id),
        UNIQUE (workspace_id, request_key)
      )`,
      `CREATE INDEX IF NOT EXISTS approval_delegations_lookup_idx ON approval_delegations (workspace_id, from_user_id, to_user_id, starts_at_ms, ends_at_ms)`,
    ],
  },
  {
    version: 33,
    name: "stage45_project_sections",
    statements: [
      `CREATE TABLE IF NOT EXISTS project_sections (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        sort_order TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS project_sections_project_order_idx ON project_sections (project_id, deleted_at, sort_order, id)`,
      `ALTER TABLE tasks ADD COLUMN section_id TEXT REFERENCES project_sections(id) ON DELETE SET NULL`,
      `CREATE INDEX IF NOT EXISTS tasks_project_section_order_idx ON tasks (project_id, section_id, sort_order, id)`,
    ],
  },
  {
    version: 34,
    name: "stage45_view_tab_layout",
    statements: [
      `ALTER TABLE project_view_tabs ADD COLUMN icon TEXT`,
      `ALTER TABLE project_view_tabs ADD COLUMN layout_json TEXT NOT NULL DEFAULT '{}'`,
    ],
  },
  {
    version: 35,
    name: "stage5a_task_kind_progress",
    statements: [
      `ALTER TABLE tasks ADD COLUMN task_kind TEXT NOT NULL DEFAULT 'task' CHECK (task_kind IN ('task', 'milestone'))`,
      `ALTER TABLE tasks ADD COLUMN progress INTEGER NOT NULL DEFAULT 0 CHECK (progress >= 0 AND progress <= 100)`,
      `CREATE INDEX IF NOT EXISTS tasks_project_kind_idx ON tasks (project_id, task_kind, deleted_at)`,
    ],
  },
  {
    version: 36,
    name: "stage5a_project_lifecycle",
    statements: [
      `ALTER TABLE projects ADD COLUMN color TEXT CHECK (color IS NULL OR color IN ('slate', 'blue', 'indigo', 'violet', 'emerald', 'amber', 'rose', 'cyan'))`,
      `ALTER TABLE projects ADD COLUMN icon TEXT`,
      `ALTER TABLE projects ADD COLUMN project_status TEXT CHECK (project_status IS NULL OR project_status IN ('on_track', 'at_risk', 'off_track', 'on_hold', 'complete', 'dropped'))`,
      `ALTER TABLE projects ADD COLUMN deleted_at TEXT`,
      `ALTER TABLE projects ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1)`,
      `CREATE INDEX IF NOT EXISTS projects_workspace_lifecycle_idx ON projects (workspace_id, deleted_at, archived_at, created_at, id)`,
      `CREATE TABLE IF NOT EXISTS user_favorites (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        target_type TEXT NOT NULL CHECK (target_type IN ('project', 'task')),
        target_id TEXT NOT NULL,
        position INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        PRIMARY KEY (user_id, workspace_id, target_type, target_id)
      )`,
      `CREATE INDEX IF NOT EXISTS user_favorites_user_ws_pos_idx ON user_favorites (user_id, workspace_id, position, created_at)`,
      `CREATE TABLE IF NOT EXISTS user_recent_items (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        target_type TEXT NOT NULL CHECK (target_type IN ('project', 'task')),
        target_id TEXT NOT NULL,
        last_opened_at TEXT NOT NULL,
        PRIMARY KEY (user_id, workspace_id, target_type, target_id)
      )`,
      `CREATE INDEX IF NOT EXISTS user_recent_items_user_ws_opened_idx ON user_recent_items (user_id, workspace_id, last_opened_at DESC, target_id)`,
    ],
  },
  {
    version: 37,
    name: "stage5a_templates",
    statements: [
      `CREATE TABLE IF NOT EXISTS task_templates (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS task_templates_ws_proj_idx ON task_templates (workspace_id, project_id, updated_at DESC, id)`,
      `CREATE TABLE IF NOT EXISTS project_templates (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS project_templates_ws_idx ON project_templates (workspace_id, updated_at DESC, id)`,
    ],
  },
  {
    version: 38,
    name: "stage5a_recurrence_and_csv",
    statements: [
      `CREATE TABLE IF NOT EXISTS task_recurrences (
        id TEXT NOT NULL PRIMARY KEY,
        task_id TEXT NOT NULL UNIQUE REFERENCES tasks(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        frequency TEXT NOT NULL CHECK (frequency IN ('daily', 'weekly', 'monthly', 'yearly')),
        interval INTEGER NOT NULL DEFAULT 1 CHECK (interval >= 1 AND interval <= 365),
        days_of_week_json TEXT NOT NULL DEFAULT '[]',
        day_of_month INTEGER CHECK (day_of_month IS NULL OR (day_of_month >= 1 AND day_of_month <= 31)),
        end_mode TEXT NOT NULL DEFAULT 'never' CHECK (end_mode IN ('never', 'until_date', 'max_occurrences')),
        end_date TEXT,
        max_occurrences INTEGER CHECK (max_occurrences IS NULL OR (max_occurrences >= 1 AND max_occurrences <= 1000)),
        occurrences_created INTEGER NOT NULL DEFAULT 0 CHECK (occurrences_created >= 0),
        enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
        last_triggered_at TEXT,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS task_recurrences_project_idx ON task_recurrences (project_id, enabled, updated_at, id)`,
      `CREATE TABLE IF NOT EXISTS task_recurrence_runs (
        id TEXT NOT NULL PRIMARY KEY,
        recurrence_id TEXT NOT NULL REFERENCES task_recurrences(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        slot_key TEXT NOT NULL,
        source_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        spawned_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        UNIQUE (recurrence_id, slot_key)
      )`,
      `CREATE TABLE IF NOT EXISTS csv_export_jobs (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        requested_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        token_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'delivered')),
        format TEXT NOT NULL DEFAULT 'csv' CHECK (format IN ('csv')),
        row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
        byte_count INTEGER NOT NULL DEFAULT 0 CHECK (byte_count >= 0),
        csv_payload TEXT,
        expires_at TEXT NOT NULL,
        generated_at TEXT,
        downloaded_at TEXT,
        created_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS csv_export_jobs_project_created_idx ON csv_export_jobs (project_id, created_at DESC, id)`,
    ],
  },
  {
    version: 39,
    name: "stage5a_hardening_indexes",
    statements: [
      `CREATE INDEX IF NOT EXISTS csv_export_jobs_expires_idx ON csv_export_jobs (expires_at, id)`,
      `CREATE INDEX IF NOT EXISTS task_recurrence_runs_source_task_idx ON task_recurrence_runs (source_task_id)`,
      `CREATE INDEX IF NOT EXISTS task_recurrence_runs_spawned_task_idx ON task_recurrence_runs (spawned_task_id)`,
    ],
  },
  {
    version: 40,
    name: "stage5b_custom_fields",
    statements: [
      `CREATE TABLE IF NOT EXISTS custom_field_definitions (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        field_type TEXT NOT NULL CHECK (field_type IN ('text', 'number', 'single_select', 'multi_select', 'date', 'user', 'boolean')),
        required INTEGER NOT NULL DEFAULT 0 CHECK (required IN (0, 1)),
        options_json TEXT NOT NULL DEFAULT '[]',
        position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0),
        version INTEGER NOT NULL DEFAULT 1,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS custom_field_defs_project_pos_idx ON custom_field_definitions (project_id, deleted_at, position, id)`,
      `CREATE INDEX IF NOT EXISTS custom_field_defs_workspace_idx ON custom_field_definitions (workspace_id, project_id)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS custom_field_defs_active_name_idx ON custom_field_definitions (project_id, lower(name)) WHERE deleted_at IS NULL`,
      `CREATE TABLE IF NOT EXISTS task_custom_field_values (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        field_id TEXT NOT NULL REFERENCES custom_field_definitions(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        text_value TEXT,
        number_value REAL,
        date_value TEXT,
        user_value TEXT REFERENCES users(id) ON DELETE SET NULL,
        bool_value INTEGER CHECK (bool_value IN (0, 1)),
        option_id TEXT,
        multi_option_ids_json TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (task_id, field_id)
      )`,
      `CREATE INDEX IF NOT EXISTS tcfv_field_text_idx ON task_custom_field_values (field_id, text_value, task_id)`,
      `CREATE INDEX IF NOT EXISTS tcfv_field_num_idx ON task_custom_field_values (field_id, number_value, task_id)`,
      `CREATE INDEX IF NOT EXISTS tcfv_field_date_idx ON task_custom_field_values (field_id, date_value, task_id)`,
      `CREATE INDEX IF NOT EXISTS tcfv_field_user_idx ON task_custom_field_values (field_id, user_value, task_id)`,
      `CREATE INDEX IF NOT EXISTS tcfv_field_bool_idx ON task_custom_field_values (field_id, bool_value, task_id)`,
      `CREATE INDEX IF NOT EXISTS tcfv_field_opt_idx ON task_custom_field_values (field_id, option_id, task_id)`,
      `CREATE INDEX IF NOT EXISTS tcfv_project_task_idx ON task_custom_field_values (project_id, task_id)`,
      `CREATE TABLE IF NOT EXISTS task_custom_field_multi_options (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        field_id TEXT NOT NULL REFERENCES custom_field_definitions(id) ON DELETE CASCADE,
        option_id TEXT NOT NULL,
        PRIMARY KEY (task_id, field_id, option_id)
      )`,
      `CREATE INDEX IF NOT EXISTS tcfmo_field_opt_idx ON task_custom_field_multi_options (field_id, option_id, task_id)`,
    ],
  },
  {
    version: 41,
    name: "stage5b_portfolios_capacity",
    statements: [
      `CREATE TABLE IF NOT EXISTS portfolios (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT 'slate',
        owner_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        version INTEGER NOT NULL DEFAULT 1,
        deleted_at TEXT,
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE INDEX IF NOT EXISTS portfolios_workspace_idx ON portfolios (workspace_id, deleted_at, name, id)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS portfolios_active_name_idx ON portfolios (workspace_id, lower(name)) WHERE deleted_at IS NULL`,
      `CREATE TABLE IF NOT EXISTS portfolio_projects (
        portfolio_id TEXT NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0),
        added_at TEXT NOT NULL,
        PRIMARY KEY (portfolio_id, project_id)
      )`,
      `CREATE INDEX IF NOT EXISTS portfolio_projects_portfolio_pos_idx ON portfolio_projects (portfolio_id, position, project_id)`,
      `CREATE INDEX IF NOT EXISTS portfolio_projects_project_idx ON portfolio_projects (project_id, portfolio_id)`,
      `CREATE TABLE IF NOT EXISTS user_capacities (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        weekly_capacity_tasks INTEGER NOT NULL CHECK (weekly_capacity_tasks >= 1 AND weekly_capacity_tasks <= 500),
        weekly_capacity_hours REAL NOT NULL CHECK (weekly_capacity_hours >= 1 AND weekly_capacity_hours <= 168),
        default_task_hours REAL NOT NULL DEFAULT 4 CHECK (default_task_hours >= 0.25 AND default_task_hours <= 40),
        version INTEGER NOT NULL DEFAULT 1,
        updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, user_id)
      )`,
      `CREATE INDEX IF NOT EXISTS user_capacities_workspace_idx ON user_capacities (workspace_id, user_id)`,
    ],
  },
  {
    version: 42,
    name: "stage5b_dev_flow",
    statements: [
      `CREATE TABLE IF NOT EXISTS project_cycles (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        number INTEGER NOT NULL CHECK (number >= 1),
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        starts_on TEXT NOT NULL,
        ends_on TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'upcoming' CHECK (status IN ('upcoming', 'active', 'completed')),
        completed_at TEXT,
        version INTEGER NOT NULL DEFAULT 1,
        deleted_at TEXT,
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS project_cycles_project_number_idx ON project_cycles (project_id, number)`,
      `CREATE INDEX IF NOT EXISTS project_cycles_project_status_idx ON project_cycles (project_id, deleted_at, status, starts_on, number)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS project_cycles_single_active_idx ON project_cycles (project_id) WHERE status = 'active' AND deleted_at IS NULL`,
      `ALTER TABLE tasks ADD COLUMN cycle_id TEXT REFERENCES project_cycles(id) ON DELETE SET NULL`,
      `ALTER TABLE tasks ADD COLUMN triage_state TEXT NOT NULL DEFAULT 'none' CHECK (triage_state IN ('none', 'pending', 'accepted', 'declined', 'snoozed', 'merged'))`,
      `ALTER TABLE tasks ADD COLUMN triage_snoozed_until TEXT`,
      `ALTER TABLE tasks ADD COLUMN triage_merged_into_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL`,
      `ALTER TABLE tasks ADD COLUMN triage_decided_by TEXT REFERENCES users(id) ON DELETE SET NULL`,
      `ALTER TABLE tasks ADD COLUMN triage_decided_at TEXT`,
      `CREATE INDEX IF NOT EXISTS tasks_project_cycle_idx ON tasks (project_id, cycle_id, deleted_at)`,
      `CREATE INDEX IF NOT EXISTS tasks_project_triage_idx ON tasks (project_id, triage_state, triage_snoozed_until, deleted_at)`,
      `CREATE TABLE IF NOT EXISTS project_github_webhooks (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        repository_full_name TEXT NOT NULL,
        secret_encrypted TEXT NOT NULL,
        secret_hint TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        pr_opened_status_id TEXT REFERENCES project_statuses(id) ON DELETE SET NULL,
        pr_merged_status_id TEXT REFERENCES project_statuses(id) ON DELETE SET NULL,
        issue_closed_status_id TEXT REFERENCES project_statuses(id) ON DELETE SET NULL,
        triage_new_issues INTEGER NOT NULL DEFAULT 0,
        version INTEGER NOT NULL DEFAULT 1,
        created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        updated_by TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS project_github_webhooks_project_idx ON project_github_webhooks (project_id)`,
      `CREATE TABLE IF NOT EXISTS github_webhook_deliveries (
        id TEXT NOT NULL PRIMARY KEY,
        webhook_id TEXT NOT NULL REFERENCES project_github_webhooks(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        delivery_id TEXT NOT NULL,
        event_name TEXT NOT NULL,
        action TEXT,
        repository_full_name TEXT,
        payload_sha256 TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('received', 'processed', 'ignored', 'failed')),
        matched_task_ids_json TEXT NOT NULL DEFAULT '[]',
        transitioned_task_ids_json TEXT NOT NULL DEFAULT '[]',
        created_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        summary TEXT,
        received_at TEXT NOT NULL,
        processed_at TEXT
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS github_webhook_deliveries_dedupe_idx ON github_webhook_deliveries (webhook_id, delivery_id)`,
      `CREATE INDEX IF NOT EXISTS github_webhook_deliveries_project_idx ON github_webhook_deliveries (project_id, received_at DESC, id DESC)`,
      `CREATE TABLE IF NOT EXISTS task_github_links (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('pull_request', 'issue')),
        repository_full_name TEXT NOT NULL,
        number INTEGER NOT NULL CHECK (number >= 1),
        title TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('open', 'draft', 'merged', 'closed')),
        url TEXT,
        branch_name TEXT,
        last_event_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS task_github_links_unique_idx ON task_github_links (task_id, kind, repository_full_name, number)`,
      `CREATE INDEX IF NOT EXISTS task_github_links_task_idx ON task_github_links (task_id, last_event_at DESC, id DESC)`,
      `CREATE INDEX IF NOT EXISTS task_github_links_project_idx ON task_github_links (project_id, kind, repository_full_name, number)`,
    ],
  },
  {
    version: 43,
    name: "stage5b_user_profile_ooo",
    statements: [
      `ALTER TABLE users ADD COLUMN title TEXT`,
      `ALTER TABLE users ADD COLUMN department TEXT`,
      `ALTER TABLE users ADD COLUMN bio TEXT`,
      `ALTER TABLE users ADD COLUMN timezone TEXT`,
      `ALTER TABLE users ADD COLUMN avatar_color TEXT`,
      `ALTER TABLE users ADD COLUMN ooo_enabled INTEGER NOT NULL DEFAULT 0`,
      `ALTER TABLE users ADD COLUMN ooo_starts_at TEXT`,
      `ALTER TABLE users ADD COLUMN ooo_ends_at TEXT`,
      `ALTER TABLE users ADD COLUMN ooo_message TEXT`,
      `CREATE TABLE IF NOT EXISTS user_workspace_ooo_delegations (
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        delegation_id TEXT NOT NULL REFERENCES approval_delegations(id) ON DELETE CASCADE,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (workspace_id, user_id)
      )`,
      `CREATE INDEX IF NOT EXISTS user_workspace_ooo_delegations_user_idx ON user_workspace_ooo_delegations (user_id, workspace_id)`,
    ],
  },
  {
    version: 44,
    name: "stage5b_hardening_indexes",
    statements: [
      `CREATE INDEX IF NOT EXISTS tasks_cycle_deleted_idx ON tasks (cycle_id, deleted_at) WHERE cycle_id IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS tasks_triage_merged_into_idx ON tasks (triage_merged_into_task_id) WHERE triage_merged_into_task_id IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS user_workspace_ooo_delegations_delegation_idx ON user_workspace_ooo_delegations (delegation_id)`,
      `CREATE INDEX IF NOT EXISTS approval_delegations_active_ws_idx ON approval_delegations (workspace_id, ends_at_ms) WHERE revoked_at_ms IS NULL`,
    ],
  },
  {
    version: 45,
    name: "0045_sidebar_project_order",
    statements: [
      `CREATE TABLE IF NOT EXISTS user_sidebar_project_order (
        workspace_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        position INTEGER NOT NULL CHECK (position >= 0),
        PRIMARY KEY (workspace_id, user_id, project_id),
        FOREIGN KEY (workspace_id, user_id)
          REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE CASCADE
      )`,
      `CREATE INDEX IF NOT EXISTS user_sidebar_project_order_project_idx ON user_sidebar_project_order (project_id)`,
    ],
  },
  {
    version: 46,
    name: "0046_inbox_archive_and_user_task_priorities",
    statements: [
      `ALTER TABLE inbox_items ADD COLUMN archived_at TEXT`,
      `CREATE INDEX IF NOT EXISTS inbox_items_recipient_order_idx ON inbox_items (recipient_user_id, workspace_id, created_at DESC, id DESC)`,
      `CREATE TABLE IF NOT EXISTS user_task_priorities (
        workspace_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        priority TEXT NOT NULL CHECK (priority IN ('high', 'medium', 'low')),
        PRIMARY KEY (workspace_id, user_id, task_id),
        FOREIGN KEY (workspace_id, user_id)
          REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE CASCADE
      )`,
      `CREATE INDEX IF NOT EXISTS user_task_priorities_task_idx ON user_task_priorities (task_id)`,
    ],
  },
  {
    version: 47,
    name: "0047_task_project_placements",
    statements: [
      `CREATE TABLE IF NOT EXISTS task_project_placements (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        source_project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        section_id TEXT REFERENCES project_sections(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (task_id, project_id),
        CHECK (source_project_id <> project_id)
      )`,
      `CREATE INDEX IF NOT EXISTS task_project_placements_project_idx ON task_project_placements (project_id, created_at, task_id)`,
    ],
  },
  {
    version: 48,
    name: "0048_personal_lists",
    statements: [
      `CREATE TABLE IF NOT EXISTS personal_lists (
        workspace_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision > 0),
        items_json TEXT NOT NULL,
        PRIMARY KEY (workspace_id, user_id, kind),
        FOREIGN KEY (workspace_id, user_id) REFERENCES workspace_memberships(workspace_id, user_id) ON DELETE CASCADE
      )`,
    ],
  },
  {
    version: 49,
    name: "0049_planning",
    statements: [
      `ALTER TABLE tasks ADD COLUMN estimate_hours DOUBLE PRECISION CHECK (estimate_hours BETWEEN 0 AND 100000)`,
      `CREATE TABLE project_planning (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('reports', 'form')),
        revision INTEGER NOT NULL CHECK (revision > 0),
        content_json TEXT NOT NULL,
        PRIMARY KEY (project_id, kind)
      )`,
    ],
  },
  {
    version: 50,
    name: "0050_task_actual_hours",
    statements: [
      `ALTER TABLE tasks ADD COLUMN actual_hours DOUBLE PRECISION CHECK (actual_hours BETWEEN 0 AND 100000)`,
    ],
  },
  {
    version: 51,
    name: "0051_investment_comparisons",
    statements: [
      `CREATE TABLE investment_comparisons (
        portfolio_id TEXT NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
        quarter TEXT NOT NULL,
        revision INTEGER NOT NULL CHECK (revision > 0),
        content_json TEXT NOT NULL,
        PRIMARY KEY (portfolio_id, quarter, revision)
      )`,
    ],
  },
  {
    version: 52,
    name: "0052_investment_workflows",
    statements: [
      `CREATE TABLE investment_workflows (
        portfolio_id TEXT NOT NULL,
        quarter TEXT NOT NULL,
        proposal_revision INTEGER NOT NULL,
        queue_user_id TEXT,
        queue_owner_id TEXT,
        version INTEGER NOT NULL CHECK (version > 0),
        content_json TEXT NOT NULL,
        PRIMARY KEY (portfolio_id, quarter),
        FOREIGN KEY (portfolio_id, quarter, proposal_revision)
          REFERENCES investment_comparisons(portfolio_id, quarter, revision) ON DELETE CASCADE
      )`,
      `CREATE INDEX investment_workflows_user ON investment_workflows(queue_user_id)`,
      `CREATE INDEX investment_workflows_owner ON investment_workflows(queue_owner_id)`,
    ],
  },
  {
    version: 53,
    name: "0053_portfolio_archives",
    statements: [
      `ALTER TABLE portfolios ADD COLUMN archived_at TEXT`,
      `DROP INDEX portfolios_active_name_idx`,
      `CREATE UNIQUE INDEX portfolios_active_name_idx ON portfolios (workspace_id, lower(name))
        WHERE deleted_at IS NULL AND archived_at IS NULL`,
    ],
  },
  {
    version: 54,
    name: "0054_task_work_logs",
    statements: [
      `ALTER TABLE tasks ADD COLUMN work_logs_json TEXT`,
    ],
  },
  {
    version: 55,
    name: "0055_portfolio_briefings",
    statements: [
      `CREATE TABLE portfolio_briefings (
        portfolio_id TEXT NOT NULL REFERENCES portfolios(id) ON DELETE CASCADE,
        week_start TEXT NOT NULL,
        author_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        content_json TEXT NOT NULL,
        PRIMARY KEY (portfolio_id, week_start, author_id, revision)
      )`,
      `ALTER TABLE investment_workflows ADD COLUMN change_decider TEXT`,
      `CREATE INDEX investment_change_decider ON investment_workflows(change_decider)`,
    ],
  },
  {
    version: 56,
    name: "0056_custom_field_value_editor",
    statements: [
      `ALTER TABLE task_custom_field_values ADD COLUMN updated_by TEXT`,
    ],
  },
  timelineIndexMigration,
  projectTabSettingsMigration,
  taskBookmarkMigration,
  projectOverviewsMigration,
  workspaceCustomFieldLibraryMigration,
  projectTemplateVersioningMigration,
  {
    version: 63,
    name: "0063_task_followers_and_inbox_kinds",
    disableForeignKeys: true,
    statements: [
      `CREATE TABLE inbox_items_v63 (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        recipient_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('mention', 'comment', 'approval_requested', 'approval_decided', 'task_assigned', 'due_changed', 'task_completed', 'status_changed', 'due_soon')),
        actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
        comment_id TEXT,
        approval_id TEXT,
        title TEXT NOT NULL,
        body_preview TEXT NOT NULL DEFAULT '',
        read_at TEXT,
        archived_at TEXT,
        dedupe_key TEXT,
        created_at TEXT NOT NULL
      )`,
      `INSERT INTO inbox_items_v63 (
        id, workspace_id, recipient_user_id, kind, actor_user_id, project_id,
        task_id, comment_id, approval_id, title, body_preview, read_at,
        archived_at, dedupe_key, created_at
      )
      SELECT
        id, workspace_id, recipient_user_id, kind, actor_user_id, project_id,
        task_id, comment_id, approval_id, title, body_preview, read_at,
        archived_at, NULL, created_at
      FROM inbox_items`,
      `DROP TABLE inbox_items`,
      `ALTER TABLE inbox_items_v63 RENAME TO inbox_items`,
      `CREATE INDEX IF NOT EXISTS inbox_items_recipient_idx ON inbox_items (recipient_user_id, workspace_id, read_at, created_at)`,
      `CREATE INDEX IF NOT EXISTS inbox_items_recipient_order_idx ON inbox_items (recipient_user_id, workspace_id, created_at DESC, id DESC)`,
      `CREATE INDEX IF NOT EXISTS inbox_items_task_idx ON inbox_items (task_id, created_at, id)`,
      `CREATE INDEX IF NOT EXISTS inbox_items_workspace_idx ON inbox_items (workspace_id, created_at, id)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_inbox_items_ws_dedupe ON inbox_items (workspace_id, dedupe_key) WHERE dedupe_key IS NOT NULL`,
      `ALTER TABLE user_notification_preferences ADD COLUMN in_app_kinds_json TEXT`,
      `CREATE TABLE IF NOT EXISTS task_followers (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        state TEXT NOT NULL DEFAULT 'following' CHECK (state IN ('following', 'unfollowed')),
        source TEXT NOT NULL CHECK (source IN ('creator', 'assignee', 'mention', 'approval', 'manual')),
        added_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (task_id, user_id)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_task_followers_user_ws ON task_followers (workspace_id, user_id, state)`,
      `CREATE INDEX IF NOT EXISTS idx_task_followers_task_state ON task_followers (task_id, state)`,
      `INSERT INTO task_followers (task_id, workspace_id, user_id, state, source, added_by_user_id, created_at, updated_at)
       SELECT t.id, t.workspace_id, t.created_by, 'following', 'creator', t.created_by, t.created_at, t.created_at
       FROM tasks t
       INNER JOIN users u ON u.id = t.created_by
       WHERE t.deleted_at IS NULL AND t.created_by IS NOT NULL
       ON CONFLICT (task_id, user_id) DO NOTHING`,
      `INSERT INTO task_followers (task_id, workspace_id, user_id, state, source, added_by_user_id, created_at, updated_at)
       SELECT t.id, t.workspace_id, t.assignee_id, 'following', 'assignee', t.created_by, t.created_at, t.created_at
       FROM tasks t
       INNER JOIN users u ON u.id = t.assignee_id
       WHERE t.deleted_at IS NULL AND t.assignee_id IS NOT NULL
       ON CONFLICT (task_id, user_id) DO NOTHING`,
    ],
  },
  {
    version: 64,
    name: "0064_task_and_comment_reactions",
    statements: [
      `CREATE TABLE IF NOT EXISTS task_reactions (
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        emoji TEXT NOT NULL CHECK (emoji IN ('thumbs_up', 'heart', 'celebrate', 'eyes', 'rocket', 'laugh', 'check', 'thinking')),
        created_at TEXT NOT NULL,
        PRIMARY KEY (task_id, user_id, emoji)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_task_reactions_task ON task_reactions (task_id, emoji, created_at)`,
      `CREATE TABLE IF NOT EXISTS task_comment_reactions (
        comment_id TEXT NOT NULL REFERENCES task_comments(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        emoji TEXT NOT NULL CHECK (emoji IN ('thumbs_up', 'heart', 'celebrate', 'eyes', 'rocket', 'laugh', 'check', 'thinking')),
        created_at TEXT NOT NULL,
        PRIMARY KEY (comment_id, user_id, emoji)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_task_comment_reactions_task ON task_comment_reactions (task_id, comment_id, emoji, created_at)`,
      `CREATE INDEX IF NOT EXISTS idx_task_comment_reactions_comment ON task_comment_reactions (comment_id, emoji, created_at)`,
    ],
  },
  {
    version: 65,
    name: "0065_inbox_comment_index_and_deleted_preview_scrub",
    statements: [
      `CREATE INDEX IF NOT EXISTS idx_inbox_items_comment_id ON inbox_items (comment_id)`,
      `UPDATE inbox_items SET body_preview = '' WHERE comment_id IS NOT NULL AND body_preview != '' AND comment_id IN (SELECT id FROM task_comments WHERE deleted_at IS NOT NULL)`,
    ],
  },
  {
    version: 66,
    name: "0066_project_messages",
    disableForeignKeys: true,
    statements: [
      `CREATE TABLE IF NOT EXISTS project_messages (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        author_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        pinned_at TEXT,
        pinned_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        converted_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_project_messages_project_active ON project_messages (project_id, pinned_at DESC, created_at DESC, id DESC) WHERE deleted_at IS NULL`,
      `CREATE INDEX IF NOT EXISTS idx_project_messages_ws_project ON project_messages (workspace_id, project_id, created_at DESC, id DESC)`,
      `CREATE TABLE IF NOT EXISTS project_message_replies (
        id TEXT NOT NULL PRIMARY KEY,
        message_id TEXT NOT NULL REFERENCES project_messages(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        author_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        body TEXT NOT NULL,
        converted_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        deleted_at TEXT
      )`,
      `CREATE INDEX IF NOT EXISTS idx_project_message_replies_msg ON project_message_replies (message_id, created_at ASC, id ASC)`,
      `CREATE INDEX IF NOT EXISTS idx_project_message_replies_project ON project_message_replies (project_id, created_at DESC, id DESC)`,
      `CREATE TABLE IF NOT EXISTS project_message_reactions (
        message_id TEXT NOT NULL REFERENCES project_messages(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        emoji TEXT NOT NULL CHECK (emoji IN ('thumbs_up', 'heart', 'celebrate', 'eyes', 'rocket', 'laugh', 'check', 'thinking')),
        created_at TEXT NOT NULL,
        PRIMARY KEY (message_id, user_id, emoji)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_project_message_reactions_msg ON project_message_reactions (message_id, emoji, created_at)`,
      `CREATE TABLE IF NOT EXISTS project_message_reply_reactions (
        reply_id TEXT NOT NULL REFERENCES project_message_replies(id) ON DELETE CASCADE,
        message_id TEXT NOT NULL REFERENCES project_messages(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        emoji TEXT NOT NULL CHECK (emoji IN ('thumbs_up', 'heart', 'celebrate', 'eyes', 'rocket', 'laugh', 'check', 'thinking')),
        created_at TEXT NOT NULL,
        PRIMARY KEY (reply_id, user_id, emoji)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_project_message_reply_reactions_msg ON project_message_reply_reactions (message_id, reply_id, emoji, created_at)`,
      `CREATE INDEX IF NOT EXISTS idx_project_message_reply_reactions_reply ON project_message_reply_reactions (reply_id, emoji, created_at)`,
      `CREATE TABLE inbox_items_v66 (
        id TEXT NOT NULL PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        recipient_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind TEXT NOT NULL CHECK (kind IN ('mention', 'comment', 'approval_requested', 'approval_decided', 'task_assigned', 'due_changed', 'task_completed', 'status_changed', 'due_soon', 'project_message')),
        actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
        project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
        task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
        comment_id TEXT,
        approval_id TEXT,
        message_id TEXT,
        reply_id TEXT,
        title TEXT NOT NULL,
        body_preview TEXT NOT NULL DEFAULT '',
        read_at TEXT,
        archived_at TEXT,
        dedupe_key TEXT,
        created_at TEXT NOT NULL
      )`,
      `INSERT INTO inbox_items_v66 (
        id, workspace_id, recipient_user_id, kind, actor_user_id, project_id,
        task_id, comment_id, approval_id, message_id, reply_id, title,
        body_preview, read_at, archived_at, dedupe_key, created_at
      )
      SELECT
        id, workspace_id, recipient_user_id, kind, actor_user_id, project_id,
        task_id, comment_id, approval_id, NULL, NULL, title,
        body_preview, read_at, archived_at, dedupe_key, created_at
      FROM inbox_items`,
      `DROP TABLE inbox_items`,
      `ALTER TABLE inbox_items_v66 RENAME TO inbox_items`,
      `CREATE INDEX IF NOT EXISTS inbox_items_recipient_idx ON inbox_items (recipient_user_id, workspace_id, read_at, created_at)`,
      `CREATE INDEX IF NOT EXISTS inbox_items_recipient_order_idx ON inbox_items (recipient_user_id, workspace_id, created_at DESC, id DESC)`,
      `CREATE INDEX IF NOT EXISTS inbox_items_task_idx ON inbox_items (task_id, created_at, id)`,
      `CREATE INDEX IF NOT EXISTS inbox_items_workspace_idx ON inbox_items (workspace_id, created_at, id)`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_inbox_items_ws_dedupe ON inbox_items (workspace_id, dedupe_key) WHERE dedupe_key IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS idx_inbox_items_comment_id ON inbox_items (comment_id)`,
      `CREATE INDEX IF NOT EXISTS idx_inbox_items_message_id ON inbox_items (message_id)`,
      `CREATE INDEX IF NOT EXISTS idx_inbox_items_reply_id ON inbox_items (reply_id)`,
    ],
  },
  independentCompletionMigration,
  statusFieldMigration,
  businessEventMigration,
  {
    version: 70,
    name: "0070_mcp_control",
    statements: [
      "ALTER TABLE instance_settings ADD COLUMN mcp_enabled INTEGER NOT NULL DEFAULT 1 CHECK (mcp_enabled IN (0,1))",
      "ALTER TABLE instance_settings ADD COLUMN mcp_clients TEXT NOT NULL DEFAULT '[]'",
    ],
  },
  {
    version: 71,
    name: "0071_automation_dispatch_attempts",
    statements: [
      "ALTER TABLE automation_deliveries ADD COLUMN dispatch_attempts INTEGER NOT NULL DEFAULT 0",
      "ALTER TABLE automation_deliveries ADD COLUMN dispatch_uncertain INTEGER NOT NULL DEFAULT 0",
      // A deferred or leased delivery may already have reached the old receiver.
      "UPDATE automation_deliveries SET dispatch_uncertain = 1 WHERE run_id IS NULL AND reason IS NULL AND lease_expires_at IS NOT NULL",
    ],
  },
  {
    version: 72,
    name: "0072_retention",
    statements: [
      `CREATE TABLE retention_audit_archive (
        event_id TEXT PRIMARY KEY NOT NULL, schema_version INTEGER NOT NULL,
        workspace_id TEXT, project_id TEXT, event_type TEXT NOT NULL,
        action TEXT NOT NULL, outcome TEXT NOT NULL, actor_user_id TEXT,
        actor_type TEXT NOT NULL, channel TEXT NOT NULL, target_type TEXT NOT NULL,
        target_id TEXT, reason_code TEXT, payload_json TEXT NOT NULL, occurred_at TEXT NOT NULL
      )`,
      "CREATE INDEX retention_archive_age ON retention_audit_archive (occurred_at, event_id)",
      `CREATE TABLE retention_progress (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        last_success TEXT NOT NULL, last_preview TEXT NOT NULL, counts_json TEXT NOT NULL
      )`,
    ],
  },
  {
    version: 73,
    name: "0073_restore_gate",
    statements: [
      "CREATE TABLE IF NOT EXISTS recovery_origin (singleton INTEGER PRIMARY KEY CHECK(singleton=1), origin TEXT NOT NULL, generation INTEGER NOT NULL)",
      "INSERT INTO recovery_origin VALUES (1, lower(hex(randomblob(16))), 0) ON CONFLICT(singleton) DO NOTHING",
      "CREATE TABLE recovery_permit (singleton INTEGER PRIMARY KEY CHECK(singleton=1))",
      "INSERT INTO recovery_permit SELECT singleton FROM recovery_origin WHERE origin <> 'legacy'",
    ],
  },
  taskActivityMigration,
  businessAppMigration,
  businessAppAuthMigration,
  businessAppOperationMigration,
  taskSourceMigration,
  integrationTaskMigration,
  taskSourceAliasMigration,
  taskDeliveryMigration(false),
  workerMigration,
  workerJobMigration(false),
  workerResultMigration(false),
  workerInboxMigration(false),
  workerAuditMigration,
  replayMigration("sqlite"),
  replayCutoverMigration,
  dedicatedReplayMigration,
  retentionGraceAndIndexesMigration,
];
