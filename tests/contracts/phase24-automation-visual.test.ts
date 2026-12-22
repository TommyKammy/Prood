import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkUseCases,
  deliverNext,
} from "@prood/application";
import type { DbDriverKind } from "@prood/contracts";
import type { AuditActorContext, UserId } from "@prood/domain";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function setupHarness() {
  let db: KyselyBackedDatabaseClient;
  if (targetDb === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-p24-sqlite-"));
    db = createSqliteDatabase({ filePath: join(dir, "prood.sqlite") });
    cleanups.push(async () => {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    });
  } else {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL is required for postgres tests");
    const schemaName = `prood_p24_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    await createPostgresSchema(connectionString, schemaName);
    db = createPostgresDatabase({ connectionString, schema: schemaName });
    cleanups.push(async () => {
      await db.close();
      await dropPostgresSchema(connectionString, schemaName);
    });
  }

  await db.migrate();
  const idGenerator = createSystemIdGenerator();
  let currentNow = new Date("2026-12-19T09:00:00.000Z");
  const clock = { now: () => currentNow };
  const setNow = (iso: string) => {
    currentNow = new Date(iso);
  };
  const realtimeHub = createRealtimeHub();
  const work = createWorkUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
  });

  const workspaceId = idGenerator.next("wks");
  const adminId = idGenerator.next("usr");
  const memberId = idGenerator.next("usr");

  await db.uow.run(async (repos) => {
    const nowIso = clock.now().toISOString();
    await repos.workspaces.create({
      id: workspaceId,
      slug: "phase24-ws",
      name: "Phase 24 WS",
      createdAt: nowIso,
    });
    for (const [id, email, name, role] of [
      [adminId, "admin@p24.test", "Admin", "admin"],
      [memberId, "member@p24.test", "Member", "member"],
    ] as const) {
      await repos.users.create({
        id,
        email,
        displayName: name,
        isInstanceAdmin: false,
        createdAt: nowIso,
      });
      await repos.memberships.create({
        id: idGenerator.next("mbr"),
        workspaceId,
        userId: id,
        role,
        createdAt: nowIso,
      });
    }
  });

  const actor = (userId: UserId): AuditActorContext => ({
    userId,
    actorType: "user",
    channel: "web",
  });

  const prjRes = await work.createProject(actor(adminId), workspaceId, {
    name: "Visual Ops",
    visibility: "workspace",
  });
  if (!prjRes.ok) throw new Error("Failed to create project");
  const project = prjRes.data.project;

  const secA = await work.createProjectSection(actor(adminId), project.id, {
    name: "Inbox Sec",
  });
  const secB = await work.createProjectSection(actor(adminId), project.id, {
    name: "Approved Sec",
  });
  if (!secA.ok || !secB.ok) throw new Error("Failed to create sections");

  async function drainDeliveries() {
    let count = 0;
    while (count < 10) {
      const processed = await deliverNext(
        { uow: db.uow, clock, idGenerator },
        workspaceId,
        async (d) => {
          const runId = idGenerator.next("out");
          await work.executeAutomation(
            d.organization,
            d.event,
            d.rule,
            runId,
            d.project,
            d.revision,
          );
          return runId;
        },
      );
      if (!processed) break;
      count += 1;
    }
    return count;
  }

  return {
    db,
    idGenerator,
    clock,
    setNow,
    work,
    workspaceId,
    adminId,
    memberId,
    admin: actor(adminId),
    member: actor(memberId),
    project,
    secA: secA.data.section,
    secB: secB.data.section,
    drainDeliveries,
  };
}

describe("Phase 24 automation visual contracts (UX-168..178)", () => {
  it("supports move_section with undo, notify_user & comment dedup, dry-run diff, preview conflicts, and pause/resume", async () => {
    const h = await setupHarness();
    const statuses = await h.db.uow.run((r) =>
      r.statuses.listByProject(h.project.id),
    );
    const todo = statuses.find((s) => s.category !== "done")!;
    const done = statuses.find((s) => s.category === "done")!;

    const def = {
      when: "manual" as const,
      apply: true,
      reversible: true,
      action: { field: "statusId" as const, value: done.id },
      extraActions: [
        { type: "move_section" as const, sectionId: h.secB.id },
        {
          type: "notify_user" as const,
          recipient: h.memberId,
          message: "Moved to approved",
        },
        {
          type: "notify_user" as const,
          recipient: h.memberId,
          message: "Moved to approved",
        },
        { type: "add_comment" as const, body: "Auto check done" },
        { type: "add_comment" as const, body: "Auto check done" },
      ],
    };

    // Preview returns conflicts + draflowCapabilities
    const preview = await h.work.manageAutomation(
      h.admin,
      h.project.id,
      "visual-rule",
      {
        op: "preview",
        revision: 0,
        delegate: h.adminId,
        definition: def,
      },
    );
    expect(preview.ok).toBe(true);
    if (preview.ok) {
      expect(preview.data.draflowCapabilities?.determinism).toBe("strict");
      expect(Array.isArray(preview.data.conflicts)).toBe(true);
    }

    const published = await h.work.manageAutomation(
      h.admin,
      h.project.id,
      "visual-rule",
      {
        op: "publish",
        revision: 0,
        delegate: h.adminId,
        definition: def,
      },
    );
    expect(published.ok).toBe(true);
    if (!published.ok) return;

    const taskRes = await h.work.createTask(h.admin, h.project.id, {
      title: "Approval Deal",
      statusId: todo.id,
      sectionId: h.secA.id,
      assigneeId: h.memberId,
    });
    if (!taskRes.ok) throw new Error("task failed");

    // Child subtask in same project should move with parent on move_section and revert on undo (Codex P2 4987851414)
    const childRes = await h.work.createTask(h.admin, h.project.id, {
      title: "Approval Deal Subtask",
      parentTaskId: taskRes.data.task.id,
      statusId: todo.id,
      sectionId: h.secA.id,
    });
    if (!childRes.ok) throw new Error("child task failed");

    // Dry-run returns beforeAfterDiff and plannedNotifications=1 (deduped)
    const sim = await h.work.simulateAutomation(
      h.admin,
      h.project.id,
      "visual-rule",
      taskRes.data.task.id,
      def,
    );
    expect(sim.ok).toBe(true);
    if (sim.ok && "plannedNotifications" in sim.data) {
      expect(sim.data.plannedNotifications).toBe(1);
      expect(sim.data.beforeAfterDiff?.some((r) => r.target === "sectionId" && r.changed)).toBe(true);
    }

    // Execute rule
    const start = await h.work.manualAutomation(
      h.admin,
      h.project.id,
      "visual-rule",
      taskRes.data.task.id,
    );
    expect(start.ok).toBe(true);
    await h.drainDeliveries();

    const after = await h.work.getTask(h.admin, taskRes.data.task.id);
    expect(after.ok).toBe(true);
    if (after.ok) {
      expect(after.data.task.statusId).toBe(done.id);
      expect(after.data.task.sectionId).toBe(h.secB.id);
    }
    const childAfter = await h.work.getTask(h.admin, childRes.data.task.id);
    expect(childAfter.ok).toBe(true);
    if (childAfter.ok) {
      expect(childAfter.data.task.sectionId).toBe(h.secB.id);
    }

    // Dedup checks: 1 notification (+ realtime inbox.created event), 1 comment
    const inboxItems = await h.db.uow.run((r) =>
      r.inboxItems.listByRecipient({
        workspaceId: h.workspaceId,
        recipientUserId: h.memberId,
      }),
    );
    expect(
      inboxItems.filter(
        (i) => i.taskId === taskRes.data.task.id && i.kind === "mention",
      ),
    ).toHaveLength(1);
    const inboxEvents = await h.db.uow.run((r) =>
      r.outbox.listByWorkspace(h.workspaceId),
    );
    expect(
      inboxEvents.some(
        (ev) =>
          ev.eventType === "inbox.created" &&
          ev.payload.recipientUserId === h.memberId &&
          ev.payload.taskId === taskRes.data.task.id &&
          ev.payload.kind === "mention",
      ),
    ).toBe(true);

    const comments = await h.db.uow.run((r) =>
      r.taskComments.listByTask(taskRes.data.task.id),
    );
    expect(comments.filter((c) => c.body === "Auto check done")).toHaveLength(1);

    // Undo restores both statusId and sectionId, and history includes notification.sent (Codex P2 4988014661)
    const hist = await h.work.automationHistory(
      h.admin,
      h.project.id,
      taskRes.data.task.id,
    );
    expect(hist.ok).toBe(true);
    if (hist.ok) {
      expect(
        hist.data.entries.some((e) => e.event === "automation.notification.sent"),
      ).toBe(true);
      const applied = hist.data.entries.find(
        (e) => e.rule === "visual-rule" && e.event === "automation.applied",
      );
      expect(applied?.actions).toContain("undo");
      const undo = await h.work.decideAutomation(
        h.admin,
        h.project.id,
        "visual-rule",
        applied!.run!,
        "undo",
      );
      expect(undo.ok).toBe(true);
    }
    const restored = await h.work.getTask(h.admin, taskRes.data.task.id);
    expect(restored.ok).toBe(true);
    if (restored.ok) {
      expect(restored.data.task.statusId).toBe(todo.id);
      expect(restored.data.task.sectionId).toBe(h.secA.id);
    }
    const childRestored = await h.work.getTask(h.admin, childRes.data.task.id);
    expect(childRestored.ok).toBe(true);
    if (childRestored.ok) {
      expect(childRestored.data.task.sectionId).toBe(h.secA.id);
    }

    // Pause and resume (UX-171)
    const stopped = await h.work.manageAutomation(
      h.admin,
      h.project.id,
      "visual-rule",
      { op: "stop", revision: published.data.revision },
    );
    expect(stopped.ok && !stopped.data.enabled).toBe(true);
    if (!stopped.ok) return;

    const resumed = await h.work.manageAutomation(
      h.admin,
      h.project.id,
      "visual-rule",
      { op: "resume", revision: stopped.data.revision },
    );
    expect(resumed.ok && resumed.data.enabled).toBe(true);
    if (!resumed.ok) return;
    expect(resumed.data.revision).toBe(stopped.data.revision + 1);

    // History query includes automation.rule.resume (Codex P2 4988014661)
    const ruleHist = await h.work.automationHistory(
      h.admin,
      h.project.id,
      undefined,
      "visual-rule",
    );
    expect(ruleHist.ok).toBe(true);
    if (ruleHist.ok) {
      expect(
        ruleHist.data.entries.some((e) => e.event === "automation.rule.resume"),
      ).toBe(true);
    }

    // Preview detects self-loop warning (UX-176)
    const loopPreview = await h.work.manageAutomation(
      h.admin,
      h.project.id,
      "self-loop-rule",
      {
        op: "preview",
        revision: 0,
        delegate: h.adminId,
        definition: {
          when: "status.changed",
          action: { field: "statusId", value: done.id },
        },
      },
    );
    expect(loopPreview.ok).toBe(true);
    if (loopPreview.ok) {
      expect(loopPreview.data.conflicts?.some((c) => c.kind === "self_loop")).toBe(true);
    }
  });

  it("routes due_reminder schedule events into due.approaching automation rules (UX-172)", async () => {
    const h = await setupHarness();
    const statuses = await h.db.uow.run((r) =>
      r.statuses.listByProject(h.project.id),
    );
    const todo = statuses.find((s) => s.category !== "done")!;
    const done = statuses.find((s) => s.category === "done")!;

    expect(
      (
        await h.work.manageAutomation(h.admin, h.project.id, "due-auto", {
          op: "publish",
          revision: 0,
          delegate: h.adminId,
          definition: {
            when: "due.approaching",
            dueTriggerKind: "due_today",
            apply: true,
            action: { field: "statusId", value: done.id },
            extraActions: [
              {
                type: "notify_user",
                recipient: "assignee",
                message: "Task is due today",
              },
            ],
          },
        })
      ).ok,
    ).toBe(true);

    const taskRes = await h.work.createTask(h.admin, h.project.id, {
      title: "Due Today Task",
      statusId: todo.id,
      assigneeId: h.memberId,
      dueOn: "2026-12-19",
    });
    if (!taskRes.ok) throw new Error("task failed");

    const schedRes = await h.work.createScheduledJob(h.admin, h.project.id, {
      name: "Due watcher",
      kind: "due_reminder",
      enabled: true,
      misfirePolicy: "fire_once",
      config: {
        kind: "due_reminder",
        triggerKinds: ["due_today"],
      },
    });
    expect(schedRes.ok).toBe(true);

    h.setNow("2026-12-19T12:00:00.000Z");
    await h.work.runDueScheduledJobOnce({
      workerId: "w-p24",
    });
    await h.drainDeliveries();

    const after = await h.work.getTask(h.admin, taskRes.data.task.id);
    expect(after.ok).toBe(true);
    if (after.ok) {
      expect(after.data.task.statusId).toBe(done.id);
    }

    const opts = await h.work.automationOptions(h.admin, h.project.id);
    expect(opts.ok).toBe(true);
    if (opts.ok) {
      expect(opts.data.sections.some((s) => s.id === h.secB.id)).toBe(true);
      const dueJob = opts.data.schedules.find((j) => j.kind === "due_reminder");
      expect(dueJob?.triggerKinds).toEqual(["due_today"]);
    }

    // Disabled assignee must be ineligible during dry-run notification simulation (Codex P2 4987851425)
    await h.db.uow.run((r) =>
      r.users.setDisabled(
        h.memberId,
        "2026-12-19T10:00:00.000Z",
        "2026-12-19T10:00:00.000Z",
      ),
    );
    const simDisabled = await h.work.simulateAutomation(
      h.admin,
      h.project.id,
      "notify-disabled",
      taskRes.data.task.id,
      {
        when: "manual",
        apply: true,
        action: { field: "statusId", value: done.id },
        extraActions: [
          {
            type: "notify_user",
            recipient: "assignee",
            message: "Should be skipped for disabled user",
          },
        ],
      },
    );
    expect(simDisabled.ok).toBe(true);
    if (simDisabled.ok && "plannedNotifications" in simDisabled.data) {
      expect(simDisabled.data.plannedNotifications).toBe(0);
      expect(
        simDisabled.data.actions.find((a) => a.type === "notify_user")?.status,
      ).toBe("would_skip");
    }

    // History returns diagnostic metadata on skipped entries (UX-175)
    const simNoDue = await h.work.createTask(h.admin, h.project.id, {
      title: "No Due Task",
      statusId: todo.id,
    });
    if (!simNoDue.ok) throw new Error("simNoDue failed");
    const simRes = await h.work.simulateAutomation(
      h.admin,
      h.project.id,
      "due-auto",
      simNoDue.data.task.id,
      {
        when: "due.approaching",
        dueTriggerKind: "due_today",
        apply: true,
        action: { field: "statusId", value: done.id },
      },
    );
    expect(simRes.ok).toBe(true);
    if (simRes.ok) {
      expect(simRes.data.status).toBe("skipped");
      expect(simRes.data.reason).toBe("no_due_date");
    }

    // Two move_section actions on an unsectioned parent + child must preserve null original section on undo (Codex P2 4987891375)
    const unsecParent = await h.work.createTask(h.admin, h.project.id, {
      title: "Unsectioned Parent",
      statusId: todo.id,
      sectionId: null,
    });
    if (!unsecParent.ok) throw new Error("unsecParent failed");
    const unsecChild = await h.work.createTask(h.admin, h.project.id, {
      title: "Unsectioned Child",
      parentTaskId: unsecParent.data.task.id,
      statusId: todo.id,
      sectionId: null,
    });
    if (!unsecChild.ok) throw new Error("unsecChild failed");

    const doubleMoveDef = {
      when: "manual" as const,
      apply: true,
      reversible: true,
      action: { field: "statusId" as const, value: done.id },
      extraActions: [
        { type: "move_section" as const, sectionId: h.secA.id },
        { type: "move_section" as const, sectionId: h.secB.id },
      ],
    };
    const dmPrev = await h.work.manageAutomation(h.admin, h.project.id, "double-move", {
      op: "preview",
      revision: 0,
      delegate: h.adminId,
      definition: doubleMoveDef,
    });
    expect(dmPrev.ok).toBe(true);
    if (!dmPrev.ok) return;
    const dmPub = await h.work.manageAutomation(h.admin, h.project.id, "double-move", {
      op: "publish",
      revision: 0,
      delegate: h.adminId,
      definition: doubleMoveDef,
    });
    expect(dmPub.ok).toBe(true);
    const dmRun = await h.work.manualAutomation(
      h.admin,
      h.project.id,
      "double-move",
      unsecParent.data.task.id,
    );
    expect(dmRun.ok).toBe(true);
    if (!dmRun.ok) return;
    await h.drainDeliveries();

    const childAfterDoubleMove = await h.work.getTask(h.admin, unsecChild.data.task.id);
    expect(childAfterDoubleMove.ok).toBe(true);
    if (childAfterDoubleMove.ok) {
      expect(childAfterDoubleMove.data.task.sectionId).toBe(h.secB.id);
    }

    const dmHist = await h.work.automationHistory(
      h.admin,
      h.project.id,
      unsecParent.data.task.id,
    );
    expect(dmHist.ok).toBe(true);
    if (!dmHist.ok) return;
    const dmApplied = dmHist.data.entries.find(
      (e) => e.rule === "double-move" && e.event === "automation.applied",
    );
    expect(dmApplied?.actions).toContain("undo");
    const dmUndo = await h.work.decideAutomation(
      h.admin,
      h.project.id,
      "double-move",
      dmApplied!.run!,
      "undo",
    );
    expect(dmUndo.ok).toBe(true);

    const parentAfterUndo = await h.work.getTask(h.admin, unsecParent.data.task.id);
    const childAfterUndo = await h.work.getTask(h.admin, unsecChild.data.task.id);
    expect(parentAfterUndo.ok).toBe(true);
    expect(childAfterUndo.ok).toBe(true);
    if (parentAfterUndo.ok && childAfterUndo.ok) {
      expect(parentAfterUndo.data.task.sectionId).toBeNull();
      expect(childAfterUndo.data.task.sectionId).toBeNull();
    }
  });

  it("rejects section undo when new descendants appear and previews resume with original delegate (Codex P2 4987968208, 4987968215)", async () => {
    const h = await setupHarness();
    const statuses = await h.db.uow.run((r) =>
      r.statuses.listByProject(h.project.id),
    );
    const todo = statuses.find((s) => s.category !== "done")!;
    const done = statuses.find((s) => s.category === "done")!;

    // 1. Section undo must reject structural drift when a new subtask is added after move_section
    const moveDef = {
      when: "manual" as const,
      apply: true,
      reversible: true,
      action: { field: "statusId" as const, value: done.id },
      extraActions: [{ type: "move_section" as const, sectionId: h.secB.id }],
    };
    const movePub = await h.work.manageAutomation(
      h.admin,
      h.project.id,
      "move-drift",
      { op: "publish", revision: 0, delegate: h.adminId, definition: moveDef },
    );
    expect(movePub.ok).toBe(true);

    const parent = await h.work.createTask(h.admin, h.project.id, {
      title: "Parent Drift",
      statusId: todo.id,
      sectionId: h.secA.id,
    });
    if (!parent.ok) throw new Error("parent failed");

    const runRes = await h.work.manualAutomation(
      h.admin,
      h.project.id,
      "move-drift",
      parent.data.task.id,
    );
    expect(runRes.ok).toBe(true);
    await h.drainDeliveries();

    // Add a new same-project subtask after the move (inherits secB, parent version unchanged)
    const lateChild = await h.work.createTask(h.admin, h.project.id, {
      title: "Late Subtask",
      parentTaskId: parent.data.task.id,
      statusId: todo.id,
    });
    if (!lateChild.ok) throw new Error("lateChild failed");
    expect(lateChild.data.task.sectionId).toBe(h.secB.id);

    const hist = await h.work.automationHistory(
      h.admin,
      h.project.id,
      parent.data.task.id,
    );
    expect(hist.ok).toBe(true);
    if (!hist.ok) return;
    const applied = hist.data.entries.find(
      (e) => e.rule === "move-drift" && e.event === "automation.applied",
    );
    expect(applied?.run).toBeTruthy();
    expect(applied?.actions).not.toContain("undo");

    const undoRes = await h.work.decideAutomation(
      h.admin,
      h.project.id,
      "move-drift",
      applied!.run!,
      "undo",
    );
    expect(undoRes.ok).toBe(false);
    if (!undoRes.ok) {
      expect(undoRes.status).toBe(409);
    }
    const parentAfter = await h.work.getTask(h.admin, parent.data.task.id);
    const childAfter = await h.work.getTask(h.admin, lateChild.data.task.id);
    if (parentAfter.ok && childAfter.ok) {
      expect(parentAfter.data.task.sectionId).toBe(h.secB.id);
      expect(childAfter.data.task.sectionId).toBe(h.secB.id);
    }

    // 2. preview_resume validates the stored delegate rather than the resuming manager
    const manager2Id = h.idGenerator.next("usr");
    await h.db.uow.run(async (repos) => {
      const nowIso = h.clock.now().toISOString();
      await repos.users.create({
        id: manager2Id,
        email: "manager2@p24.test",
        displayName: "Manager Two",
        isInstanceAdmin: false,
        createdAt: nowIso,
      });
      await repos.memberships.create({
        id: h.idGenerator.next("mbr"),
        workspaceId: h.workspaceId,
        userId: manager2Id,
        role: "admin",
        createdAt: nowIso,
      });
    });
    const manager2: AuditActorContext = {
      userId: manager2Id,
      actorType: "user",
      channel: "web",
    };

    const approvalDef = {
      when: "manual" as const,
      apply: true,
      action: { field: "statusId" as const, value: done.id },
      extraActions: [
        { type: "request_approval" as const, approverUserId: manager2Id },
      ],
    };
    const appPub = await h.work.manageAutomation(
      h.admin,
      h.project.id,
      "approval-resume",
      { op: "publish", revision: 0, delegate: h.adminId, definition: approvalDef },
    );
    expect(appPub.ok).toBe(true);
    if (!appPub.ok) return;

    const appStop = await h.work.manageAutomation(
      h.admin,
      h.project.id,
      "approval-resume",
      { op: "stop", revision: appPub.data.revision },
    );
    expect(appStop.ok).toBe(true);
    if (!appStop.ok) return;

    // Regular preview using manager2 as delegate fails validation (approver === delegate)
    const selfPreview = await h.work.manageAutomation(
      manager2,
      h.project.id,
      "approval-resume",
      {
        op: "preview",
        revision: appStop.data.revision,
        delegate: manager2Id,
        definition: approvalDef,
      },
    );
    expect(selfPreview.ok).toBe(false);
    if (!selfPreview.ok) {
      expect(selfPreview.status).toBe(400);
    }

    // preview_resume validates against the original delegate (h.adminId) and succeeds
    const resumePreview = await h.work.manageAutomation(
      manager2,
      h.project.id,
      "approval-resume",
      {
        op: "preview_resume",
        revision: appStop.data.revision,
      },
    );
    expect(resumePreview.ok).toBe(true);
    if (resumePreview.ok) {
      expect(resumePreview.data.delegate).toBe(h.adminId);
    }

    const resumed = await h.work.manageAutomation(
      manager2,
      h.project.id,
      "approval-resume",
      { op: "resume", revision: appStop.data.revision },
    );
    expect(resumed.ok).toBe(true);
  });

  it("allows section undo when an existing child was already in the target section (Codex P2 4988014656)", async () => {
    const h = await setupHarness();
    const statuses = await h.db.uow.run((r) =>
      r.statuses.listByProject(h.project.id),
    );
    const todo = statuses.find((s) => s.category !== "done")!;
    const done = statuses.find((s) => s.category === "done")!;

    const moveDef = {
      when: "manual" as const,
      apply: true,
      reversible: true,
      action: { field: "statusId" as const, value: done.id },
      extraActions: [{ type: "move_section" as const, sectionId: h.secB.id }],
    };
    const pub = await h.work.manageAutomation(
      h.admin,
      h.project.id,
      "move-unchanged-child",
      { op: "publish", revision: 0, delegate: h.adminId, definition: moveDef },
    );
    expect(pub.ok).toBe(true);

    const parent = await h.work.createTask(h.admin, h.project.id, {
      title: "Parent In A",
      statusId: todo.id,
      sectionId: h.secA.id,
    });
    if (!parent.ok) throw new Error("parent failed");

    // Existing same-project child already placed in target secB before the move
    const existingChild = await h.work.createTask(h.admin, h.project.id, {
      title: "Child Already In B",
      parentTaskId: parent.data.task.id,
      statusId: todo.id,
      sectionId: h.secB.id,
    });
    if (!existingChild.ok) throw new Error("existingChild failed");

    const runRes = await h.work.manualAutomation(
      h.admin,
      h.project.id,
      "move-unchanged-child",
      parent.data.task.id,
    );
    expect(runRes.ok).toBe(true);
    await h.drainDeliveries();

    const hist = await h.work.automationHistory(
      h.admin,
      h.project.id,
      parent.data.task.id,
    );
    expect(hist.ok).toBe(true);
    if (!hist.ok) return;
    const applied = hist.data.entries.find(
      (e) => e.rule === "move-unchanged-child" && e.event === "automation.applied",
    );
    expect(applied?.actions).toContain("undo");

    const undoRes = await h.work.decideAutomation(
      h.admin,
      h.project.id,
      "move-unchanged-child",
      applied!.run!,
      "undo",
    );
    expect(undoRes.ok).toBe(true);

    const parentAfter = await h.work.getTask(h.admin, parent.data.task.id);
    const childAfter = await h.work.getTask(h.admin, existingChild.data.task.id);
    if (parentAfter.ok && childAfter.ok) {
      expect(parentAfter.data.task.sectionId).toBe(h.secA.id);
      expect(childAfter.data.task.sectionId).toBe(h.secB.id);
    }

    // move_section followed by create_subtask in the same run must still allow undo (Codex P2 4988056007)
    const moveAndSubtaskDef = {
      when: "manual" as const,
      apply: true,
      reversible: true,
      action: { field: "statusId" as const, value: done.id },
      extraActions: [
        { type: "move_section" as const, sectionId: h.secB.id },
        { type: "create_subtask" as const, title: "Follow-up Subtask" },
      ],
    };
    const msPub = await h.work.manageAutomation(
      h.admin,
      h.project.id,
      "move-then-subtask",
      {
        op: "publish",
        revision: 0,
        delegate: h.adminId,
        definition: moveAndSubtaskDef,
      },
    );
    expect(msPub.ok).toBe(true);
    const msParent = await h.work.createTask(h.admin, h.project.id, {
      title: "Parent For Subtask Rule",
      statusId: todo.id,
      sectionId: h.secA.id,
    });
    if (!msParent.ok) throw new Error("msParent failed");
    const msRun = await h.work.manualAutomation(
      h.admin,
      h.project.id,
      "move-then-subtask",
      msParent.data.task.id,
    );
    expect(msRun.ok).toBe(true);
    await h.drainDeliveries();

    const msHist = await h.work.automationHistory(
      h.admin,
      h.project.id,
      msParent.data.task.id,
    );
    expect(msHist.ok).toBe(true);
    if (!msHist.ok) return;
    const msApplied = msHist.data.entries.find(
      (e) => e.rule === "move-then-subtask" && e.event === "automation.applied",
    );
    expect(msApplied?.actions).toContain("undo");
    const msUndo = await h.work.decideAutomation(
      h.admin,
      h.project.id,
      "move-then-subtask",
      msApplied!.run!,
      "undo",
    );
    expect(msUndo.ok).toBe(true);
    const msParentAfter = await h.work.getTask(h.admin, msParent.data.task.id);
    if (msParentAfter.ok) {
      expect(msParentAfter.data.task.sectionId).toBe(h.secA.id);
    }

    // automationOptions includes schedule version for re-enabling disabled schedules (Codex P2 4988056011)
    const createdSched = await h.work.createScheduledJob(h.admin, h.project.id, {
      name: "Due date automation reminders",
      kind: "due_reminder",
      enabled: false,
      misfirePolicy: "fire_once",
      config: { kind: "due_reminder", triggerKinds: ["due_today"] },
    });
    expect(createdSched.ok).toBe(true);
    const optsWithVer = await h.work.automationOptions(h.admin, h.project.id);
    expect(optsWithVer.ok).toBe(true);
    if (optsWithVer.ok) {
      const schedEntry = optsWithVer.data.schedules.find(
        (s) => s.name === "Due date automation reminders",
      );
      expect(schedEntry?.version).toBe(1);
      expect(schedEntry?.enabled).toBe(false);
    }
  });
});
