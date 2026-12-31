import { hasLegacyGuard } from "./replay-policy.js";
import { normalizeTaskSourceUrl } from "@prood/domain";
import { sql } from "kysely";
import type { BusinessAppRecord, TransactionRepositories } from "@prood/application";
import type { ProodDatabase } from "./schema.js";
import type { MigrationDefinition } from "./migrations.js";
import type { KyselyRepoContext } from "./repositories/shared.js";

export const businessAppMigration: MigrationDefinition = {
  version: 75,
  name: "0075_business_apps",
  statements: [
    `CREATE TABLE business_apps (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      display_name TEXT NOT NULL, origin TEXT NOT NULL,
      owner_id TEXT NOT NULL REFERENCES users(id),
      status TEXT NOT NULL CHECK(status IN ('active','suspended','deleted')),
      operations_json TEXT NOT NULL, project_ids_json TEXT NOT NULL,
      version INTEGER NOT NULL CHECK(version > 0)
    )`,
    "CREATE INDEX business_apps_workspace ON business_apps(workspace_id, id)",
  ],
};

export const businessAppAuthMigration: MigrationDefinition = {
  version: 76,
  name: "0076_business_app_auth",
  statements: [
    "CREATE TABLE business_app_token_limits (bucket TEXT PRIMARY KEY, minute TEXT NOT NULL, attempts INTEGER NOT NULL)",
    `CREATE TABLE business_app_credentials (
      digest TEXT PRIMARY KEY, app_id TEXT NOT NULL REFERENCES business_apps(id) ON DELETE CASCADE,
      valid_until TEXT
    )`,
    "CREATE UNIQUE INDEX business_app_current ON business_app_credentials(app_id) WHERE valid_until IS NULL",
    "CREATE INDEX business_app_credentials_app ON business_app_credentials(app_id)",
    `CREATE TABLE business_app_tokens (
      digest TEXT PRIMARY KEY,
      credential_digest TEXT NOT NULL REFERENCES business_app_credentials(digest) ON DELETE CASCADE,
      audience TEXT NOT NULL, expires_at TEXT NOT NULL
    )`,
    "CREATE INDEX business_app_token_lifetime ON business_app_tokens(credential_digest, expires_at)",
  ],
};

export const businessAppOperationMigration: MigrationDefinition = {
  version: 77,
  name: "0077_business_app_requests",
  statements: [
    `CREATE TABLE business_app_requests (
      app_id TEXT NOT NULL REFERENCES business_apps(id) ON DELETE CASCADE,
      operation TEXT NOT NULL, key_digest TEXT NOT NULL, fingerprint TEXT NOT NULL, requester_digest TEXT,
      task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
      result TEXT NOT NULL, task_version INTEGER NOT NULL, state TEXT NOT NULL, expires_at TEXT NOT NULL,
      PRIMARY KEY (app_id, operation, key_digest)
    )`,
    "CREATE INDEX business_app_requests_expiry ON business_app_requests(app_id, expires_at)",
    "CREATE INDEX business_app_requests_task ON business_app_requests(task_id)",
  ],
};

export const taskSourceMigration: MigrationDefinition = {
  version: 78,
  name: "0078_task_source_links",
  statements: [
    `CREATE TABLE task_source_links (
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      app_id TEXT NOT NULL REFERENCES business_apps(id) ON DELETE CASCADE,
      record_type TEXT NOT NULL, record_id TEXT NOT NULL, purpose TEXT NOT NULL,
      record_label TEXT, url TEXT NOT NULL,
      source_state TEXT NOT NULL CHECK(source_state IN ('open','resolved','deleted')),
      PRIMARY KEY (app_id, record_type, record_id, purpose, task_id)
    )`,
    "CREATE INDEX task_source_links_task ON task_source_links(task_id)",
  ],
};

