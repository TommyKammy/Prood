import { expect, it } from "vitest";
import { setup } from "./worker-job-harness.js";

it("37-H renew compares content, only advances an acknowledged live version and never repeats it", async () => {
  const f = await setup();
  const job = await f.job();
  const { claimId, inputHash } = await (await job.send("claim")).json();
  const renew = (key: string, confirmedVersion?: unknown, hash = inputHash) =>
    job.send("renew", { claimId, confirmedVersion, confirmedInputHash: confirmedVersion === undefined ? undefined : hash }, key);
  const state = () => f.state(job.assignmentId);
  const first = await state();
  f.advance(1000);
  await f.sql.updateTable("tasks").set({ progress: 25, version: 2 }).where("id", "=", job.id).execute();
  expect(await (await renew("progress")).json()).toMatchObject({
    changed: false, baseVersion: 1, currentVersion: 2, currentState: "working", claimValid: true,
  });
  expect((await state()).expires_at).not.toBe(first.expires_at);
  await f.sql.updateTable("tasks").set({ description: "revision", version: 3 }).where("id", "=", job.id).execute();
  const detected = await (await renew("check")).json();
  expect(detected).toMatchObject({ changed: true, baseVersion: 1, currentVersion: 3 });
  expect(detected).not.toHaveProperty("description");
  const before = await state();
  expect(before).toMatchObject({ base_version: 1, input_hash: first.input_hash });
  f.advance(500);
  for (const value of [null, 0, -1, 1.5, "3", true, Number.MAX_SAFE_INTEGER + 1])
    expect((await renew("invalid", value)).status).toBe(400);
  const stale = await renew("stale", 2);
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ code: "VERSION_CONFLICT" });
  expect((await renew("check", 3)).status).toBe(409);
  expect(await state()).toEqual(before);

  const latest = await (await f.call("operations/claim")).json();
  expect(latest).toMatchObject({ version: 1, currentVersion: 3, description: "revision", changed: true });
  const ack = await (await renew("ack", latest.currentVersion, latest.inputHash)).json();
  expect(ack).toMatchObject({ changed: false, baseVersion: 3, currentVersion: 3, version: 3 });
  const accepted = await state();
  expect(accepted.input_hash).not.toBe(first.input_hash);
  expect(accepted.base_version).toBe(3);
  await f.sql.updateTable("tasks").set({ title: "new title", version: 4 }).where("id", "=", job.id).execute();
  const replay = await (await renew("ack", 3, latest.inputHash)).json();
  expect(replay).toMatchObject({ changed: true, baseVersion: 3, version: 3, currentVersion: 4, expiresAt: ack.expiresAt });
  expect(await (await f.call("operations/ack")).json()).toEqual(replay);
  expect((await renew("ack", 4)).status).toBe(409);
  expect(await state()).toEqual(accepted);
  const result = { claimId, summary: "Draft", baseVersion: 3 };
  expect((await job.send("result", { ...result, baseVersion: 1 }, "old")).status).toBe(409);
  expect(await (await job.send("result", result)).json()).toMatchObject({ version: 3, changed: true });
});

it.each(["result", "release"] as const)("37-H keeps receipts without inputs after %s", async operation => {
  const f = await setup();
  const job = await f.job();
  const claim = await (await job.send("claim")).json();
  const { claimId } = claim;
  const renewal = await (await job.send("renew", { claimId })).json();
  const next = operation === "result" ? "review" : "returned";
  const body = operation === "result" ? { claimId, summary: "Draft" } : { claimId, reason: "handoff" };
  const receipt = await (await job.send(operation, body)).json();
  expect(receipt).toMatchObject({ state: next, currentState: next, claimValid: false, claimId });
  const before = await f.state(job.assignmentId);
  for (const [key, original] of [["claim", claim], ["renew", renewal]] as const) {
    for (const response of [await f.call("operations/" + key), await job.send(key, key === "claim" ? {} : { claimId })]) {
      expect(await response.json()).toEqual({
        assignmentId: job.assignmentId, state: "working", currentState: next, claimValid: false,
        claimId, version: original.version, expiresAt: original.expiresAt,
      });
    }
  }
  expect(await f.state(job.assignmentId)).toEqual(before);
});

it.each(["takeBack", "revoke", "stop", "expire"])("37-H respects current access after %s", async action => {
  const f = await setup();
  const job = await f.job();
  expect((await job.send("claim")).status).toBe(200);
  switch (action) {
    case "takeBack":
      expect((await job.human({ action, assignmentId: job.assignmentId })).status).toBe(200);
      break;
    case "revoke":
      await f.service.grant({
        ...f.actor, dutyId: f.worker.duties[0]!.id, projectId: f.project.id, operations: [], expectedVersion: 2,
      });
      break;
    case "stop":
      await f.service.stop({ ...f.actor, workerIds: [f.worker.id], reason: "stop" });
      break;
    case "expire":
      await f.sql.updateTable("ai_workers").set({ expires_at: f.clock.now().toISOString() })
        .where("id", "=", f.worker.id).execute();
      break;
  }
  for (const response of [await job.send("claim"), await f.call("operations/claim")]) {
    expect(action === "expire" ? [403, 401] : [action === "stop" ? 401 : 404]).toContain(response.status);
    const body = await response.json();
    expect(body).not.toHaveProperty("currentState");
    expect(body).not.toHaveProperty("description");
    expect(body).not.toHaveProperty("claimId");
  }
});

