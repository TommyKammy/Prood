import { expect, it } from "vitest";
import { setup } from "./worker-job-harness.js";

it("37-H renew compares content, only advances an acknowledged live version and never repeats it", async () => {
  const f = await setup();
  const job = await f.job();
  const { claimId } = await (await job.send("claim")).json();
  const renew = (key: string, confirmedVersion?: unknown) => job.send("renew", { claimId, confirmedVersion }, key);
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
  const ack = await (await renew("ack", latest.currentVersion)).json();
  expect(ack).toMatchObject({ changed: false, baseVersion: 3, currentVersion: 3, version: 3 });
  const accepted = await state();
  expect(accepted.input_hash).not.toBe(first.input_hash);
  expect(accepted.base_version).toBe(3);
  await f.sql.updateTable("tasks").set({ title: "new title", version: 4 }).where("id", "=", job.id).execute();
  const replay = await (await renew("ack", 3)).json();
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
  const confirm = () => job.send("renew", { claimId, confirmedVersion: 2 }, "confirm");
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
