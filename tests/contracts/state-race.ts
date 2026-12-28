import { expect } from "vitest";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";

// Use in isolated fixtures where the transition is initially possible.
export async function raceOneEvent<T>(
  db: KyselyBackedDatabaseClient, eventType: string, send: () => Promise<T>,
) {
  const count = async () => (await db.kysely.selectFrom("outbox_events").select("event_id")
    .where("outcome", "=", "succeeded").where("event_type", "=", eventType).execute()).length;
  const before = await count();
  const pair = await Promise.all([send(), send()]);
  expect(await count(), eventType).toBe(before + 1);
  return pair;
}