it("37-H serializes concurrent confirmations and audits just the fields returned on replay", async () => {
  const f = await setup();
  const job = await f.job();
  const { claimId } = await (await job.send("claim")).json();
  await f.sql.updateTable("tasks").set({ description: "updated content", version: 2 }).where("id", "=", job.id).execute();
  const before = await f.state(job.assignmentId);
  const { inputHash } = await (await job.send("claim")).json();
  const confirm = () => job.send("renew", { claimId, confirmedVersion: 2, confirmedInputHash: inputHash }, "confirm");
  const pair = await Promise.all([confirm(), confirm()]);
  const receipts = await Promise.all(pair.map(r => r.json()));
  expect(receipts[0]).toMatchObject({ baseVersion: 2, changed: false, claimValid: true });
  expect(receipts[1]).toEqual(receipts[0]);
  expect(await f.state(job.assignmentId)).toMatchObject({ version: before.version + 1, base_version: 2 });
  expect((await job.send("release", { claimId, reason: "done" })).status).toBe(200);
  const replay = await (await f.call("operations/confirm")).json();
  expect(replay).toMatchObject({ claimValid: false, currentState: "returned" });
  const audit = await f.sql.selectFrom("worker_audit").select("details_json")
    .where("operation", "=", "operations").executeTakeFirstOrThrow();
  expect(JSON.parse(audit.details_json).fields.sort()).toEqual(Object.keys(replay).sort());
  expect(audit.details_json).not.toContain("updated content");
});

it.each([false, true])("37-H rejects unseen origin changes at the same version (reconfirm: %s)", async reconfirm => {
  const f = await setup();
  const job = await f.job();
  const app = await f.work.manageBusinessApps(f.admin, f.workspaceId, { kind: "create", input: {
    displayName: "CRM", origin: "https://crm.example", ownerId: f.adminId,
    projectIds: [f.project.id], operations: ["task.read"],
  } });
  if (!app.ok) throw Error(app.code);
  const id = app.data.apps[0]!.id;
  await f.sql.insertInto("task_source_links").values({
    task_id: job.id, app_id: id, record_type: "deal", record_id: "1", purpose: "review",
    url: "https://crm.example/deals/1", record_label: null, source_state: "open", source_version: 1,
  }).execute();
  const original = await (await job.send("claim")).json();
  expect(original.sources).toEqual(["https://crm.example/deals/1"]);
  const before = await f.state(job.assignmentId);
  const moved = await f.work.manageBusinessApps(f.admin, f.workspaceId, {
    kind: "update", id, input: { expectedVersion: 1, origin: "https://new.example" },
  });
  expect(moved.ok).toBe(true);
  const latest = await (await f.call("operations/claim")).json();
  expect(latest).toMatchObject({ currentVersion: original.currentVersion, changed: true, sources: ["https://new.example/deals/1"] });
  const confirm = (confirmedInputHash: string) => job.send("renew", {
    claimId: original.claimId, confirmedVersion: original.currentVersion, confirmedInputHash,
  }, "confirm");
  f.advance(500);
  expect(original.inputHash).toMatch(/^[a-f0-9]{64}$/);
  expect(latest.inputHash).not.toBe(original.inputHash);
  for (const invalid of [
    { confirmedVersion: 1 }, { confirmedInputHash: latest.inputHash },
    { confirmedVersion: 1, confirmedInputHash: "bad" }, { confirmedVersion: 1, confirmedInputHash: null },
  ]) {
    expect((await job.send("renew", { claimId: original.claimId, ...invalid }, "invalid")).status).toBe(400);
  }
  const stale = await confirm(original.inputHash);
  expect(stale.status).toBe(409);
  expect(await f.state(job.assignmentId)).toEqual(before);
  expect(await (await job.send("renew", { claimId: original.claimId })).json()).toMatchObject({ changed: true });
  if (reconfirm) {
    expect(await (await confirm(latest.inputHash)).json()).toMatchObject({ changed: false });
    expect(await (await confirm(original.inputHash)).json()).toMatchObject({ code: "KEY_CONFLICT" });
  }
  const result = await job.send("result", { claimId: original.claimId, summary: "Draft" });
  expect(await result.json()).toMatchObject({ state: "review", changed: !reconfirm });
});

