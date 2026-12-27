import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";

export async function rejectDisclosure(db: KyselyBackedDatabaseClient) {
  const ddl = (sql: string) => db.kysely.executeQuery({
    sql, parameters: [], query: { kind: "RawNode", sqlFragments: [sql], parameters: [] },
    queryId: { queryId: "test-disclosure" },
  });
  if (db.driver === "sqlite") {
    await ddl(`CREATE TRIGGER reject_disclosure BEFORE INSERT ON outbox_events
      WHEN NEW.event_type IN ('mcp.disclosure.authorized','ai.execution.dispatch_authorized')
      BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
    return () => ddl("DROP TRIGGER reject_disclosure");
  }
  await ddl(`ALTER TABLE outbox_events ADD CONSTRAINT reject_disclosure
    CHECK (event_type NOT IN ('mcp.disclosure.authorized','ai.execution.dispatch_authorized')) NOT VALID`);
  return () => ddl("ALTER TABLE outbox_events DROP CONSTRAINT reject_disclosure");
}
