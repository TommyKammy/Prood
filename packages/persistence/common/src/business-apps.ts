import type { BusinessAppRecord, TransactionRepositories } from "@prood/application";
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

export function businessApps(ctx: KyselyRepoContext): TransactionRepositories["businessApps"] {
  const db = ctx.executor;
  return {
    async list(workspaceId, id) {
      ctx.assertActive?.();
      let query = db.selectFrom("business_apps").selectAll()
        .where("workspace_id", "=", workspaceId).where("status", "!=", "deleted");
      if (id) query = query.where("id", "=", id);
      const rows = await query.orderBy("id").execute();
      return rows.map(row => ({
        id: row.id as BusinessAppRecord["id"], workspaceId, displayName: row.display_name,
        ownerId: row.owner_id as BusinessAppRecord["ownerId"], origin: row.origin,
        status: row.status, version: row.version,
        operations: JSON.parse(row.operations_json), projectIds: JSON.parse(row.project_ids_json),
      }));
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
      return result.numUpdatedRows === 1n;
    },
  };
}
