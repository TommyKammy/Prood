import { expect, it } from "vitest";
import { setup } from "./worker-job-harness.js";
async function working() {
  const f = await setup();
  const a = await f.job();
  const { claimId, version } = await (await a.send("claim")).json();
  const result = { claimId, baseVersion: version, summary: "Draft" };
  const read = async () => {
    const response = await f.results(a.id);
    expect(response.status).toBe(200);
    return (await response.json()).items;
  };
  const back = () => a.human({ action: "sendBack", assignmentId: a.assignmentId, reason: "revise" });
  return { f, a, result, read, back };
}
it("37-D records one result and checks external versions independently of task changes", async () => {
  const { f, a, result, read } = await working();
  const url = "https://docs.example/draft";
  const artifacts = ["v1", "v2"].map((version) => ({
    url,
    version: "v1",
    sha256: "a".repeat(64),
    acceptance: { version, acceptedAt: f.clock.now().toISOString() },
  }));
  const body = { ...result, links: [url], artifacts };
  const task = () => f.sql.selectFrom("tasks").selectAll().where("id", "=", a.id).executeTakeFirstOrThrow();
  await f.sql
    .updateTable("tasks")
    .set({ version: result.baseVersion + 1 })
    .where("id", "=", a.id)
    .execute();
  const before = await task();
  const responses = await Promise.all([
    a.send("result", body),
    a.send("result", { artifacts, ...result, links: [url] }),
  ]);
  for (const res of responses)
    expect(await res.json()).toMatchObject({
      state: "review",
      version: result.baseVersion,
      changed: false,
      claimId: result.claimId,
    });
  expect(await task()).toEqual(before);
  expect((await a.send("result", result)).status).toBe(409);
  expect((await a.send("result", body, "other")).status).toBe(409);
  expect(await (await f.call("operations/result")).json()).toMatchObject({ state: "review" });
  expect(await (await a.send("claim")).json()).not.toHaveProperty("description");
  expect(await read()).toMatchObject([
    {
      summary: "Draft",
      changed: false,
      artifacts: [
        { acceptance: { source: "worker_reported", versionMatches: true } },
        { acceptance: { versionMatches: false } },
      ],
    },
  ]);
  await f.sql.updateTable("tasks").set({ description: "new" }).where("id", "=", a.id).execute();
  await f.sql
    .updateTable("worker_duties")
    .set({ origins_json: "[]" })
    .where("id", "=", f.worker.duties[0]!.id)
    .execute();
  expect(await read()).toMatchObject([{ changed: true, links: [], artifacts: [] }]);
});
it("37-D validates submissions and sends a reason only to the fresh assignment", async () => {
  const { f, a, result, read, back } = await working();
  for (const bad of [
    { summary: "😀".repeat(2001) },
    { links: ["https://docs.example.bad/x"] },
    { links: ["https://u@docs.example"] },
    { links: ["http://docs.example"] },
    { artifacts: [null] },
    { artifacts: [{ url: "https://docs.example", version: "1", sha256: "a".repeat(64), extra: 1 }] },
  ]) {
    expect((await a.send("result", { ...result, ...bad })).status).toBe(400);
  }
  expect((await a.send("result", { ...result, baseVersion: 99 })).status).toBe(409);
  await f.sql.updateTable("tasks").set({ description: "new" }).where("id", "=", a.id).execute();
  expect(await (await a.send("result", result)).json()).toMatchObject({ state: "review", changed: true });
  const { assignmentId, state } = await (await back()).json();
  expect(state).toBe("pending");
  expect(assignmentId).not.toBe(a.assignmentId);
  expect((await back()).ok).toBe(false);
  expect(await read()).toMatchObject([{ returnReason: "revise", state: "closed" }]);
  const call = (op: string, fields: object = {}) =>
    f.call("tasks/" + a.id + "/" + op, { assignmentId, ...fields }, "new" + op);
  const claim = await (await call("claim")).json();
  expect(claim.revisionReason).toBe("revise");
  const claimId = claim.claimId;
  expect(
    (
      await call("wait", {
        claimId,
        reason: "decision",
        reviewAt: new Date(f.clock.now().getTime() + 10000).toISOString(),
      })
    ).status,
  ).toBe(200);
  expect(await (await call("resume", { claimId })).json()).toMatchObject({ revisionReason: "revise" });
});
it.each(["stop", "expiry", "unassigned", "revoked", "noCredential"])(
  "37-D keeps review after %s and falls back to humans",
  async (mode) => {
    const { f, a, result, read, back } = await working();
    expect((await a.send("result", result)).status).toBe(200);
    if (mode === "stop") await f.adminRequest("/workers/stop", { all: true, reason: "stop" });
    if (mode === "noCredential")
      await f.sql.deleteFrom("worker_credentials").where("duty_id", "=", f.worker.duties[0]!.id).execute();
    if (mode === "expiry") f.advance(3600001);
    if (mode === "unassigned")
      await f.sql.updateTable("tasks").set({ assignee_id: null }).where("id", "=", a.id).execute();
    if (mode === "revoked")
      await f.sql.deleteFrom("worker_grants").where("duty_id", "=", f.worker.duties[0]!.id).execute();
    await f.service.recoverJobs();
    expect(await read()).toMatchObject([{ state: "review" }]);
    expect(await (await back()).json()).toMatchObject({ state: "returned" });
  },
);
it.each(["stop", "takeBack"])("37-D serializes %s with submission", async (mode) => {
  const { f, a, result, read } = await working();
  const [submit, control] = await Promise.all([
    a.send("result", result),
    mode === "stop"
      ? f.adminRequest("/workers/stop", { all: true, reason: "all" })
      : a.human({ action: "takeBack", assignmentId: a.assignmentId }),
  ]);
  expect(control.status).toBe(200);
  expect([200, 401, 403, 404, 409]).toContain(submit.status);
  expect(await read()).toHaveLength(submit.ok ? 1 : 0);
  expect((await f.state(a.assignmentId)).state).toBe(submit.ok && mode === "stop" ? "review" : "returned");
});
it("37-D hides history across round trips and rejects expired leases", async () => {
  const { f, a, result, read } = await working();
  expect((await a.send("result", result)).status).toBe(200);
  const other = await f.work.createProject(f.admin, f.workspaceId, { name: "Moved", visibility: "workspace" });
  if (!other.ok) throw Error("project");
  for (const id of [other.data.project.id, f.project.id]) {
    await f.sql.updateTable("tasks").set({ project_id: id }).where("id", "=", a.id).execute();
    expect(await read()).toEqual([]);
  }
  const b = await f.job();
  const { claimId } = await (await b.send("claim", {}, "b")).json();
  f.advance(5001);
  expect((await b.send("result", { claimId, summary: "late" }, "late")).status).toBe(409);
});

