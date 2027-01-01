import { expect, it } from "vitest";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import { guardRejectedWrite } from "../contracts/rejected-write.js";

// Synthetic rows let the comparison itself be tested without changing a real fixture.
const denial = {
  workspace_id: "workspace", actor_user_id: "member", channel: "web",
  event_type: "task.update.denied", target_id: "task", reason_code: "FORBIDDEN",
} as const;
const receipt = { ...denial, outcome: "denied", event_id: "new" };

function fixture() {
  const rows: Record<string, Record<string, unknown>[]> = {
    outbox_events: [{ ...receipt, event_id: "older" }],
  };
  const db = { kysely: {
    selectFrom(table: string) {
      const query = {
        select: () => query,
        selectAll: () => query,
        innerJoin: () => query,
        where: (_column: string, _operator: string, outcome: string) => ({
          execute: async () => (rows[table] ?? []).filter(row => row.outcome === outcome),
        }),
        execute: async () => rows[table] ?? [],
      };
      return query;
    },
  } } as unknown as KyselyBackedDatabaseClient;
  return { rows, start: () => guardRejectedWrite(db, ["tasks"], denial) };
}

it("requires exactly one new matching denial and preserves previous receipts", async () => {
  const { rows, start } = fixture();
  const verify = await start();
  const events = rows.outbox_events!;
  await expect(verify()).rejects.toThrow();
  events.push(receipt);
  await verify();
  events.push({ ...receipt, event_id: "duplicate" });
  await expect(verify()).rejects.toThrow();
  events.pop();
  events[0]!.target_id = "other";
  await expect(verify()).rejects.toThrow();
});

it.each(Object.keys(denial))("checks the new denial's %s", async key => {
  const { rows, start } = fixture();
  const verify = await start();
  rows.outbox_events!.push({ ...receipt, [key]: "different" });
  await expect(verify()).rejects.toThrow();
});

it.each(["tasks", "user_notification_preferences", "inbox_items", "email_notifications",
  "task_activity_events", "timeline_task_events", "realtime_events", "automation_deliveries",
  "workflow_deliveries", "task_deliveries", "idempotency_records", "outbox_events", "business_event_data"])(
  "checks %s even when the row count stays the same", async table => {
    const { rows, start } = fixture();
    const row = { outcome: "succeeded", status: "pending" };
    (rows[table] ??= []).push(row);
    const verify = await start();
    rows.outbox_events!.push(receipt);
    await verify();
    row.status = "changed";
    await expect(verify()).rejects.toThrow();
  },
);
