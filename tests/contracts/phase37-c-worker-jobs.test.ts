import { expect, it } from "vitest";
import { createWorkerService } from "@prood/persistence-common";
import { runAdminCli } from "@prood/server";
import { createProodWorker } from "@prood/worker";
import {setup} from "./worker-job-harness.js";

it("37-C serializes claims, waits without a lease, refreshes input and returns to humans", async () => {
  const f = await setup();
  const a = await f.job();
  const b = await f.job();
  const list = await (await f.call("tasks?limit=1&state=pending")).json();
  expect(list.items).toHaveLength(1);
  expect(list.hasMore).toBe(true);
  const next = await (await f.call("tasks?cursor=" + list.nextCursor)).json();
  expect(next.items[0].taskId).not.toBe(list.items[0].taskId);
  expect((await f.call("tasks?state=waiting&state=pending")).status).toBe(400);
  expect((await f.call("tasks?token=1")).status).toBe(400);
  const pair = await Promise.all(["one", "two"].map((k) => a.send("claim", {}, k)));
  expect(pair.map((r) => r.status).sort()).toEqual([200, 409]);
  const key = pair[0]!.ok ? "one" : "two";
  const claim = await pair.find((r) => r.ok)!.json();
  const claimId = claim.claimId;
  expect(claim.description).toBe("draft");
  expect((await (await f.call("tasks?state=working")).json()).items[0].claimId).toBe(claimId);
  expect((await a.send("renew", { claimId })).status).toBe(200);
  expect((await a.send("renew", { claimId }, key)).status).toBe(409);
  expect((await a.send("wait", { claimId, reason: "decision", reviewAt: "2099-01-01T00:00:00Z" })).status).toBe(
    400,
  );
  const reviewAt = new Date(f.clock.now().getTime() + 1000).toISOString();
  expect((await a.send("wait", { claimId, reason: "decision", reviewAt })).status).toBe(200);
  f.advance(10000);
  await f.service.recoverJobs();
  expect((await (await f.call("tasks?state=waiting")).json()).items[0].reviewAt).toBe(reviewAt);
  expect((await a.human({ action: "answer", assignmentId: a.assignmentId, claimId, answer: "go" })).status).toBe(
    200,
  );
  await f.sql.updateTable("tasks").set({ version: 2, progress: 50 }).where("id", "=", a.id).execute();
  expect(await (await f.call("operations/" + key)).json()).toMatchObject({ currentState: "waiting", claimValid: true, version: 1 });
  await f.sql
    .updateTable("tasks")
    .set({ version: 3, description: "new", assignee_id: f.adminId })
    .where("id", "=", a.id)
    .execute();
  const waiting = await (await a.send("claim", {}, key)).json();
  expect(waiting).toMatchObject({ state: "working", currentState: "waiting", claimValid: true, version: 1, claimId });
  expect(waiting).not.toHaveProperty("description");
  expect(waiting).not.toHaveProperty("answer");
  const resume = await (await a.send("resume", { claimId })).json();
  expect(resume).toMatchObject({ answer: "go", description: "new", version: 3 });
  expect(resume.claimId).not.toBe(claimId);
  for (const reply of [await a.send("claim", {}, key), await f.call("operations/" + key)]) {
    expect(await reply.json()).toEqual({
      state: "working", currentState: "working", claimId, claimValid: false,
      assignmentId: a.assignmentId, version: 1, expiresAt: claim.expiresAt,
    });
  }
  expect((await f.state(a.assignmentId)).base_version).toBe(3);
  expect((await a.send("renew", { claimId }, "stale")).status).toBe(409);
  expect((await a.send("release", { claimId: resume.claimId, reason: "done" })).status).toBe(200);
  expect((await f.state(a.assignmentId)).state).toBe("returned");
  f.block();
  expect((await b.human({ action: "takeBack", assignmentId: b.assignmentId })).status).toBe(200);
  expect((await f.state(b.assignmentId)).state).toBe("returned");
});

