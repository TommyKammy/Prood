import { it, expect } from "vitest";
import { setup } from "./worker-job-harness.js";
import { observeSubmissions, readPilotAudit } from "../worker-reconciliation.js";

it.each(["stop", "revoke"])("38-F reconciles replay and denied submissions after %s", async (mode) => {
  const f = await setup({ leaseSeconds: 900 });
  const dutyId = f.worker.duties[0]!.id;
  const scope = { workspaceId: f.workspaceId, workerId: f.worker.id, dutyId, projectId: f.project.id };
  await f.service.grant({
    ...f.actor,
    dutyId,
    projectId: f.project.id,
    operations: ["list", "claim", "renew", "result"],
    expectedVersion: 2,
  });
  const evidence = observeSubmissions((path, init) => f.app.request(f.origin + path, init));
  const { credential } = await f.service.issue({ ...f.actor, dutyId });
  const { accessToken } = await f.service.exchange({ credential });
  async function prepare() {
    const task = await f.job();
    const runId = crypto.randomUUID();
    const key = crypto.randomUUID();
    const invoke = (op: string, body: object, requestKey: string) =>
      evidence.request("/api/worker/v1/tasks/" + task.id + "/" + op, {
        method: "POST",
        headers: {
          authorization: "Bearer " + accessToken,
          "content-type": "application/json",
          "x-worker-run-id": runId,
          "idempotency-key": requestKey,
          traceparent:
            "00-" +
            runId.replaceAll("-", "") +
            "-" +
            crypto.randomUUID().replaceAll("-", "").slice(0, 16) +
            "-01",
        },
        body: JSON.stringify({ assignmentId: task.assignmentId, ...body }),
      });
    const claim = await invoke("claim", {}, crypto.randomUUID());
    expect(claim.status).toBe(200);
    const { claimId, version } = await claim.json();
    return {
      task,
      runId,
      send: () =>
        invoke("result", { claimId, baseVersion: version, summary: "Fictional draft for review" }, key),
    };
  }
  const first = await prepare();
  expect((await first.send()).status).toBe(200);
  expect((await first.send()).status).toBe(200);
  const second = await prepare();
  if (mode === "stop") await f.service.stop({ ...f.actor, workerIds: [f.worker.id], reason: "pilot" });
  else
    await f.service.grant({
      ...f.actor,
      dutyId,
      projectId: f.project.id,
      operations: [],
      expectedVersion: 3,
    });
  for (const attempt of [second, first])
    expect((await attempt.send()).status).toBe(mode === "stop" ? 401 : 404);
  expect((await f.state(first.task.assignmentId)).state).toBe("review");
  expect((await f.state(second.task.assignmentId)).state).toBe("returned");
  // Exercise pagination even in this small fixture.
  const audit = await readPilotAudit(f.service, { ...f.actor, limit: 3 });
  expect(
    audit.filter((row) => row.operation === "result" && row.outcome === "succeeded").map((row) => row.runId),
  ).toEqual([first.runId, first.runId]);
  const raw = await f.sql.selectFrom("worker_audit").selectAll().where("operation", "=", "result").execute();
  const denied = raw.filter((row) => JSON.parse(row.details_json).outcome === "denied");
  expect(denied.reduce((sum, row) => sum + row.attempts, 0)).toBe(2);
  for (const row of denied) {
    expect(row.worker_id).toBe(mode === "stop" ? null : f.worker.id);
    expect(row.workspace_id).toBe(mode === "stop" ? null : f.workspaceId);
  }
  const verify = () =>
    evidence.verify(f.db, scope, [
      { taskId: first.task.id, assignmentId: first.task.assignmentId, attempts: 2 },
    ]);
  await verify();
  // Negative controls in this disposable DB: same identifiers, altered evidence.
  if (mode === "stop") {
    await f.sql
      .updateTable("worker_results")
      .set({ summary: "Altered draft" })
      .where("assignment_id", "=", first.task.assignmentId)
      .execute();
    await expect(verify()).rejects.toThrow("stored draft differs from submission");
  } else {
    const accepted = raw.find(
      (row) => row.run_id === first.runId && JSON.parse(row.details_json).outcome === "succeeded",
    )!;
    await f.sql
      .updateTable("worker_audit")
      .set({ traceparent: null })
      .where("id", "=", accepted.id)
      .execute();
    await expect(verify()).rejects.toThrow("missing submission trace");
  }
});
