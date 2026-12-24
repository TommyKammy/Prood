import { describe, expect, it } from "vitest";
import { deliverNext, type Delivery, type RuleDefinition } from "@prood/application";
import { setupHarness } from "./automation-harness.js";

async function setup() {
  const h = await setupHarness();
  const { db, work, workspaceId, admin, project, clock, idGenerator } = h;
  const open = project.statuses.find(s => s.category === "todo")!.id;
  const done = project.statuses.find(s => s.category === "done")!.id;
  const created = await work.createTask(admin, project.id, { title: "Ship", statusId: open });
  if (!created.ok) throw Error(created.code);
  const id = created.data.task.id;
  async function read() {
    const task = await db.uow.run(repos => repos.tasks.findById(id));
    if (!task) throw Error("Task missing");
    return task;
  }
  async function publish(rule: string, definition: RuleDefinition) {
    const res = await work.manageAutomation(admin, project.id, rule, {
      op: "publish", revision: 0, delegate: h.adminId, definition: { apply: true, ...definition },
    });
    if (!res.ok) throw Error(res.code);
  }
  async function execute(rule: string) {
    const deliveries: Delivery[] = [];
    const run = idGenerator.next("out");
    expect(await deliverNext({ uow: db.uow, clock, idGenerator }, workspaceId, delivery => {
      deliveries.push(delivery);
      return run;
    })).toBe(true);
    const [delivery] = deliveries;
    expect(delivery!.rule).toBe(rule);
    const apply = () => work.executeAutomation(workspaceId, delivery!.event, rule, run, project.id, delivery!.revision);
    const undo = () => work.decideAutomation(admin, project.id, rule, run, "undo");
    return { run, result: await apply(), apply, undo, delivery: delivery! };
  }
  const manual = async (rule: string) => {
    expect((await work.manualAutomation(admin, project.id, rule, id)).ok).toBe(true);
    return execute(rule);
  };
  return { ...h, open, done, id, publish, read, execute, manual };
}

