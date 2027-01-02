import { guardWorkerDenial } from "./rejected-write.js";
import { it, expect } from "vitest";
import { setup } from "./worker-job-harness.js";

it("37-E shows due waits and preserves unavailable review in both queues without exposing content", async () => {
  const f = await setup();
  const a = await f.job();
  const inbox = async () => {
    const response = await f.inbox();
    expect(response.status).toBe(200);
    return (await response.json()).items;
  };
  const { claimId } = await (await a.send("claim")).json();
  const reviewAt = new Date(f.clock.now().getTime() + 1000).toISOString();
  expect((await a.send("wait", { claimId, reason: "decision", reviewAt })).status).toBe(200);
  expect(await inbox()).toEqual([]);
  f.advance(1000);
  expect(await inbox()).toEqual([{ taskId: a.id, review: false, attention: "review_due" }]);
  const resumed = await (await a.send("resume", { claimId })).json();
  expect((await a.send("result", { claimId: resumed.claimId, summary: "result text" })).status).toBe(200);
  expect(await inbox()).toEqual([{ taskId: a.id, review: true, attention: null }]);
  f.block();
  expect((await f.adminRequest("/workers/stop", { all: true, reason: "emergency" })).status).toBe(200);
  expect(await inbox()).toEqual([{ taskId: a.id, review: true, attention: "worker_unavailable" }]);
  expect(await (await f.results(a.id)).json()).toMatchObject({
    duties: [],
    current: { state: "review", attention: "worker_unavailable" },
    items: [{ summary: "result text" }],
  });
  await expect(
    f.service.inbox({ ...f.actor, projectId: f.project.id, userId: crypto.randomUUID() }),
  ).rejects.toMatchObject({ status: 404 });
});
it("37-E retires returns on reassignment, completion and reopening", async () => {
  const f = await setup();
  const a = await f.job();
  const back = async (assignmentId: string) =>
    expect((await a.human({ action: "takeBack", assignmentId })).status).toBe(200);
  await back(a.assignmentId);
  expect(await (await f.results(a.id)).json()).toMatchObject({
    duties: [{ name: "Draft", worker: "Agent" }],
    current: { state: "returned" },
  });
  const next = await (await a.assign()).json();
  expect(await f.state(a.assignmentId)).toMatchObject({ state: "returned", inbox_hidden: 1 });
  expect((await (await f.inbox()).json()).items).toEqual([]);
  await back(next.assignmentId);
  expect((await (await f.inbox()).json()).items).toEqual([
    { taskId: a.id, review: false, attention: "taken_back" },
  ]);
  for (const value of [f.clock.now().toISOString(), null])
    await f.sql.updateTable("tasks").set({ completed_at: value }).where("id", "=", a.id).execute();
  expect((await (await f.inbox()).json()).items).toEqual([]);
  expect((await (await f.results(a.id)).json()).current).toBeNull();
});
it("37-E hides unavailable duties and prompts for a human first", async () => {
  const f = await setup();
  const task = await f.task();
  await f.sql.updateTable("tasks").set({ assignee_id: null }).where("id", "=", task.id).execute();
  expect(await (await f.results(task.id)).json()).toMatchObject({ needsPerson: true, duties: [] });
  await f.sql.deleteFrom("worker_grants").where("operation", "=", "result").execute();
  expect(await (await f.results(task.id)).json()).toMatchObject({ needsPerson: false, duties: [] });
});

it.each(["permission", "credential"])("37-E rejects a stale choice after loss of %s", async (loss) => {
  const f = await setup();
  const a = await f.task();
  expect((await (await f.results(a.id)).json()).duties).toHaveLength(1);
  const dutyId = f.worker.duties[0]!.id;
  if (loss === "permission")
    await f.sql
      .deleteFrom("worker_grants")
      .where("duty_id", "=", dutyId)
      .where("operation", "=", "result")
      .execute();
  else await f.sql.deleteFrom("worker_credentials").where("duty_id", "=", dutyId).execute();
  const verifyDeniedWorkerPost = await guardWorkerDenial(f.db, "assign", f.workspaceId, f.adminId, a.id);
  expect((await a.assign()).status).toBe(403);
  await verifyDeniedWorkerPost();
  expect(await (await f.results(a.id)).json()).toMatchObject({ current: null, duties: [] });
});

it.runIf(process.env.PROOD_TEST_DB === "postgres")("reads worker results while dependency edits hold task locks", async () => {
  const f = await setup();
  const a = await f.job();
  await f.sql.transaction().execute(async (tx) => {
    await tx.selectFrom("tasks").select("id").where("id", "=", a.id).forUpdate().executeTakeFirstOrThrow();
    await tx.selectFrom("projects").select("id").where("id", "=", f.project.id).forUpdate().executeTakeFirstOrThrow();
    // A lock-dependent read could never complete before this transaction releases its locks.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Worker read blocked by dependency locks")), 5000);
    });
    try {
      expect((await Promise.race([f.results(a.id), deadline])).status).toBe(200);
    } finally {
      clearTimeout(timer);
    }
  });
});