it("#196 prevents re-claim after a generation change and receipt removal", async () => {
  const f = await setup();
  const job = await f.job();
  const { generation } = await f.sql.selectFrom("replay_policy").selectAll().executeTakeFirstOrThrow();
  const key = "p1." + generation + "." + Date.now() + "." + crypto.randomUUID();
  const claim = () => job.send("claim", {}, key);
  await f.sql.updateTable("replay_policy").set({ started_at: new Date(0).toISOString() }).execute();
  const expired = "p1." + generation + "." + (Date.now() - 31 * 86400000) + "." + crypto.randomUUID();
  expect((await job.send("claim", {}, expired)).status).toBe(410);
  expect((await job.send("claim", {}, "p1.bad")).status).toBe(400);
  const first = await claim();
  expect(first.status).toBe(200);
  expect((await (await claim()).json()).claimId).toBe((await first.json()).claimId);
  await f.sql.deleteFrom("worker_operations").execute();
  await f.sql.updateTable("replay_policy").set({ generation: "a".repeat(32) }).execute();
  expect((await claim()).status).toBe(410);
  expect((await f.call("operations/" + key)).status).toBe(410);
  expect(await f.sql.selectFrom("worker_operations").selectAll().execute()).toHaveLength(0);
});

it("#196 purges worker receipts only for the deleted task", async () => {
  const f = await setup();
  const one = await f.job();
  const two = await f.job();
  const { generation } = await f.sql.selectFrom("replay_policy").selectAll().executeTakeFirstOrThrow();
  const key = () => "p1." + generation + "." + Date.now() + "." + crypto.randomUUID();
  const old = key();
  expect((await one.send("claim", {}, old)).status).toBe(200);
  expect((await two.send("claim", {}, key())).status).toBe(200);
  await f.db.uow.run(async r => {
    await r.tasks.softDeleteSubtree([one.id], f.clock.now().toISOString(), "purge");
    await r.tasks.purgeByIds([one.id], [one.id], f.project.id);
  });
  expect(await f.sql.selectFrom("worker_operations").select("assignment_id").execute())
    .toEqual([{ assignment_id: two.assignmentId }]);
  expect((await one.send("claim", {}, old)).status).toBe(404);
});

it("#196 enforces worker cutover for mutations and lookups even after cleanup", async () => {
  const f = await setup({ replayDays: 1 });
  const { scheduleDedicatedCutover } = await import("@prood/persistence-common");
  const time = (days: number) => new Date(Date.now() + days * 86400000).toISOString();
  const before = await f.job();
  expect((await before.send("claim", {}, "earlier")).status).toBe(200);
  await f.sql.updateTable("worker_operations").set({ replay_format: "unknown", accepted_at: null,
    expires_at: time(-1) }).execute();
  const t = time(31);
  await f.sql.transaction().execute(tx => scheduleDedicatedCutover(tx, f.db.driver, "worker", t));
  const policy = await (await f.app.request("/api/v1/replay-policy")).json();
  expect(policy).toMatchObject({ workerCutoverMs: Date.parse(t), integrationCutoverMs: null });
  const fresh = await f.job();
  expect((await fresh.send("claim", {}, "earlier")).status).toBe(410);
  expect((await f.call("operations/earlier")).status).toBe(410);
  const claim = await fresh.send("claim", {}, "during");
  expect(claim.status).toBe(200);
  const id = (await claim.json()).claimId;
  expect(await f.sql.selectFrom("worker_operations").selectAll().executeTakeFirstOrThrow())
    .toMatchObject({ replay_format: "legacy", accepted_at: expect.any(String) });
  await f.sql.updateTable("replay_policy").set({ worker_cutover: time(-1) }).execute();
  expect((await (await fresh.send("claim", {}, "during")).json()).claimId).toBe(id);
  expect((await f.call("operations/during")).status).toBe(200);
  expect((await f.call("operations/unknown")).status).toBe(410);
  expect((await fresh.send("renew", { claimId: id }, "new")).status).toBe(410);
  // Simulate a receipt written before reducing the window from 30 days to one.
  await f.sql.updateTable("worker_operations").set({ accepted_at: time(-2), expires_at: time(28) }).execute();
  expect((await f.call("operations/during")).status).toBe(410);
  expect((await fresh.send("claim", {}, "during")).status).toBe(410);
  await f.sql.updateTable("worker_operations").set({ accepted_at: null, replay_format: "unknown" }).execute();
  expect((await f.call("operations/during")).status).toBe(200);
  const p1 = "p1." + policy.generation + "." + Date.now() + "." + crypto.randomUUID();
  expect((await fresh.send("renew", { claimId: id }, p1)).status).toBe(200);
  await f.sql.updateTable("replay_policy").set({ worker_cutover: time(-31) }).execute();
  expect((await fresh.send("claim", {}, "during")).status).toBe(410);
  expect((await f.call("operations/during")).status).toBe(410);
  const { rotateReplayGeneration } = await import("@prood/persistence-common");
  await f.sql.transaction().execute(tx => rotateReplayGeneration(tx, f.db.driver));
  expect((await f.call("operations/" + p1)).status).toBe(410);
  expect((await fresh.send("renew", { claimId: id }, "old-after-restore")).status).toBe(410);
});
