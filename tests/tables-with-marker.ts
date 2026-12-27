import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import { expect } from "vitest";

// Enumerate the migrated test schema including SQLite virtual and shadow tables.
// Return only table names, never the contents of credentials or other records.
export async function tablesWithMarker(
  h: { db: KyselyBackedDatabaseClient; schemaName: string | null },
  marker: string,
) {
  const db = h.db.kysely;
  const needle = marker.toLowerCase();
  function matches(value: unknown): boolean {
    const text = value instanceof Uint8Array
      ? Buffer.from(value).toString("utf8")
      : typeof value === "object" ? JSON.stringify(value) : String(value);
    return text.toLowerCase().includes(needle);
  }
  const tables = h.db.driver === "postgres"
    ? await db.withTables<{ "pg_catalog.pg_tables": { schemaname: string; tablename: string } }>()
      .selectFrom("pg_catalog.pg_tables").select("tablename as name")
      .where("schemaname", "=", h.schemaName!).execute()
    : await db.introspection.getTables();
  expect(tables.length).toBeGreaterThan(100);
  const found: string[] = [];
  for (const { name } of tables) {
    const rows = await db.selectFrom(name as never).selectAll().execute();
    if (rows.some(row => Object.values(row as Record<string, unknown>).some(matches))) found.push(name);
  }
  return found.sort();
}