describe("Phase 32-D1 completion automation", () => {
  it("routes explicit transitions, ignores timestamp edits and status-only changes, and handles bulk actions", async () => {
    const h = await setup();
    const { work, admin, id, project, open, done, read } = h;
    const onComplete = { when: "task.completed", action: { field: "statusId", value: done } } as const;
    await h.publish("finish", onComplete);
    await h.publish("resume", { when: "task.reopened", action: { field: "statusId", value: open } });
    const update = async (changes: { completedAt?: string | null; statusId?: typeof open }) =>
      expect((await work.updateTask(admin, id, { expectedVersion: (await read()).version, ...changes })).ok).toBe(true);
    await update({ statusId: done });
    expect((await read()).completedAt).toBeNull();
    await update({ statusId: open });
    expect(await h.drainDeliveries()).toBe(0);
    await update({ completedAt: "2026-12-19T04:30:00.000Z" });
    expect(await work.simulateAutomation(admin, project.id, "finish", id, { ...onComplete, apply: true }))
      .toMatchObject({ ok: true, data: { status: "prepared", before: open, after: done } });
    expect((await h.execute("finish")).result.status).toBe("applied");
    await update({ completedAt: "2026-12-19T04:40:00.000Z" });
    expect(await h.drainDeliveries()).toBe(0);
    for (const action of ["reopen", "complete"] as const) {
      expect((await work.bulkEditTasks(admin, project.id, { action, taskIds: [id] })).ok).toBe(true);
      expect(await h.drainDeliveries()).toBe(1);
      expect((await read()).statusId).toBe(action === "complete" ? done : open);
    }
    await update({ completedAt: null });
    expect((await h.execute("resume")).result.status).toBe("applied");
    expect(await read()).toMatchObject({ completedAt: null, statusId: open });
  });

  it("ignores intermediate statuses that are rolled back within a compound rule", async () => {
    const h = await setup();
    expect((await h.work.setMyTaskFollow(h.sales, h.id, { following: true }, { workspaceId: h.workspaceId })).ok).toBe(true);
    await h.publish("finish", { when: "status.changed", to: h.done,
      action: { field: "completed", value: true } });
    await h.publish("transient", { when: "manual", action: { field: "statusId", value: h.done },
      extraActions: [{ type: "set_status", statusId: h.open }] });
    expect((await h.manual("transient")).result.status).toBe("applied");
    expect(await h.drainDeliveries()).toBe(0);
    expect(await h.read()).toMatchObject({ statusId: h.open, completedAt: null });
    const inbox = await h.work.listInbox(h.sales, h.workspaceId);
    if (!inbox.ok) throw Error(inbox.code);
    expect(inbox.data.items.filter(item => item.taskId === h.id)).toEqual([]);
  });

  it("routes and previews only the final status and completion of a compound operation", async () => {
    const h = await setup();
    const sync = { when: "status.changed", from: h.open, to: h.done,
      action: { field: "assigneeId", value: h.salesId }, apply: true } as const;
    await h.publish("sync", sync);
    await h.publish("finish", { when: "manual", action: { field: "statusId", value: h.done },
      extraActions: [{ type: "set_completion", completed: true }] });
    expect((await h.manual("finish")).result.status).toBe("applied");
    for (const def of [sync, { when: "task.completed", action: sync.action, apply: true }]) {
      expect(await h.work.simulateAutomation(h.admin, h.project.id, "sync", h.id, def))
        .toMatchObject({ ok: true, data: { status: "prepared" } });
    }
    expect((await h.execute("sync")).result.status).toBe("applied");
    expect(await h.read()).toMatchObject({ statusId: h.done, assigneeId: h.salesId, completedAt: expect.any(String) });
    expect(await h.drainDeliveries()).toBe(0);
  });

  it("does not complete a task when a compound rule restores its initial custom field", async () => {
    const h = await setup();
    const created = await h.work.createCustomField({ actor: h.admin, projectId: h.project.id,
      input: { name: "Review", fieldType: "text" } });
    if (!created.ok) throw Error(created.code);
    const fieldId = created.data.field.id;
    await h.publish("finish", { when: "custom_field.changed", triggerFieldId: fieldId,
      action: { field: "completed", value: true } });
    await h.publish("transient", { when: "manual", action: { field: "customField", fieldId, value: "ok" },
      extraActions: [{ type: "set_custom_field", fieldId, value: null }] });
    expect((await h.manual("transient")).result.status).toBe("applied");
    expect(await h.drainDeliveries()).toBe(0);
    expect((await h.read()).completedAt).toBeNull();
  });

  it("previews the same transition as bulk execution, only for changed tasks", async () => {
    const h = await setup();
    const { admin, work, project, id } = h;
    for (const action of ["complete", "reopen"] as const) {
      const def = { when: action === "complete" ? "task.completed" : "task.reopened",
        action: { field: "statusId", value: h.done }, apply: true } as const;
      expect((await work.bulkEditTasks(admin, project.id, { action, taskIds: [id] })).ok).toBe(true);
      expect(await work.simulateAutomation(admin, project.id, "preview", id, def))
        .toMatchObject({ ok: true, data: { status: "prepared" } });
      expect((await work.updateTask(admin, id, {
        expectedVersion: (await h.read()).version, title: action,
      })).ok).toBe(true);
      expect(await work.simulateAutomation(admin, project.id, "preview", id, def))
        .toMatchObject({ ok: true, data: { status: "skipped" } });
    }
  });

  it("runs a two-way link once, preserves the initiating status and suppresses compensation triggers", async () => {
    const h = await setup();
    const { work, admin, id, done, read, clock } = h;
    await h.publish("finish", { when: "status.changed", to: done,
      reversible: true, action: { field: "completed", value: true } });
    await h.publish("sync", { when: "task.completed", action: { field: "statusId", value: done } });
    await h.publish("resume", { when: "task.reopened", action: { field: "statusId", value: h.open } });
    expect((await work.updateTask(admin, id, { expectedVersion: (await read()).version, statusId: done })).ok).toBe(true);
    const before = await read();
    const finish = await h.execute("finish");
    expect(finish.result.status).toBe("applied");
    expect(await read()).toMatchObject({ completedAt: clock.now().toISOString(), statusId: done, version: before.version + 1 });
    const sync = await h.execute("sync");
    expect(sync.delivery.proposal.ancestry).toEqual(["finish", "sync"]);
    expect(sync.result.status).toBe("skipped");
    expect((await finish.apply()).status).toBe("applied");
    expect((await read()).version).toBe(before.version + 1);
    expect((await finish.undo()).ok).toBe(true);
    expect(await read()).toMatchObject({ completedAt: null, statusId: done });
    expect(await h.drainDeliveries()).toBe(0);
  });

  it("terminates a contradictory complete/reopen chain and records the cycle", async () => {
    const h = await setup();
    await h.publish("resume", { when: "task.completed", action: { field: "completed", value: false } });
    await h.publish("finish", { when: "task.reopened", action: { field: "completed", value: true } });
    const task = await h.read();
    expect((await h.work.updateTask(h.admin, h.id, {
      expectedVersion: task.version, completedAt: h.clock.now().toISOString(),
    })).ok).toBe(true);
    expect(await h.drainDeliveries()).toBe(2);
    expect(await h.read()).toMatchObject({ statusId: h.open, version: task.version + 3 });
    const blocked = await h.db.uow.run(repos => repos.automation.routed(h.project.id, h.id, "resume"));
    expect(blocked).toMatchObject([{ reason: "cycle", run: null }]);
  });

  it("restores the original completion time on undo and preserves unrelated edits on conflict", async () => {
    const h = await setup();
    const { work, admin, project, id, read } = h;
    const original = "2026-10-09T01:00:00.000Z";
    expect((await work.updateTask(admin, id, { expectedVersion: (await read()).version, completedAt: original })).ok).toBe(true);
    const def = { when: "manual", apply: true, reversible: true, action: { field: "completed", value: false } } as const;
    await h.publish("resume", def);
    const before = await read();
    expect(await work.simulateAutomation(admin, project.id, "resume", id, def)).toMatchObject({
      ok: true, data: { status: "prepared", before: "true", after: "false" },
    });
    expect(await read()).toEqual(before);
    const first = await h.manual("resume");
    expect((await read()).completedAt).toBeNull();
    expect((await first.undo()).ok).toBe(true);
    expect((await read()).completedAt).toBe(original);
    const second = await h.manual("resume");
    expect((await work.updateTask(admin, id, { expectedVersion: (await read()).version, title: "Changed" })).ok).toBe(true);
    expect(await second.undo()).toMatchObject({ ok: false, status: 409 });
    expect(await read()).toMatchObject({ completedAt: null, title: "Changed" });
  });

  it("skips a pending approval atomically and never applies a stale delivery", async () => {
    const h = await setup();
    const { work, admin, id, project, read } = h;
    const def: RuleDefinition = { when: "manual", apply: true, action: { field: "statusId", value: h.done },
      extraActions: [{ type: "set_completion", completed: true }] };
    await h.publish("close", def);
    expect((await work.manualAutomation(admin, project.id, "close", id)).ok).toBe(true);
    expect((await work.updateTask(admin, id, { expectedVersion: (await read()).version, title: "Newer" })).ok).toBe(true);
    expect((await h.execute("close")).result.status).toBe("skipped");
    expect((await work.requestTaskApproval(admin, id, { approverUserId: h.approverId })).ok).toBe(true);
    const before = await read();
    expect(await work.simulateAutomation(admin, project.id, "close", id, def)).toMatchObject({
      ok: true, data: { status: "skipped", reason: "approval_pending" },
    });
    expect((await h.manual("close")).result.status).toBe("skipped");
    expect(await read()).toEqual(before);
    expect(before).toMatchObject({ completedAt: null, statusId: h.open });
    expect(await h.drainDeliveries()).toBe(0);
  });

  it("emits one follower notification and one recurrence even on replay, with no unsafe undo", async () => {
    const h = await setup();
    const { work, admin, id, read, project } = h;
    expect((await work.setMyTaskFollow(h.sales, id, { following: true }, { workspaceId: h.workspaceId })).ok).toBe(true);
    expect((await work.upsertTaskRecurrence(admin, id, {
      frequency: "daily", interval: 1, endMode: "max_occurrences", maxOccurrences: 3, enabled: true,
    })).ok).toBe(true);
    const definition: RuleDefinition = { when: "manual", apply: true, reversible: true,
      action: { field: "statusId", value: h.done }, extraActions: [{ type: "set_completion", completed: true }] };
    await h.publish("close", definition);
    await h.publish("new-task", { when: "task.created", action: { field: "assigneeId", value: h.salesId } });
    expect(await work.simulateAutomation(admin, project.id, "close", id, definition)).toMatchObject({
      ok: true, data: { actions: [{ status: "would_apply" }, { type: "set_completion", status: "would_apply" }] },
    });
    const close = await h.manual("close");
    expect(close.result.status).toBe("applied");
    expect(await read()).toMatchObject({ statusId: h.done, completedAt: h.clock.now().toISOString() });
    expect((await close.apply()).status).toBe("applied");
    expect(await close.undo()).toMatchObject({ ok: false, status: 409 });
    const spawned = await h.execute("new-task");
    expect(spawned.delivery.proposal.ancestry).toEqual(["close", "new-task"]);
    expect(spawned.result.status).toBe("applied");
    expect(await h.db.kysely.selectFrom("tasks").select("id").execute()).toHaveLength(2);
    const inbox = await work.listInbox(h.sales, h.workspaceId);
    if (!inbox.ok) throw Error(inbox.code);
    expect(inbox.data.items.filter(item => item.taskId === id).map(item => item.kind)).toEqual(["task_completed"]);
    expect((await h.manual("close")).result.status).toBe("skipped");
    expect(await h.drainDeliveries()).toBe(0);
  });
});