it.each(["lease", "registration", "owner"])("37-C automatically recovers %s without polling", async (kind) => {
  const f = await setup();
  const a = await f.job();
  const claim = await (await a.send("claim")).json();
  if (kind !== "lease") {
    expect(
      (
        await a.send("wait", {
          claimId: claim.claimId,
          reason: "decision",
          reviewAt: new Date(f.clock.now().getTime() + 5000).toISOString(),
        })
      ).status,
    ).toBe(200);
  }
  if (kind === "owner")
    await f.sql
      .updateTable("users")
      .set({ disabled_at: f.clock.now().toISOString() })
      .where("id", "=", f.approverId)
      .execute();
  f.advance(kind === "registration" ? 3600000 : 5000);
  await createProodWorker({
    uow: f.db.uow,
    clock: f.clock,
    workerId: "sweep",
    recoverWorkerJobs: f.service.recoverJobs,
  }).runRetentionOnce();
  expect(await f.state(a.assignmentId)).toMatchObject({
    state: "returned",
    claim_id: null,
    reason: kind === "lease" ? "lease_expired" : kind === "owner" ? "owner_unavailable" : "registration_expired",
  });
  expect((await a.send("renew", { claimId: claim.claimId })).ok).toBe(false);
});

it("37-C enforces both Retry-After boundaries and counts a replay only once", async () => {
  const f = await setup({ dailyLimit: 1, minuteLimit: 5 });
  const a = await f.job(),
    b = await f.job();
  expect((await a.send("claim")).status).toBe(200);
  expect((await a.send("claim")).status).toBe(200);
  f.advance(1000);
  const day = await b.send("claim", {}, "other");
  expect(day.status).toBe(429);
  expect(day.headers.get("retry-after")).toBe(String(19 * 3600 - 1));
  await f.call("tasks");
  const rate = await f.call("tasks");
  expect(rate.status).toBe(429);
  expect(rate.headers.get("retry-after")).toBe("59");
});

it("37-C stops every worker via explicit workspace scope even during backpressure", async () => {
  const f = await setup();
  await f.service.register(f.registration);
  f.block();
  expect((await f.adminRequest("/workers/stop", { all: true, reason: "all" })).status).toBe(200);
  const active = () => f.sql.selectFrom("ai_workers").select("id").where("status", "=", "active").execute();
  expect(await active()).toHaveLength(0);
  await createWorkerService(f.db, f.clock).register(f.registration);
  const before = await active();
  expect(before).toHaveLength(1);
  expect(await runAdminCli(["admin", "worker-stop", f.workspaceId, "emergency"], {
    db: f.db, writeLine: () => {},
  })).toBe(1);
  expect(await active()).toEqual(before);
  expect(
    await runAdminCli(["admin", "worker-stop", f.workspaceId, "emergency", "--all"], {
      db: f.db,
      writeLine: () => {},
    }),
  ).toBe(0);
  expect(await active()).toHaveLength(0);
});

it("37-C closes on task and project changes before restoration", async () => {
  const f = await setup();
  for (const patch of [
    { completed_at: "now" },
    { deleted_at: "now" },
    { triage_state: "pending" as const },
    { assignee_id: null },
  ]) {
    const a = await f.job();
    await f.sql.updateTable("tasks").set(patch).where("id", "=", a.id).execute();
    expect(["closed", "returned"]).toContain((await f.state(a.assignmentId)).state);
    expect((await a.send("claim", {}, a.assignmentId)).ok).toBe(false);
  }
  const b = await f.job();
  await f.sql.updateTable("projects").set({ archived_at: "now" }).where("id", "=", f.project.id).execute();
  await f.sql.updateTable("projects").set({ archived_at: null }).where("id", "=", f.project.id).execute();
  expect((await f.state(b.assignmentId)).state).toBe("closed");
});

it("37-C rejects pre-triage tasks and unassigned tasks and does not revive prior work after moves", async () => {
  const f = await setup();
  for (const change of [{ assignee_id: null }, { triage_state: "pending" as const }]) {
    const task = await f.task();
    await f.sql.updateTable("tasks").set(change).where("id", "=", task.id).execute();
    expect((await task.assign()).status).toBe(409);
  }
  const a = await f.job();
  expect((await a.send("claim")).status).toBe(200);
  const other = await f.work.createProject(f.admin, f.workspaceId, { name: "Moved", visibility: "workspace" });
  if (!other.ok) throw Error("project");
  for (const id of [other.data.project.id, f.project.id]) {
    await f.sql.updateTable("tasks").set({ project_id: id }).where("id", "=", a.id).execute();
  }
  expect((await a.send("claim")).status).toBe(404);
  expect((await f.call("operations/claim")).status).toBe(404);
  expect((await f.state(a.assignmentId)).state).toBe("closed");
});

