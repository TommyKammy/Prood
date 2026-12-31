import { expect, it } from "vitest";
import { readReplayWindow, replayBacklog, scheduleReplayCutover } from "@prood/persistence-common";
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
  // These IDs are also used to recover business state, independent of replay age.
  const command = { workspace_id: workspaceId, command_id: "cmd", operation_id: "op",
    fingerprint: "fp", created_at: new Date(0).toISOString() };
  const approval = { ...command, command_type: "execute" as const, outcome_json: '{"status":"accepted"}' };
  const workflow = { ...command, command_type: "apply" as const, outcome_json: '{"status":"refused"}' };
  await db.kysely.insertInto("approval_command_results").values(approval).execute();
  await db.kysely.insertInto("workflow_command_results").values(workflow).execute();
  await sweep();
  await db.uow.run(async r => {
    expect(await r.approvalOperations.findCommandResult(workspaceId, "execute", "cmd"))
      .toMatchObject({ operationId: "op", fingerprint: "fp", outcomeJson: approval.outcome_json });
    expect(await r.workflowCommands.listResultsByOperation(workspaceId, "op"))
      .toMatchObject([{ commandId: "cmd", fingerprint: "fp", outcomeJson: workflow.outcome_json }]);
  });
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

it("#196 migrates once and distinguishes legacy first use from replay at cutover", async () => {
  const { db, adminId, workspaceId } = await setupHarness();
  const sql = db.kysely;
  const now = Date.now();
  const day = 86400000;
  const iso = (days: number) => new Date(now + days * day).toISOString();
  const schedule = (when: string) => sql.transaction().execute(tx => scheduleReplayCutover(tx, db.driver, when));
  const find = (key: string) => db.uow.run(r => r.idempotency.findByKey(adminId, "task.create", key));
  const store = (key: string, days: number) => db.uow.run(r => r.idempotency.createIfAbsent({
    actorUserId: adminId, workspaceId, projectId: null, operation: "task.create", idempotencyKey: key,
    requestFingerprint: "fingerprint", targetType: "task", targetId: "target", responseJson: '{"ok":true}',
    createdAt: iso(days),
  }));
  await store("recent", -2);
  await store("ancient", -35);
  await expect(schedule(iso(29))).rejects.toThrow("30 days");
  await schedule(iso(31));
  await schedule(iso(31));
  await expect(schedule(iso(32))).rejects.toThrow("already scheduled");
  expect(await find("recent")).toMatchObject({ targetId: "target" });
  await expect(find("ancient")).rejects.toMatchObject({ code: "REPLAY_EXPIRED" });
  const migrated = await sql.selectFrom("idempotency_records").selectAll().where("operation", "=", "task.create").execute();
  expect(migrated).toHaveLength(2);
  expect(migrated.every(row => row.idempotency_key.startsWith("\u0001l1:"))).toBe(true);
  expect(migrated.find(row => row.target_id === "purged")).toMatchObject({
    response_json: "{}", replay_retain_until: iso(31),
  });
  await store("before", 0);
  await sql.updateTable("replay_policy").set({ legacy_cutover: iso(-1) }).execute();
  expect(await find("recent")).toMatchObject({ targetId: "target" });
  await expect(find("missing")).rejects.toMatchObject({ code: "REPLAY_EXPIRED" });
  await expect(store("missing", 0)).rejects.toMatchObject({ code: "REPLAY_EXPIRED" });
  await sql.updateTable("replay_policy").set({ legacy_cutover: iso(-31) }).execute();
  await expect(find("recent")).rejects.toMatchObject({ code: "REPLAY_EXPIRED" });
  const generation = (await sql.selectFrom("replay_policy").select("generation").executeTakeFirstOrThrow()).generation;
  expect(await store(createReplayKey(generation, Date.now(), randomUUID()), 0)).not.toBeNull();
});

it("#196 refuses reserved legacy prefixes without leaving a partially migrated DB", async () => {
  const { db, adminId } = await setupHarness();
  const sql = db.kysely;
  await sql.insertInto("idempotency_records").values(["ordinary", "p1.old"].map(key => ({
    actor_user_id: adminId, operation: "task.create", idempotency_key: key,
    request_fingerprint: "hash", workspace_id: null, project_id: null, target_type: "task",
    target_id: "task", response_json: "{}", created_at: "2026-01-01T00:00:00.000Z",
  }))).execute();
  await expect(sql.transaction().execute(tx =>
    scheduleReplayCutover(tx, db.driver, new Date(Date.now() + 31 * 86400000).toISOString())))
    .rejects.toThrow("Reserved replay prefix");
  expect((await sql.selectFrom("replay_policy").selectAll().executeTakeFirstOrThrow()).enforce_legacy).toBe(0);
  expect(await sql.selectFrom("idempotency_records").select("idempotency_key")
    .where("operation", "=", "task.create").orderBy("idempotency_key").execute())
    .toEqual([{ idempotency_key: "ordinary" }, { idempotency_key: "p1.old" }]);
});
