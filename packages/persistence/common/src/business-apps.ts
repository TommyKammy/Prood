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
  return {
    async list(workspaceId, id) {
      ctx.assertActive?.();
      let query = db.selectFrom("business_apps").selectAll()
        .where("workspace_id", "=", workspaceId).where("status", "!=", "deleted");
      if (id) query = query.where("id", "=", id);
      const rows = await query.orderBy("id").execute();
      return rows.map(toRecord);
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
      const result = await db.updateTable("business_apps").set(values)
        .where("workspace_id", "=", record.workspaceId).where("id", "=", record.id)
        .where("status", "!=", "deleted").where("version", "=", record.version - 1).executeTakeFirst();
      if (result.numUpdatedRows !== 1n) return false;
      if (record.status === "deleted") {
        await db.deleteFrom("business_app_credentials").where("app_id", "=", record.id).execute();
      } else if (record.status === "suspended") {
        await db.deleteFrom("business_app_tokens").where("credential_digest", "in",
          db.selectFrom("business_app_credentials").select("digest").where("app_id", "=", record.id)).execute();
      }
      return true;
    },
    async countTokenRequest(appId, minute) {
      ctx.assertActive?.();
      const app = appId ? await db.selectFrom("business_apps").select("workspace_id")
        .where("id", "=", appId).where("status", "!=", "deleted").executeTakeFirst() : null;
      // Never persist unrecognized client input as a bucket or audit target.
      const bucket = app && appId ? appId : "unknown";
      const row = await db.insertInto("business_app_token_limits").values({ bucket, minute, attempts: 1 })
        .onConflict(oc => oc.column("bucket").doUpdateSet(eb => ({
          attempts: eb.case().when("business_app_token_limits.minute", "=", minute)
            .then(eb("business_app_token_limits.attempts", "+", 1)).else(1).end(), minute,
        }))).returning("attempts").executeTakeFirstOrThrow();
      return { appId: app ? appId : null,
        workspaceId: (app?.workspace_id ?? null) as BusinessAppRecord["workspaceId"] | null, attempts: row.attempts };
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
      const row = await db.selectFrom("business_app_tokens as t")
        .innerJoin("business_app_credentials as c", "c.digest", "t.credential_digest")
        .innerJoin("business_apps as a", "a.id", "c.app_id")
        .selectAll("a").where("t.digest", "=", digest)
        .where("t.audience", "=", audience).where("t.expires_at", ">", now)
        .where(eb => eb.or([eb("c.valid_until", "is", null), eb("c.valid_until", ">", now)]))
        .where("a.status", "=", "active").executeTakeFirst();
      return row ? toRecord(row) : null;
    },
  };
}
