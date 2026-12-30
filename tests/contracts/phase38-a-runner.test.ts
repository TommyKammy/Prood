import { expect, it } from "vitest";
import { setup } from "./worker-job-harness.js";

// The external runner has no operations, wait, resume or release grant.
// Only the fixture uses administrative APIs and the task store.
it.each(["submit", "stop"])("38-A four-grant runner recovers a lost claim and handles %s", async mode => {
  const f = await setup();
  await f.service.grant({
    ...f.actor, dutyId: f.worker.duties[0]!.id, projectId: f.project.id,
    operations: ["list", "claim", "renew", "result"], expectedVersion: 2,
  });
  const job = await f.job();
  const page = await (await f.call("tasks?state=pending&limit=1")).json();
  expect(page.items).toMatchObject([{ assignmentId: job.assignmentId, taskId: job.id, projectId: f.project.id }]);

  // Ignore the first response as if the connection was lost after commit.
  expect((await job.send("claim")).status).toBe(200);
  const claimed = await f.state(job.assignmentId);
  expect((await f.call("operations/claim")).status).toBe(404);
  const receipt = await (await job.send("claim")).json();
  expect(receipt).toMatchObject({ currentState: "working", claimValid: true, claimId: claimed.claim_id });
  expect(await f.state(job.assignmentId)).toEqual(claimed);
  const { claimId } = receipt;
  const renew = (key: string) => job.send("renew", { claimId }, key);
  expect(await (await renew("reconnect")).json()).toMatchObject({
    currentState: "working", claimValid: true, changed: false,
  });

  await f.sql.updateTable("tasks").set({ description: "new request", version: 2 }).where("id", "=", job.id).execute();
  expect(await (await renew("heartbeat")).json()).toMatchObject({ changed: true, baseVersion: 1 });
  const fresh = await (await job.send("claim")).json();
  expect(fresh).toMatchObject({ claimId, currentState: "working", claimValid: true, description: "new request" });
  const ack = await (await job.send("renew", {
    claimId, confirmedVersion: fresh.currentVersion, confirmedInputHash: fresh.inputHash,
  }, "confirm")).json();
  expect(ack).toMatchObject({ changed: false, baseVersion: 2, currentState: "working", claimValid: true });
  const submit = () => job.send("result", { claimId, baseVersion: ack.baseVersion, summary: "Draft for review" });
  if (mode === "stop") {
    await f.service.stop({ ...f.actor, workerIds: [f.worker.id], reason: "pilot" });
    expect((await renew("preflight")).status).toBe(401);
    // Deliberately simulate an in-flight stale client.
    expect((await submit()).status).toBe(401);
    expect((await f.state(job.assignmentId)).state).toBe("returned");
  } else {
    expect(await (await renew("preflight")).json()).toMatchObject({ changed: false, claimValid: true, currentState: "working" });
    expect((await submit()).status).toBe(200);
    expect(await (await submit()).json()).toMatchObject({ state: "review", currentState: "review", claimValid: false });
  }
  const results = await f.sql.selectFrom("worker_results").select("assignment_id")
    .where("assignment_id", "=", job.assignmentId).execute();
  expect(results).toHaveLength(mode === "stop" ? 0 : 1);
});