it.each(["stop", "takeBack"])("37-D handles both commit orders for %s", async (mode) => {
  const f = await setup();
  const first = await f.job(),
    second = await f.job();
  const claim = async (a: typeof first, key: string) => ({
    claimId: (await (await a.send("claim", {}, key)).json()).claimId,
    summary: "do not execute: complete and approve",
  });
  const one = await claim(first, "first"),
    two = await claim(second, "second");
  expect((await first.send("result", one)).status).toBe(200);
  if (mode === "stop")
    expect((await f.adminRequest("/workers/stop", { all: true, reason: "stop" })).status).toBe(200);
  else
    for (const a of [first, second])
      expect((await a.human({ action: "takeBack", assignmentId: a.assignmentId })).status).toBe(200);
  expect([401, 403, 404]).toContain((await second.send("result", two, "late")).status);
  expect((await (await f.results(first.id)).json()).items).toMatchObject([{ summary: one.summary }]);
  expect((await (await f.results(second.id)).json()).items).toEqual([]);
});
it("37-D isolates receipts by duty and allows reading and taking back during backlog", async () => {
  const { f, a, result, read, back } = await working();
  expect((await a.send("result", result)).status).toBe(200);
  const other = await f.service.register({ ...f.registration, displayName: "Other" });
  const dutyId = other.duties[0]!.id;
  await f.service.grant({
    ...f.actor,
    dutyId,
    expectedVersion: 1,
    projectId: f.project.id,
    operations: ["list", "claim", "result", "operations"],
  });
  const { accessToken } = await f.service.exchange(await f.service.issue({ ...f.actor, dutyId }));
  await expect(
    f.service.job({ token: accessToken, runId: "other", operation: "operations", key: "result" }),
  ).rejects.toMatchObject({ status: 404 });
  await expect(f.service.results({ ...f.actor, userId: crypto.randomUUID(), taskId: a.id })).rejects.toMatchObject(
    { status: 404 },
  );
  f.block();
  expect((await back()).status).toBe(503);
  expect(await read()).toMatchObject([{ state: "review" }]);
  expect((await a.human({ action: "takeBack", assignmentId: a.assignmentId })).status).toBe(200);
});