it("37-C prevents stale replay at lease expiry and purges expired operation metadata", async () => {
  const f = await setup({ replayDays: 1 });
  const a = await f.job();
  expect((await a.send("claim")).status).toBe(200);
  const records = () => f.sql.selectFrom("worker_operations").selectAll().execute();
  expect(await records()).toHaveLength(1);
  expect(JSON.stringify(await records())).not.toContain("draft");
  f.advance(5000);
  const replay = await (await a.send("claim")).json();
  expect(replay).toMatchObject({ currentState: "working", claimValid: false });
  expect(replay).not.toHaveProperty("description");
  expect((await a.send("renew", { claimId: replay.claimId })).status).toBe(409);
  f.advance(86400000);
  await f.service.recoverJobs();
  expect(await records()).toHaveLength(0);
});

it("binds each human answer to the current wait and never reuses an earlier answer", async () => {
  const f = await setup();
  const a = await f.job();
  const first = await (await a.send("claim")).json();
  const reviewAt = new Date(f.clock.now().getTime() + 10_000).toISOString();
  const wait = (claimId: string) => a.send("wait", { claimId, reviewAt, reason: "decision" }, "wait-" + claimId);
  const answer = (claimId: string) =>
    a.human({ action: "answer", assignmentId: a.assignmentId, claimId, answer: "approved draft" });
  expect((await wait(first.claimId)).status).toBe(200);
  expect((await answer(first.claimId)).status).toBe(200);
  const second = await (await a.send("resume", { claimId: first.claimId })).json();
  expect(second.answer).toBe("approved draft");
  expect((await wait(second.claimId)).status).toBe(200);
  expect((await f.state(a.assignmentId)).answer).toBeNull();
  expect((await answer(first.claimId)).status).toBe(409);
  expect((await answer(second.claimId)).status).toBe(200);
  const waiting = await (await f.call("operations/resume")).json();
  expect(waiting).toMatchObject({ currentState: "waiting", claimValid: true });
  expect(waiting).not.toHaveProperty("answer");
  const third = await (await a.send("resume", { claimId: second.claimId }, "resume-2")).json();
  expect(third.answer).toBe("approved draft");
});

it.each(["disabled", "removed"])(
  "returns waits when the task assignee is %s but the worker owner is active",
  async (kind) => {
    const f = await setup();
    const a = await f.job();
    const { claimId } = await (await a.send("claim")).json();
    const reviewAt = new Date(f.clock.now().getTime() + 30_000).toISOString();
    expect((await a.send("wait", { claimId, reviewAt, reason: "decision" })).status).toBe(200);
    await f.sql.updateTable("tasks").set({ assignee_id: f.salesId }).where("id", "=", a.id).execute();
    await f.service.recoverJobs();
    expect((await f.state(a.assignmentId)).state).toBe("waiting");
    if (kind === "disabled")
      await f.sql
        .updateTable("users")
        .set({ disabled_at: f.clock.now().toISOString() })
        .where("id", "=", f.salesId)
        .execute();
    else
      await f.sql
        .deleteFrom("workspace_memberships")
        .where("user_id", "=", f.salesId)
        .where("workspace_id", "=", f.workspaceId)
        .execute();
    await f.service.recoverJobs();
    expect(await f.state(a.assignmentId)).toMatchObject({
      state: "returned",
      claim_id: null,
      review_at: null,
      reason: "assignee_unavailable",
    });
    expect((await f.call("tasks")).status).toBe(200);
  },
);

it("caps an advertised lease at registration expiry and rejects a non-ISO review date", async () => {
  const f = await setup({ leaseSeconds: 7200 });
  const a = await f.job();
  const claim = await (await a.send("claim")).json();
  expect(claim.expiresAt).toBe(f.registration.expiresAt);
  expect(
    (await a.send("wait", { claimId: claim.claimId, reason: "decision", reviewAt: "Dec 20 2026 15:00 Z" })).status,
  ).toBe(400);
});

it("runs unrelated retention checkpoints even when assignment recovery fails", async () => {
  const f = await setup();
  const worker = createProodWorker({
    uow: f.db.uow,
    clock: f.clock,
    workerId: "sweep",
    onError: () => {},
    async recoverWorkerJobs() {
      throw Error("unavailable");
    },
  });
  await expect(worker.runRetentionOnce()).rejects.toThrow("Worker assignment recovery failed");
  expect(await f.db.uow.run(repos => repos.retention!.progress())).toMatchObject({
    lastSuccess: f.clock.now().toISOString(),
  });
});