export const integrationTaskMigration: MigrationDefinition = {
  version: 79,
  name: "0079_integration_task_identity",
  statements: [
    "ALTER TABLE task_source_links ADD COLUMN original_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL",
    "ALTER TABLE task_source_links ADD COLUMN source_version INTEGER NOT NULL DEFAULT 0",
    "UPDATE task_source_links SET original_task_id = task_id",
    "CREATE INDEX task_source_original ON task_source_links(original_task_id, app_id)",
  ],
};

export const taskSourceAliasMigration: MigrationDefinition = {
  version: 80,
  name: "0080_task_source_aliases",
  statements: [
    `CREATE TABLE task_source_aliases (
      app_id TEXT NOT NULL REFERENCES business_apps(id) ON DELETE CASCADE,
      original_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      PRIMARY KEY (app_id, original_task_id)
    )`,
    "CREATE INDEX task_source_alias_target ON task_source_aliases(task_id)",
    "CREATE INDEX task_source_alias_original ON task_source_aliases(original_task_id)",
    `INSERT INTO task_source_aliases (app_id, original_task_id, task_id)
      SELECT DISTINCT app_id, original_task_id, task_id FROM task_source_links
      WHERE original_task_id IS NOT NULL AND original_task_id <> task_id`,
    "DROP INDEX task_source_original",
    "ALTER TABLE task_source_links DROP COLUMN original_task_id",
  ],
};

function toRecord(row: ProodDatabase["business_apps"]): BusinessAppRecord {
  return {
    id: row.id as BusinessAppRecord["id"], workspaceId: row.workspace_id as BusinessAppRecord["workspaceId"],
    displayName: row.display_name, ownerId: row.owner_id as BusinessAppRecord["ownerId"], origin: row.origin,
    status: row.status, version: row.version,
    operations: JSON.parse(row.operations_json), projectIds: JSON.parse(row.project_ids_json),
  };
}

