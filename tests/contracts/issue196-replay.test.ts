import { expect, it } from "vitest";
import { readReplayWindow, replayBacklog } from "@prood/persistence-common";
import { evaluateReplayWindow, createReplayKey } from "@prood/domain";
import { randomUUID } from "node:crypto";
import { setupHarness } from "./automation-harness.js";

it("#196 persists generation and collects only settled receipts with explicit deadlines", async () => {
  const { db, adminId, workspaceId } = await setupHarness();
  const read = () => db.kysely.transaction().execute(tx => readReplayWindow(tx, db.driver));
  const initial = await read();
  expect(initial.generation).toMatch(/^[0-9a-f]{32}$/);
  expect(initial.dbNowMs).toBeGreaterThanOrEqual(initial.generationStartMs);
  await db.migrate();
  expect((await read()).generation).toBe(initial.generation);
  const now = initial.dbNowMs;
  const future = now + 86_400_000;
  const old = now - 60_000;
  const operation = "test.replay";
  const store = (key: string, expires?: number, retain = expires) =>
    db.uow.run(repos => repos.idempotency.createIfAbsent({
      actorUserId: adminId, workspaceId, projectId: null, operation, idempotencyKey: key,
      targetType: "task", targetId: "original", responseJson: '{"title":"marker"}',
      requestFingerprint: "fingerprint", createdAt: new Date(now).toISOString(),
      ...(expires !== undefined ? { replayWindow: { expiresAtMs: expires, retainUntilMs: retain! } } : {}),
    }));
  const find = (key: string) => db.uow.run(r => r.idempotency.findByKey(adminId, operation, key));
  const sweep = () => db.uow.run(r => r.retention!.collectReplayReceipts());
  await store("untouched");
  await store("live", future);
  await store("expired", old);
  await store("legacy", old, future);
  await expect(db.uow.run(async r => {
    await r.retention!.collectReplayReceipts();
    throw Error("rollback");
  })).rejects.toThrow("rollback");
  expect((await read()).collectedThroughMs).toBe(0);
  expect(await find("expired")).not.toBeNull();
  await sweep();
  expect(await find("expired")).toBeNull();
  expect(await find("legacy")).toMatchObject({
    targetId: "purged", responseJson: "{}", requestFingerprint: "purged",
  });
  for (const key of ["live", "untouched"]) expect((await find(key))?.targetId).toBe("original");
  const after = await read();
  expect(after.collectedThroughMs).toBeGreaterThanOrEqual(now);
  const key = createReplayKey(initial.generation, now, randomUUID());
  expect(evaluateReplayWindow(key, after, null).action).toBe("create");
  await sweep();
  expect((await read()).collectedThroughMs).toBe(after.collectedThroughMs);
});

it("#196 drains overflow on the next tick and preserves receipts on clock rollback", async () => {
  const { db, adminId } = await setupHarness();
  const sql = db.kysely;
  const time = "2020-01-01T00:00:00.000Z";
  const rows = Array.from({ length: 501 }, (_, i) => ({
    actor_user_id: adminId, operation: "batch", idempotency_key: String(i),
    request_fingerprint: "hash", workspace_id: null, project_id: null,
    target_type: "task", target_id: "test", response_json: "{}", created_at: time,
    replay_expires_at: time, replay_retain_until: time,
  }));
  for (let i = 0; i < rows.length; i += 50) {
    await sql.insertInto("idempotency_records").values(rows.slice(i, i + 50)).execute();
  }
  const sweep = () => db.uow.run(r => r.retention!.collectReplayReceipts());
  const backlog = () => replayBacklog(sql, db.driver);
  await sql.updateTable("replay_policy").set({ collected_through: "2099-01-01T00:00:00.000Z" }).execute();
  await sweep();
  expect(await backlog()).toEqual({ count: 501, oldest: time });
  await sql.updateTable("replay_policy").set({ collected_through: time }).execute();
  await sweep();
  expect(await backlog()).toEqual({ count: 1, oldest: time });
  await sweep();
  expect(await backlog()).toEqual({ count: 0, oldest: null });
});
