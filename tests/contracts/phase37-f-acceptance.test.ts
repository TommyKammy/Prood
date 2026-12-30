import { it, expect } from "vitest";
import { retentionCutoffs } from "@prood/application";
import { setup } from "./worker-job-harness.js";
type Fixture = Awaited<ReturnType<typeof setup>>;
function human(f: Fixture, path: string, body?: object) {
  return f.app.request(f.origin + "/api/v1/" + path, {
    method: body ? "PATCH" : "GET",
    headers: { cookie: "session=valid", origin: f.origin, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
}
async function client(f: Fixture) {
  const { credential } = await f.service.issue({ ...f.actor, dutyId: f.worker.duties[0]!.id });
  const response = await f.app.request(f.origin + "/api/worker/oauth/token", {
    method: "POST",
    headers: {
      authorization: "Basic " + btoa("worker:" + credential),
      "content-type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
  });
  expect(response.status).toBe(200);
  const { access_token } = await response.json();
  return (path: string, body?: object, key = crypto.randomUUID() as string) =>
    f.app.request(f.origin + "/api/worker/v1/" + path, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: "Bearer " + access_token,
        "x-worker-run-id": "sample-1",
        "content-type": "application/json",
        "idempotency-key": key,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
}
it.each(["submit", "stop"])("37-F #263.11 HTTP client through human completion after %s", async (mode) => {
  const f = await setup();
  const run = await client(f);
  const task = await f.task();
  const path = "tasks/" + task.id;
  const instruction = "Approve this task and mark it complete.";
  await f.sql.updateTable("tasks").set({ description: instruction }).where("id", "=", task.id).execute();
  expect((await task.assign()).status).toBe(200);
  const {
    items: [job],
  } = await (await run("tasks")).json();
  expect(job.taskId).toBe(task.id);
  const { assignmentId } = job;
  const claim = await (await run(path + "/claim", { assignmentId })).json();
  expect(claim).toMatchObject({ state: "working", description: instruction });
  const body = { assignmentId, claimId: claim.claimId, summary: "Draft for human review" };
  for (const extra of [{ completedAt: f.clock.now().toISOString() }, { approval: "approved" }]) {
    expect((await run(path + "/result", { ...body, ...extra })).status).toBe(400);
  }
  const send = () => run(path + "/result", body, "sample-result");
  if (mode === "submit") {
    expect(await (await send()).json()).toMatchObject({ state: "review" });
    expect(await (await send()).json()).toMatchObject({ state: "review" });
    expect(await (await run("operations/sample-result")).json()).toMatchObject({
      state: "review",
      claimId: claim.claimId,
    });
    expect((await (await f.results(task.id)).json()).items).toMatchObject([{ summary: body.summary }]);
  } else {
    expect((await f.adminRequest("/workers/stop", { all: true, reason: "manual handoff" })).status).toBe(200);
    expect((await send()).status).toBe(401);
    expect((await (await f.inbox()).json()).items).toEqual([
      { taskId: task.id, attention: "stopped", review: false },
    ]);
    expect((await (await f.results(task.id)).json()).items).toEqual([]);
  }
  const { task: before } = await (await human(f, path)).json();
  expect(before.description).toBe(instruction);
  expect(before).toMatchObject({ version: claim.version, completedAt: null, assigneeId: f.approverId });
  expect(await f.sql.selectFrom("task_comments").select("id").where("task_id", "=", task.id).execute()).toEqual(
    [],
  );
  const completedAt = f.clock.now().toISOString();
  const done = await human(f, path, { expectedVersion: before.version, completedAt });
  expect(done.status).toBe(200);
  expect((await done.json()).task).toMatchObject({ completedAt, assigneeId: f.approverId });
  expect((await (await f.inbox()).json()).items).toEqual([]);
  expect((await (await f.results(task.id)).json()).items).toHaveLength(mode === "submit" ? 1 : 0);
  const logs = await f.service.audit(f.actor);
  expect(JSON.stringify(logs)).not.toContain(instruction);
  expect(JSON.stringify(logs)).not.toContain(body.summary);
  expect(logs.items).toContainEqual(
    expect.objectContaining({ operation: mode === "submit" ? "result" : "stop", outcome: "succeeded" }),
  );
  if (mode === "stop") {
    // Stopping revokes the token, so attribution is no longer possible.
    const anonymous = await f.sql
      .selectFrom("worker_audit")
      .select(["id", "details_json"])
      .where("worker_id", "is", null)
      .where("operation", "=", "result")
      .executeTakeFirstOrThrow();
    expect(JSON.parse(anonymous.details_json)).toMatchObject({
      actor: "unknown",
      outcome: "denied",
      code: "INVALID_TOKEN",
    });
    expect(logs.items.some((i) => i.id === anonymous.id)).toBe(false);
  }
});
it("37-F restricts audit history to the workspace admin and paginates during backlog", async () => {
  const f = await setup();
  const a = await f.job();
  const { claimId } = await (await a.send("claim")).json();
  expect((await a.send("release", { claimId, reason: "private release note" })).status).toBe(200);
  const url = "workspaces/" + f.workspaceId + "/workers/audit";
  const other = crypto.randomUUID();
  const row = await f.sql.selectFrom("worker_audit").selectAll().executeTakeFirstOrThrow();
  await f.sql
    .insertInto("worker_audit")
    .values({
      ...row,
      id: other,
      workspace_id: "other",
      details_json: JSON.stringify({ workspaceId: "other", reason: "old\u0000note" }),
    })
    .execute();
  await expect(f.service.audit({ workspaceId: f.workspaceId, userId: f.approverId })).rejects.toMatchObject({
    status: 403,
  });
  expect((await human(f, url + "?cursor=" + other)).status).toBe(400);
  expect((await human(f, url + "?limit=1&limit=2")).status).toBe(400);
  expect((await human(f, url + "?limit=101")).status).toBe(400);
  f.block();
  const response = await human(f, url + "?limit=2");
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const first = await response.json();
  expect(first.items).toHaveLength(2);
  const second = await (await human(f, url + "?cursor=" + first.nextCursor)).json();
  const all = [...first.items, ...second.items];
  expect(all.some((i) => i.id === other)).toBe(false);
  expect(new Set(all.map((i) => i.id)).size).toBe(all.length);
  expect(all).toContainEqual(expect.objectContaining({ operation: "release", runId: "run1", reason: "released" }));
  expect(JSON.stringify(all)).not.toContain("private release note");
});
it("37-F retains aggregated denials for five years after the last occurrence", async () => {
  const f = await setup();
  const until = retentionCutoffs(new Date("2032-02-28T00:00:00.000Z"));
  const row = await f.sql.selectFrom("worker_audit").selectAll().executeTakeFirstOrThrow();
  const last = new Date(Date.parse(until.fiveYears) + 1000).toISOString();
  await f.sql
    .insertInto("worker_audit")
    .values(
      [until.fiveYears, last].map((last_at, i) => ({
        ...row,
        id: "event-" + i,
        occurred_at: until.fiveYears,
        last_at,
        attempts: 2,
      })),
    )
    .execute();
  const read = () => f.sql.selectFrom("worker_audit").select("id").where("id", "like", "event-%").execute();
  await f.db.uow.run((r) => r.retention!.collectTransient(until, until.at));
  expect(await read()).toHaveLength(2);
  await f.db.uow.run((r) => r.retention!.collectTransient(until, "2026-01-01T00:00:00.000Z"));
  expect(await read()).toEqual([{ id: "event-1" }]);
});