export function businessApps(ctx: KyselyRepoContext): TransactionRepositories["businessApps"] {
  const db = ctx.executor;
  const due = (now: string) => db.selectFrom("task_deliveries")
    .where("status", "in", ["pending", "leased"]).where("available_at", "<=", now);
  return {
    async retryNotices(appId, version, now) {
      const result = await db.updateTable("task_deliveries")
        .set({ status: "pending", available_at: now, attempts: 0, lease: null })
        .where("app_id", "=", appId).where("app_version", "=", version).where("status", "=", "failed")
        .executeTakeFirst();
      return result.numUpdatedRows > 0n;
    },
    async readyApps(now, exclude) {
      let q = due(now);
      if (exclude.length) q = q.where("app_id", "not in", exclude);
      return (await q.select("app_id").groupBy("app_id").orderBy(sql`min(available_at)`).limit(32).execute())
        .map(r => r.app_id);
    },
    async claimDelivery(appId, now, until, lease) {
      let query = due(now).where("app_id", "=", appId).selectAll().orderBy("available_at").orderBy("id").limit(1);
      if (ctx.driver === "postgres") query = query.forUpdate().skipLocked();
      const event = await query.executeTakeFirst();
      if (!event) return null;
      const app = await db.selectFrom("business_apps").select("origin").where("id", "=", appId).executeTakeFirst();
      if (!app) return null;
      const claimed = await db.updateTable("task_deliveries").set({status: "leased", lease, available_at: until})
        .where("id", "=", event.id).where("available_at", "<=", now)
        .where("status", "in", ["pending", "leased"]).executeTakeFirst();
      if (!claimed.numUpdatedRows) return null;
      return {id: event.id as import("@prood/domain").EventId, appId, origin: app.origin,
        taskId: event.task_id as import("@prood/domain").TaskPublicId, version: event.task_version,
        occurredAt: event.occurred_at, attempts: event.attempts, lease};
    },
    async canDeliver(id, lease, now) {
      const row = await db.selectFrom("task_deliveries as d")
        .innerJoin("business_apps as a", "a.id", "d.app_id")
        .innerJoin("tasks as t", "t.id", "d.task_id")
        .innerJoin("projects as p", "p.id", "t.project_id")
        .innerJoin("task_source_links as s", join => join.onRef("s.task_id", "=", "t.id").onRef("s.app_id", "=", "a.id"))
        .where("d.id", "=", id).where("d.lease", "=", lease).where("d.status", "=", "leased")
        .where("d.available_at", ">", now).whereRef("a.version", "=", "d.app_version")
        .where("a.status", "=", "active").where("p.deleted_at", "is", null)
        .whereRef("p.workspace_id", "=", "a.workspace_id").whereRef("t.workspace_id", "=", "a.workspace_id")
        .select(["a.operations_json", "a.project_ids_json", "p.id"]).executeTakeFirst();
      if (!row) return false;
      const ops: string[] = JSON.parse(row.operations_json);
      return ops.includes("task.read") && ops.includes("task.notify") && JSON.parse(row.project_ids_json).includes(row.id);
    },
    async settleDelivery(id, lease, status, available) {
      await db.updateTable("task_deliveries").set({status, lease: null, available_at: available,
        attempts: sql<number>`attempts + 1`}).where("id", "=", id).where("status", "=", "leased")
        .where("lease", "=", lease).execute();
    },
    async list(workspaceId, id, failureSince) {
      ctx.assertActive?.();
      let query = db.selectFrom("business_apps").selectAll()
        .where("workspace_id", "=", workspaceId).where("status", "!=", "deleted");
      if (id) query = query.where("id", "=", id);
      const rows = await query.orderBy("id").execute();
      if (!failureSince || !rows.length) return rows.map(toRecord);
      // Only count terminal outcomes. Access checks preceding operations are not calls.
      const actor = ctx.driver === "postgres"
        ? sql<string>`payload_json::jsonb ->> 'actorAppId'`
        : sql<string>`json_extract(payload_json, '$.actorAppId')`;
      const usage = await db.selectFrom("outbox_events")
        .where("workspace_id", "=", workspaceId)
        .where("event_type", "in", [
          "business_app.token.issued", "business_app.token.denied", "business_app.access.denied",
          "business_app.operation.succeeded", "business_app.operation.denied",
        ])
        .select([
          sql<string>`case when target_type = 'business_app' and event_type like 'business_app.token.%'
            then target_id else ${actor} end`.as("app_id"),
          sql<string | null>`max(case when outcome = 'succeeded' then occurred_at end)`.as("last_used"),
          sql<number>`count(case when outcome = 'denied' and occurred_at >= ${failureSince} then 1 end)`.as("failures"),
        ]).groupBy(sql`1`).execute();
      const failed = await db.selectFrom("task_deliveries as d")
        .innerJoin("business_apps as a", "a.id", "d.app_id")
        .where("a.workspace_id", "=", workspaceId).whereRef("a.version", "=", "d.app_version")
        .where("d.status", "=", "failed").groupBy("d.app_id")
        .select(["d.app_id", sql<number>`count(*)`.as("n")]).execute();
      const counts = new Map(failed.map(row => [row.app_id, Number(row.n)]));
      const byId = new Map(usage.map(item => [item.app_id, item]));
      return rows.map(row => {
        const stats = byId.get(row.id);
        return { ...toRecord(row), ...(counts.has(row.id) && { failedDeliveries: counts.get(row.id) }), lastUsedAt: stats?.last_used ?? null, failures24h: Number(stats?.failures ?? 0) };
      });
    },
    async save(record) {
      ctx.assertActive?.();
      const values = {
        display_name: record.displayName, origin: record.origin, owner_id: record.ownerId,
        operations_json: JSON.stringify(record.operations), project_ids_json: JSON.stringify(record.projectIds),
        status: record.status, version: record.version,
      };
      if (record.version === 1) {
        await db.insertInto("business_apps").values({
          id: record.id, workspace_id: record.workspaceId, ...values,
        }).execute();
        return true;
      }
      const previous = await db.selectFrom("business_apps").select(["origin", "operations_json"]).where("id", "=", record.id).executeTakeFirst();
      const result = await db.updateTable("business_apps").set(values)
        .where("workspace_id", "=", record.workspaceId).where("id", "=", record.id)
        .where("status", "!=", "deleted").where("version", "=", record.version - 1).executeTakeFirst();
      if (result.numUpdatedRows !== 1n) return false;
      // Retain pending notices across credential rotation, never across revocation.
      if (previous?.origin === record.origin && record.status === "active" && record.operations.includes("task.notify")
          && record.operations.includes("task.read") && record.projectIds.length) {
        await db.updateTable("task_deliveries").set({app_version: record.version})
          .where("app_id", "=", record.id).where("app_version", "=", record.version - 1)
          .where("status", "in", ["pending", "leased", "failed"])
          .where("task_id", "in", db.selectFrom("tasks").select("id").where("project_id", "in", record.projectIds)).execute();
      }
      if (previous && JSON.parse(previous.operations_json).includes("task.notify")) {
        await db.updateTable("task_deliveries").set({status: "cancelled", lease: null})
          .where("app_id", "=", record.id).where("app_version", "<", record.version)
          .where("status", "in", ["pending", "leased", "failed"]).execute();
      }
      if (record.status === "deleted") {
        await db.deleteFrom("business_app_token_limits").where("bucket", "in", [record.id, "operation:" + record.id]).execute();
        await db.deleteFrom("business_app_requests").where("app_id", "=", record.id).execute();
        await db.deleteFrom("business_app_credentials").where("app_id", "=", record.id).execute();
      } else if (record.status === "suspended") {
        await db.deleteFrom("business_app_tokens").where("credential_digest", "in",
          db.selectFrom("business_app_credentials").select("digest").where("app_id", "=", record.id)).execute();
      }
      return true;
    },
    async countAppRequest(appId, minute, kind) {
      ctx.assertActive?.();
      let query = db.selectFrom("business_apps").select("workspace_id").where("status", "!=", "deleted");
      if (ctx.driver === "postgres") query = query.forUpdate();
      const app = appId ? await query.where("id", "=", appId).executeTakeFirst() : null;
      // Never persist unrecognized client input as a bucket or audit target.
      const key = app && appId ? appId : "unknown";
      // Keep the v76 credential counter independent from business requests.
      const bucket = kind === "operation" ? "operation:" + key : key;
      const row = await db.insertInto("business_app_token_limits").values({ bucket, minute, attempts: 1 })
        .onConflict(oc => oc.column("bucket").doUpdateSet(eb => ({
          // A delayed transaction or a slower server clock must never reopen a past window.
          minute: eb.case().when("business_app_token_limits.minute", ">", minute)
            .then(eb.ref("business_app_token_limits.minute")).else(minute).end(),
          attempts: eb.case().when("business_app_token_limits.minute", ">=", minute)
            .then(eb("business_app_token_limits.attempts", "+", 1)).else(1).end(),
        }))).returning("attempts").executeTakeFirstOrThrow();
      return { appId: app ? appId : null,
        workspaceId: (app?.workspace_id ?? null) as BusinessAppRecord["workspaceId"] | null, attempts: row.attempts };
    },
    async sourceTags(workspaceId, ids) {
      ctx.assertActive?.();
      const tags = new Map<string, import("@prood/domain").SourceTag[]>();
      for (let i = 0; i < ids.length; i += 500) {
        const rows = await db.selectFrom("task_source_links as s")
          .innerJoin("business_apps as a", "a.id", "s.app_id")
          .where("a.workspace_id", "=", workspaceId).where("s.task_id", "in", ids.slice(i, i + 500))
          .select(["s.task_id", "s.app_id", "a.display_name", "s.record_type", "s.purpose"])
          .distinct().orderBy("s.app_id").orderBy("s.record_type").orderBy("s.purpose").execute();
        for (const row of rows) {
          const items = tags.get(row.task_id) ?? [];
          items.push({ appId: row.app_id as BusinessAppRecord["id"], appName: row.display_name,
            recordType: row.record_type, purpose: row.purpose });
          tags.set(row.task_id, items);
        }
      }
      return tags;
    },
    async listTaskSources(workspaceId, taskIds, policy) {
      ctx.assertActive?.();
      const byTask: Record<string, import("@prood/domain").TaskSourceLink[]> = {};
      if (!taskIds.length) return byTask;
      const rows = await db.selectFrom("task_source_links as s")
        .innerJoin("business_apps as a", "a.id", "s.app_id")
        .innerJoin("tasks as t", "t.id", "s.task_id")
        .where("t.workspace_id", "=", workspaceId).where("t.deleted_at", "is", null)
        .where("a.workspace_id", "=", workspaceId).where("s.task_id", "in", taskIds)
        .selectAll("s").select(["a.display_name", "a.origin", "a.status"])
        .orderBy("s.app_id").orderBy("s.record_type").orderBy("s.record_id").orderBy("s.purpose").execute();
      for (const row of rows) {
        const url = normalizeTaskSourceUrl(row.url, row.origin, policy);
        if (url) (byTask[row.task_id] ??= []).push({
          appStatus: row.status, appId: row.app_id as BusinessAppRecord["id"], appName: row.display_name, url,
          recordType: row.record_type, recordId: row.record_id, recordLabel: row.record_label,
          purpose: row.purpose, sourceState: row.source_state,
        });
      }
      return byTask;
    },
    async migrateSourceOrigin(appId, previous, next, policy) {
      ctx.assertActive?.();
      // The versioned registration update holds the app lock until commit.
      // Walk the compound primary key without loading every URL into memory.
      const batchSize = 128;
      let cursor: ProodDatabase["task_source_links"] | undefined;
      while (true) {
        let query = db.selectFrom("task_source_links").selectAll().where("app_id", "=", appId)
          .orderBy("record_type").orderBy("record_id").orderBy("purpose").orderBy("task_id").limit(batchSize);
        if (cursor) {
          query = query.where(sql<boolean>`(record_type, record_id, purpose, task_id) >
            (${cursor.record_type}, ${cursor.record_id}, ${cursor.purpose}, ${cursor.task_id})`);
        }
        const rows = await query.execute();
        for (const { url } of rows) {
          if (normalizeTaskSourceUrl(url, previous, policy) !== url) return false;
          // Keep the suffix literal, including double slashes, query and fragment.
          const replacement = next + url.slice(previous.length);
          if (normalizeTaskSourceUrl(replacement, next, policy) !== replacement) return false;
        }
        if (rows.length < batchSize) break;
        cursor = rows[rows.length - 1];
      }
      // Origins are canonical ASCII. Both engines use one-based substr offsets.
      await db.updateTable("task_source_links")
        .set({ url: sql<string>`${next} || substr(url, ${previous.length + 1})` })
        .where("app_id", "=", appId).execute();
      return true;
    },
    async updateSourceState(key, taskId, version, state) {
      ctx.assertActive?.();
      // The integration caller holds the registration lock until commit.
      const current = await db.selectFrom("task_source_links").select(["source_state", "source_version"])
        .where("task_id", "=", taskId).where("app_id", "=", key.appId)
        .where("record_type", "=", key.recordType).where("record_id", "=", key.recordId)
        .where("purpose", "=", key.purpose).executeTakeFirst();
      if (!current) return "missing";
      if (current.source_version === version && current.source_state !== state) return "conflict";
      if (current.source_version >= version) return "unchanged";
      const row = await db.updateTable("task_source_links").set({ source_state: state, source_version: version })
        .where("task_id", "=", taskId).where("app_id", "=", key.appId)
        .where("record_type", "=", key.recordType).where("record_id", "=", key.recordId)
        .where("purpose", "=", key.purpose).where("source_version", "<", version).executeTakeFirst();
      return row.numUpdatedRows && current.source_state !== state ? "changed" : "unchanged";
    },
    async integrationRows(app, filter) {
      ctx.assertActive?.();
      if (!app.projectIds.length) return [];
      let query = db.selectFrom("task_source_links as s").innerJoin("tasks as t", "t.id", "s.task_id")
        .innerJoin("projects as p", "p.id", "t.project_id")
        .where("s.app_id", "=", app.id).where("t.workspace_id", "=", app.workspaceId)
        .where("p.workspace_id", "=", app.workspaceId).where("p.deleted_at", "is", null)
        .where("p.id", "in", app.projectIds)
        .select(["t.id", "t.title", "p.id as projectId", "t.version", "t.due_on as dueOn",
          "t.completed_at as completedAt", "t.triage_state as triageState", "t.deleted_at as deletedAt"]).distinct();
      query = "id" in filter
        ? query.where(eb => eb.or([eb("t.id", "=", filter.id), eb.exists(
            eb.selectFrom("task_source_aliases as a").select("a.task_id")
              .whereRef("a.app_id", "=", "s.app_id").whereRef("a.task_id", "=", "s.task_id")
              .where("a.original_task_id", "=", filter.id))]))
        : "changedSince" in filter
          ? query.where("t.updated_at", ">", filter.changedSince).where("t.id", ">", filter.after)
        : query.where("s.record_type", "=", filter.recordType).where("s.record_id", "=", filter.recordId)
            .where("t.id", ">", filter.after);
      const rows = await query.orderBy("t.id").limit(101).execute();
      return rows.map(row => ({ ...row, id: row.id as import("@prood/domain").TaskPublicId,
        projectId: row.projectId as import("@prood/domain").ProjectId }));
    },
    async findOpenSource(key) {
      ctx.assertActive?.();
      // resolveToken already holds the app row lock (SQLite uses BEGIN IMMEDIATE).
      // Keep trash in this lookup so a restore cannot produce two open tasks.
      let query = db.selectFrom("task_source_links as s").innerJoin("tasks as t", "t.id", "s.task_id")
        .select("t.id").where("s.app_id", "=", key.appId)
        .where("s.record_type", "=", key.recordType).where("s.record_id", "=", key.recordId)
        .where("s.purpose", "=", key.purpose).where("t.completed_at", "is", null)
        .where("t.triage_state", "not in", ["declined", "merged"]).orderBy("t.id").limit(1);
      if (ctx.driver === "postgres") query = query.forUpdate("t");
      const row = await query.executeTakeFirst();
      return row ? row.id as import("@prood/domain").TaskPublicId : null;
    },
    async attachSource(taskId, source) {
      ctx.assertActive?.();
      await db.insertInto("task_source_links").values({
        task_id: taskId, source_version: 0, app_id: source.appId, record_type: source.recordType,
        record_id: source.recordId, purpose: source.purpose, record_label: source.recordLabel,
        url: source.url, source_state: source.sourceState,
      }).execute();
    },
    async hasLegacyGuard(appId, operation, keyDigest) {
      ctx.assertActive?.();
      return hasLegacyGuard(db, "integration", appId, operation, keyDigest);
    },
    async findReceipt(appId, operation, keyDigest, now) {
      ctx.assertActive?.();
      if (now) await db.deleteFrom("business_app_requests").where("app_id", "=", appId)
        .where("operation", "=", operation).where("key_digest", "=", keyDigest)
        .where("expires_at", "<=", now).execute();
      const row = await db.selectFrom("business_app_requests").selectAll()
        .where("app_id", "=", appId).where("operation", "=", operation)
        .where("key_digest", "=", keyDigest).executeTakeFirst();
      return row ? {
        appId, operation, keyDigest, fingerprint: row.fingerprint, requesterDigest: row.requester_digest,
        taskId: row.task_id as import("@prood/domain").TaskPublicId | null,
        result: row.result, state: row.state, version: row.task_version, expiresAt: row.expires_at,
      } : null;
    },
    async recordReceipt(receipt) {
      ctx.assertActive?.();
      if (receipt.guardUntil) await db.insertInto("legacy_replay_guards").values({
        service: "integration", principal: receipt.appId, operation: receipt.operation,
        key_digest: receipt.keyDigest, retire_at: receipt.guardUntil,
      }).execute();
      await db.insertInto("business_app_requests").values({
        ...(ctx.schemaCapabilities?.hasDedicatedReplay === false ? {} : {
          replay_format: receipt.format ?? "unknown", accepted_at: receipt.acceptedAt ?? null,
        }),
        app_id: receipt.appId, operation: receipt.operation, key_digest: receipt.keyDigest,
        fingerprint: receipt.fingerprint, requester_digest: receipt.requesterDigest, task_id: receipt.taskId, result: receipt.result,
        state: receipt.state, task_version: receipt.version, expires_at: receipt.expiresAt,
      }).execute();
    },
    async rotate(appId, digest, previousUntil) {
      ctx.assertActive?.();
      // The calling transaction already holds the versioned application row.
      await db.deleteFrom("business_app_credentials").where("app_id", "=", appId)
        .where("valid_until", "is not", null).execute();
      await db.updateTable("business_app_credentials").set({ valid_until: previousUntil })
        .where("app_id", "=", appId).where("valid_until", "is", null).execute();
      await db.insertInto("business_app_credentials").values({ digest, app_id: appId, valid_until: null }).execute();
    },
    async exchange(appId, credential, token, audience, now, expiresAt) {
      ctx.assertActive?.();
      let query = db.selectFrom("business_apps").select("id").where("id", "=", appId)
        .where("status", "=", "active");
      if (ctx.driver === "postgres") query = query.forUpdate();
      if (!await query.executeTakeFirst()) return null;
      const row = await db.selectFrom("business_app_credentials").select("valid_until")
        .where("app_id", "=", appId).where("digest", "=", credential).executeTakeFirst();
      // OAuth reports whole seconds. Do not persist a token whose advertised lifetime would be zero.
      if (!row) return null;
      if (row.valid_until !== null) {
        const remainingMs = Date.parse(row.valid_until) - Date.parse(now);
        if (!Number.isFinite(remainingMs) || remainingMs < 1000) return null;
      }
      const end = row.valid_until !== null && row.valid_until < expiresAt ? row.valid_until : expiresAt;
      await db.deleteFrom("business_app_tokens").where("credential_digest", "=", credential)
        .where("expires_at", "<=", now).execute();
      await db.insertInto("business_app_tokens").values({
        digest: token, credential_digest: credential, audience, expires_at: end,
      }).execute();
      return end;
    },
    async resolveToken(digest, audience, now) {
      ctx.assertActive?.();
      let query = db.selectFrom("business_app_tokens as t")
        .innerJoin("business_app_credentials as c", "c.digest", "t.credential_digest")
        .innerJoin("business_apps as a", "a.id", "c.app_id")
        .selectAll("a").where("t.digest", "=", digest)
        .where("t.audience", "=", audience).where("t.expires_at", ">", now)
        .where(eb => eb.or([eb("c.valid_until", "is", null), eb("c.valid_until", ">", now)]))
        .where("a.status", "=", "active");
      // Serialize concurrent requests and grant changes before consulting a receipt.
      if (ctx.driver === "postgres") query = query.forUpdate("a");
      const row = await query.executeTakeFirst();
      return row ? toRecord(row) : null;
    },
  };
}