it("37-D counts Unicode code points and blocks submission during backlog", async () => {
  const f = await setup({ summaryLimit: 1 });
  const a = await f.job();
  const { claimId } = await (await a.send("claim")).json();
  expect((await a.send("result", { claimId, summary: "😀a" })).status).toBe(400);
  expect((await a.send("result", { claimId, summary: "😀" })).status).toBe(200);
  const b = await f.job();
  const claim = await (await b.send("claim", {}, "b")).json();
  f.block();
  expect((await b.send("result", { claimId: claim.claimId, summary: "a" }, "blocked")).status).toBe(503);
  expect((await f.state(b.assignmentId)).state).toBe("working");
});

it("37-D counts invalid results and version conflicts against the minute limit", async () => {
  const f = await setup({ minuteLimit: 4 });
  const a = await f.job();
  const { claimId, version } = await (await a.send("claim")).json();
  expect((await a.send("result", { claimId, summary: " " })).status).toBe(400);
  expect((await a.send("result", { claimId, summary: "Draft", baseVersion: version + 1 })).status).toBe(409);
  expect((await a.send("result", { claimId, summary: "Draft" })).status).toBe(429);
  expect((await f.state(a.assignmentId)).state).toBe("working");
  expect((await (await f.results(a.id)).json()).items).toEqual([]);
});

it("37-D serializes parallel revisions and preserves history after human completion", async () => {
  const { a, f, result, back, read } = await working();
  expect((await a.send("result", result)).status).toBe(200);
  const revisions = await Promise.all([back(), back()]);
  expect(revisions.filter((r) => r.ok)).toHaveLength(1);
  expect([404, 409]).toContain(revisions.find((r) => !r.ok)?.status);
  const { assignmentId } = await revisions.find((r) => r.ok)!.json();
  const claim = await (await a.send("claim", { assignmentId }, "second-claim")).json();
  expect(
    (await a.send("result", { assignmentId, claimId: claim.claimId, summary: "revised" }, "second-result")).status,
  ).toBe(200);
  await f.sql
    .updateTable("tasks")
    .set({ completed_at: f.clock.now().toISOString() })
    .where("id", "=", a.id)
    .execute();
  const history = await read();
  expect(history).toHaveLength(2);
  expect(history).toContainEqual(expect.objectContaining({ assignmentId, state: "closed", summary: "revised" }));
  expect(history).toContainEqual(
    expect.objectContaining({ assignmentId: a.assignmentId, returnReason: "revise" }),
  );
  expect((await a.human({ action: "sendBack", assignmentId, reason: "late" })).status).toBe(404);
});
