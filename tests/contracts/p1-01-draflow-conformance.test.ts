import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  conformanceCases,
  createRequest,
  unsupported,
} from "@draflow/host-conformance";
import {
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkflowApprovalUseCases,
  createWorkUseCases,
} from "@prood/application";
import type { DbDriverKind } from "@prood/contracts";
import type { AuditActorContext, UserId, WorkspaceId } from "@prood/domain";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
  exportPostgresSchemaSnapshot,
  importPostgresSchemaSnapshot,
} from "@prood/persistence-postgres";
import {
  backupSqliteDatabase,
  createSqliteDatabase,
  restoreSqliteDatabase,
} from "@prood/persistence-sqlite";
import { openProodConformanceHost } from "./prood-conformance-host.js";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const signal = () => new AbortController().signal;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

describe(`Draflow P1 host conformance (H1a: P1-01 + P1-02) (${targetDb})`, () => {
  for (const check of conformanceCases) {
    it(`${check.id} — ${check.title}`, async (ctx) => {
      const host = await openProodConformanceHost({
        driver: targetDb,
        allowMultiApproval: false,
      });
      try {
        const reason = unsupported(host, check);
        if (reason) {
          ctx.skip(reason);
          return;
        }
        await check.run(host);
      } finally {
        await host.close?.();
      }
    });
  }
});

async function createIsolatedDb(): Promise<{
  db: KyselyBackedDatabaseClient;
  dir: string;
  sqlitePath?: string;
  pgSchema?: string;
}> {
  const dir = mkdtempSync(join(tmpdir(), "prood-p1-01-extra-"));
  if (targetDb === "sqlite") {
    const sqlitePath = join(dir, "prood.sqlite");
    const db = createSqliteDatabase({ filePath: sqlitePath });
    await db.migrate();
    cleanups.push(async () => {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    return { db, dir, sqlitePath };
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is required when PROOD_TEST_DB=postgres");
  }
  const pgSchema = `prood_p1x_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  await createPostgresSchema(url, pgSchema);
  const db = createPostgresDatabase({ connectionString: url, schema: pgSchema });
  await db.migrate();
  cleanups.push(async () => {
    await db.close();
    await dropPostgresSchema(url, pgSchema);
    rmSync(dir, { recursive: true, force: true });
  });
  return { db, dir, pgSchema };
}

describe(`P1-01 Prood unified inbox (D1), manual-path guard, and backup/restore (${targetDb})`, () => {
  it("unifies workflow and manual approvals in inbox_items (D1) and prevents manual mutations on workflow approvals", async () => {
    const { db } = await createIsolatedDb();
    let nowMs = Date.UTC(2027, 0, 10, 9, 0, 0, 0);
    const clock = { now: () => new Date(nowMs) };
    const ids = createSystemIdGenerator();
    const work = createWorkUseCases({ uow: db.uow, idGenerator: ids, clock });
    const workflowApprovals = createWorkflowApprovalUseCases({
      uow: db.uow,
      idGenerator: ids,
      clock,
    });

    const wsId: WorkspaceId = ids.next("wks");
    const requesterId: UserId = ids.next("usr");
    const approverId: UserId = ids.next("usr");
    const nowIso = clock.now().toISOString();

    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wsId,
        slug: "p1-d1-ws",
        name: "P1 D1 Workspace",
        createdAt: nowIso,
      });
      await repos.users.create({
        id: requesterId,
        email: "req@example.com",
        displayName: "Requester",
        createdAt: nowIso,
        isInstanceAdmin: false,
      });
      await repos.users.create({
        id: approverId,
        email: "app@example.com",
        displayName: "Approver",
        createdAt: nowIso,
        isInstanceAdmin: false,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wsId,
        userId: requesterId,
        role: "admin",
        createdAt: nowIso,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wsId,
        userId: approverId,
        role: "member",
        createdAt: nowIso,
      });
    });

    const requesterActor: AuditActorContext = {
      userId: requesterId,
      actorType: "user",
      channel: "web",
    };
    const approverActor: AuditActorContext = {
      userId: approverId,
      actorType: "user",
      channel: "web",
    };

    const proj = await work.createProject(requesterActor, wsId, {
      name: "D1 Project",
      kind: "general",
      visibility: "workspace",
    });
    expect(proj.ok).toBe(true);
    if (!proj.ok) throw new Error("expected project");
    const task = await work.createTask(requesterActor, proj.data.project.id, {
      title: "D1 Task",
      dueOn: "2027-01-31",
    });
    expect(task.ok).toBe(true);
    if (!task.ok) throw new Error("expected task");

    // 1. Create a manual PR 20 approval.
    const manual = await work.requestTaskApproval(
      requesterActor,
      task.data.task.id,
      { approverUserId: approverId, note: "Manual check" },
    );
    expect(manual.ok).toBe(true);

    // 2. Create a workflow approval via Draflow ApprovalPort.
    await workflowApprovals.upsertPolicy({
      workspaceId: wsId,
      policyId: "manager-single",
      revision: 1,
      mode: "single",
      approvalMs: 86_400_000,
      approvers: [approverId],
    });
    const op = await workflowApprovals.openOperation({
      workspaceId: wsId,
      taskId: task.data.task.id,
      requesterUserId: requesterId,
      requestedDueOn: "2027-02-20",
      reason: "Vendor delay",
    });
    const port = workflowApprovals.createApprovalPort(wsId);
    const created = await port.create(
      {
        tenantId: wsId,
        operationId: op.id,
        approvalStepId: "manager",
        occurrence: 1,
        policyId: "manager-single",
        policyRevision: 1,
        runId: "run-d1",
        nodeId: "approval",
      },
      `d1:${op.id}`,
      signal(),
    );
    expect(created.status).toBe("created");
    if (created.status !== "created") throw new Error("expected created");

    // Both manual and workflow approval requests appear in the single unified inbox.
    const approverInbox = await work.listInbox(approverActor, wsId);
    expect(approverInbox.ok).toBe(true);
    if (!approverInbox.ok) throw new Error("expected inbox");
    expect(approverInbox.data.items).toHaveLength(2);
    expect(
      approverInbox.data.items.every((item) => item.kind === "approval_requested"),
    ).toBe(true);

    // Manual decide/cancel endpoints must refuse workflow approvals so receipts/outbox cannot be bypassed.
    const manualDecide = await work.decideTaskApproval(
      approverActor,
      task.data.task.id,
      created.requestId,
      { decision: "approved", note: "Bypass attempt" },
    );
    expect(manualDecide.ok).toBe(false);
    if (!manualDecide.ok) expect(manualDecide.status).toBe(409);

    const manualCancel = await work.cancelTaskApproval(
      requesterActor,
      task.data.task.id,
      created.requestId,
    );
    expect(manualCancel.ok).toBe(false);
    if (!manualCancel.ok) expect(manualCancel.status).toBe(409);

    // Approving through the workflow use case records receipt + decision event + unified inbox notification.
    nowMs += 1000;
    const answered = await workflowApprovals.answerApproval({
      workspaceId: wsId,
      actorUserId: approverId,
      requestId: created.requestId,
      answer: "approve",
      requestKey: `ans:${created.requestId}`,
    });
    expect(answered).toEqual({
      status: "accepted",
      result: "approved",
      replayed: false,
    });

    const requesterInbox = await work.listInbox(requesterActor, wsId);
    expect(requesterInbox.ok).toBe(true);
    if (!requesterInbox.ok) throw new Error("expected requester inbox");
    expect(
      requesterInbox.data.items.some(
        (item) =>
          item.kind === "approval_decided" &&
          item.approvalId === created.requestId,
      ),
    ).toBe(true);
  });

  it("publishes realtime events + hub notifications on workflow approval mutations and resolves cross-approval concurrent requestKey collisions to conflict", async () => {
    const { db } = await createIsolatedDb();
    let nowMs = Date.UTC(2027, 0, 12, 9, 0, 0, 0);
    const clock = { now: () => new Date(nowMs) };
    const ids = createSystemIdGenerator();
    const realtimeHub = createRealtimeHub();
    const work = createWorkUseCases({ uow: db.uow, idGenerator: ids, clock, realtimeHub });
    const workflowApprovals = createWorkflowApprovalUseCases({
      uow: db.uow,
      idGenerator: ids,
      clock,
      realtimeHub,
    });

    const wsId: WorkspaceId = ids.next("wks");
    const reqId: UserId = ids.next("usr");
    const appId: UserId = ids.next("usr");
    const nowIso = clock.now().toISOString();

    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wsId,
        slug: "p1-rt-ws",
        name: "P1 Realtime WS",
        createdAt: nowIso,
      });
      await repos.users.create({
        id: reqId,
        email: "rt-req@example.com",
        displayName: "RT Req",
        createdAt: nowIso,
        isInstanceAdmin: false,
      });
      await repos.users.create({
        id: appId,
        email: "rt-app@example.com",
        displayName: "RT App",
        createdAt: nowIso,
        isInstanceAdmin: false,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wsId,
        userId: reqId,
        role: "admin",
        createdAt: nowIso,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wsId,
        userId: appId,
        role: "member",
        createdAt: nowIso,
      });
    });

    let hubNotifications = 0;
    const unsubscribe = realtimeHub.subscribe(wsId, () => {
      hubNotifications += 1;
    });
    cleanups.push(async () => unsubscribe());

    const reqActor: AuditActorContext = {
      userId: reqId,
      actorType: "user",
      channel: "web",
    };
    const proj = await work.createProject(reqActor, wsId, {
      name: "RT Project",
      kind: "general",
      visibility: "workspace",
    });
    if (!proj.ok) throw new Error("expected project");
    const task = await work.createTask(reqActor, proj.data.project.id, {
      title: "RT Task",
      dueOn: "2027-01-31",
    });
    if (!task.ok) throw new Error("expected task");

    await workflowApprovals.upsertPolicy({
      workspaceId: wsId,
      policyId: "single",
      revision: 1,
      mode: "single",
      approvalMs: 60_000,
      approvers: [appId],
    });

    const op1 = await workflowApprovals.openOperation({
      workspaceId: wsId,
      taskId: task.data.task.id,
      requesterUserId: reqId,
      requestedDueOn: "2027-02-10",
    });
    const op2 = await workflowApprovals.openOperation({
      workspaceId: wsId,
      taskId: task.data.task.id,
      requesterUserId: reqId,
      requestedDueOn: "2027-02-20",
    });
    const op3 = await workflowApprovals.openOperation({
      workspaceId: wsId,
      taskId: task.data.task.id,
      requesterUserId: reqId,
      requestedDueOn: "2027-02-28",
    });

    const port = workflowApprovals.createApprovalPort(wsId);
    const req1 = await port.create(
      {
        tenantId: wsId,
        operationId: op1.id,
        approvalStepId: "manager",
        occurrence: 1,
        policyId: "single",
        policyRevision: 1,
        runId: "r1",
        nodeId: "n1",
      },
      `rt-k1:${op1.id}`,
      signal(),
    );
    const req2 = await port.create(
      {
        tenantId: wsId,
        operationId: op2.id,
        approvalStepId: "manager",
        occurrence: 1,
        policyId: "single",
        policyRevision: 1,
        runId: "r2",
        nodeId: "n1",
      },
      `rt-k2:${op2.id}`,
      signal(),
    );
    const req3 = await port.create(
      {
        tenantId: wsId,
        operationId: op3.id,
        approvalStepId: "manager",
        occurrence: 1,
        policyId: "single",
        policyRevision: 1,
        runId: "r3",
        nodeId: "n1",
      },
      `rt-k3:${op3.id}`,
      signal(),
    );
    if (
      req1.status !== "created" ||
      req2.status !== "created" ||
      req3.status !== "created"
    ) {
      throw new Error("expected created approvals");
    }

    // Concurrent answers to two DIFFERENT approvals reusing the SAME requestKey
    // must deterministically produce one 'accepted' and one 'conflict' (never throw).
    const raceOutcomes = await Promise.all([
      workflowApprovals.answerApproval({
        workspaceId: wsId,
        actorUserId: appId,
        requestId: req1.requestId,
        answer: "approve",
        requestKey: "shared-cross-approval-key",
      }),
      workflowApprovals.answerApproval({
        workspaceId: wsId,
        actorUserId: appId,
        requestId: req2.requestId,
        answer: "approve",
        requestKey: "shared-cross-approval-key",
      }),
    ]);
    expect(raceOutcomes.map((o) => o.status).sort()).toEqual([
      "accepted",
      "conflict",
    ]);

    // Advance clock to expire the remaining pending approvals (including req3).
    nowMs += 60_000;
    const expiredCount = await workflowApprovals.runExpirySweep();
    expect(expiredCount).toBe(2);

    // Realtime events must be persisted for requested, decided, and inbox.created,
    // and the realtimeHub must have been notified on commit.
    expect(hubNotifications).toBeGreaterThanOrEqual(5);
    const rtRows = await db.kysely
      .selectFrom("realtime_events")
      .select(["event_type", "target_id"])
      .where("workspace_id", "=", wsId)
      .execute();
    const rtTypes = rtRows.map((row) => row.event_type);
    expect(rtTypes).toContain("task.approval.requested");
    expect(rtTypes).toContain("task.approval.decided");
    expect(rtTypes).toContain("inbox.created");
    expect(
      rtRows.filter(
        (row) =>
          row.event_type === "task.approval.decided" &&
          row.target_id === req3.requestId,
      ),
    ).toHaveLength(1);
  });

  it("preserves workflow approval policies, operations, answers, receipts, and decision events across encrypted backup and restore", async () => {
    const { db, dir, sqlitePath, pgSchema } = await createIsolatedDb();
    const nowMs = Date.UTC(2027, 1, 1, 10, 0, 0, 0);
    const clock = { now: () => new Date(nowMs) };
    const ids = createSystemIdGenerator();
    const work = createWorkUseCases({ uow: db.uow, idGenerator: ids, clock });
    const workflowApprovals = createWorkflowApprovalUseCases({
      uow: db.uow,
      idGenerator: ids,
      clock,
    });

    const wsId: WorkspaceId = ids.next("wks");
    const reqId: UserId = ids.next("usr");
    const appId: UserId = ids.next("usr");
    const nowIso = clock.now().toISOString();

    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wsId,
        slug: "p1-bak-ws",
        name: "P1 Backup WS",
        createdAt: nowIso,
      });
      await repos.users.create({
        id: reqId,
        email: "bak-req@example.com",
        displayName: "Bak Req",
        createdAt: nowIso,
        isInstanceAdmin: false,
      });
      await repos.users.create({
        id: appId,
        email: "bak-app@example.com",
        displayName: "Bak App",
        createdAt: nowIso,
        isInstanceAdmin: false,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wsId,
        userId: reqId,
        role: "admin",
        createdAt: nowIso,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wsId,
        userId: appId,
        role: "member",
        createdAt: nowIso,
      });
    });

    const reqActor: AuditActorContext = {
      userId: reqId,
      actorType: "user",
      channel: "web",
    };
    const proj = await work.createProject(reqActor, wsId, {
      name: "Backup Proj",
      kind: "general",
      visibility: "workspace",
    });
    if (!proj.ok) throw new Error("expected project");
    const task = await work.createTask(reqActor, proj.data.project.id, {
      title: "Backup Task",
      dueOn: "2027-02-10",
    });
    if (!task.ok) throw new Error("expected task");

    await workflowApprovals.upsertPolicy({
      workspaceId: wsId,
      policyId: "single",
      revision: 2,
      mode: "single",
      approvalMs: 86_400_000,
      approvers: [appId],
    });
    const op = await workflowApprovals.openOperation({
      workspaceId: wsId,
      taskId: task.data.task.id,
      requesterUserId: reqId,
      requestedDueOn: "2027-03-01",
    });
    const port = workflowApprovals.createApprovalPort(wsId);
    const created = await port.create(
      createRequest(
        {
          tenantId: wsId,
          requester: reqId,
          approver: appId,
          secondApprover: appId,
          member: reqId,
          foreign: { tenantId: wsId, user: reqId },
          approvalStepId: "manager",
          approvalMs: 86_400_000,
          policy: { id: "single", revision: 2 },
          emptyPolicy: { id: "empty", revision: 1 },
          selfPolicy: { id: "self", revision: 1 },
          allPolicy: { id: "all", revision: 1 },
          anyPolicy: { id: "any", revision: 1 },
          duplicatePolicy: { id: "duplicate", revision: 1 },
          groupSelfPolicy: { id: "group-self", revision: 1 },
        },
        op.id,
      ),
      `bak:${op.id}`,
      signal(),
    );
    if (created.status !== "created") throw new Error("expected created");

    const answered = await workflowApprovals.answerApproval({
      workspaceId: wsId,
      actorUserId: appId,
      requestId: created.requestId,
      answer: "approve",
      requestKey: `bak-ans:${created.requestId}`,
    });
    expect(answered.status).toBe("accepted");
    const originalReceipt = await workflowApprovals.getReceipt(
      wsId,
      created.requestId,
    );
    const originalEvents = await workflowApprovals.listDecisionEvents(wsId);
    expect(originalReceipt).toBeDefined();
    expect(originalEvents).toHaveLength(1);

    const applied = await workflowApprovals.executeOperation({
      tenantId: wsId,
      actor: reqId,
      commandId: "bak-apply-1",
      operationId: op.id,
      expectedRecordVersion: task.data.task.version,
      receiptRef: originalReceipt!.receiptId,
    });
    expect(applied).toEqual({
      status: "committed",
      recordVersion: task.data.task.version + 1,
      replayed: false,
    });
    const originalBusinessEvents =
      await workflowApprovals.listBusinessEvents(wsId);
    expect(originalBusinessEvents).toHaveLength(1);

    const key = {
      kind: "raw-key" as const,
      keyBytes: new Uint8Array(randomBytes(32)),
    };
    let restoredDb: KyselyBackedDatabaseClient;

    if (targetDb === "sqlite") {
      const backupPath = join(dir, "backup.enc");
      const restoredPath = join(dir, "restored.sqlite");
      await backupSqliteDatabase({
        sourcePath: sqlitePath!,
        outputPath: backupPath,
        encryptionKey: key,
      });
      await restoreSqliteDatabase({
        inputPath: backupPath,
        targetPath: restoredPath,
        decryptionKey: key,
      });
      restoredDb = createSqliteDatabase({ filePath: restoredPath });
      cleanups.push(() => restoredDb.close());
    } else {
      const url = process.env.DATABASE_URL!;
      const snapshotPath = join(dir, "pg-snapshot.enc");
      const dstSchema = `prood_p1r_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      await exportPostgresSchemaSnapshot({
        connectionString: url,
        schema: pgSchema!,
        outputPath: snapshotPath,
        encryptionKey: key,
      });
      await createPostgresSchema(url, dstSchema);
      restoredDb = createPostgresDatabase({
        connectionString: url,
        schema: dstSchema,
      });
      cleanups.push(async () => {
        await restoredDb.close();
        await dropPostgresSchema(url, dstSchema);
      });
      await restoredDb.migrate();
      await importPostgresSchemaSnapshot({
        connectionString: url,
        schema: dstSchema,
        inputPath: snapshotPath,
        decryptionKey: key,
      });
    }

    const restoredWorkflow = createWorkflowApprovalUseCases({
      uow: restoredDb.uow,
      idGenerator: ids,
      clock,
    });
    expect(
      await restoredWorkflow.getReceipt(wsId, created.requestId),
    ).toEqual(originalReceipt);
    expect(await restoredWorkflow.listDecisionEvents(wsId)).toEqual(
      originalEvents,
    );
    expect(
      await restoredWorkflow
        .createApprovalPort(wsId)
        .query(created.requestId, signal()),
    ).toEqual({
      status: "terminal",
      decision: originalEvents[0]!.decision,
    });
    expect(
      await restoredWorkflow.getCommandResult({
        workspaceId: wsId,
        actorUserId: reqId,
        commandType: "execute",
        commandId: "bak-apply-1",
      }),
    ).toEqual({
      status: "committed",
      recordVersion: task.data.task.version + 1,
      replayed: true,
    });
    expect(await restoredWorkflow.listBusinessEvents(wsId)).toEqual(
      originalBusinessEvents,
    );
  });

  it("marks stale operations as Stale on dueOn change, emits task.updated realtime events on execute, and handles concurrent commandId races", async () => {
    const { db } = await createIsolatedDb();
    const clock = { now: () => new Date(Date.UTC(2027, 2, 1, 9, 0, 0, 0)) };
    const ids = createSystemIdGenerator();
    const realtimeHub = createRealtimeHub();
    const work = createWorkUseCases({ uow: db.uow, idGenerator: ids, clock, realtimeHub });
    const workflowApprovals = createWorkflowApprovalUseCases({
      uow: db.uow,
      idGenerator: ids,
      clock,
      realtimeHub,
    });

    const wsId: WorkspaceId = ids.next("wks");
    const reqId: UserId = ids.next("usr");
    const appId: UserId = ids.next("usr");
    const nowIso = clock.now().toISOString();

    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wsId,
        slug: "p1-02-ws",
        name: "P1-02 Workspace",
        createdAt: nowIso,
      });
      await repos.users.create({
        id: reqId,
        email: "p102-req@example.com",
        displayName: "P102 Req",
        createdAt: nowIso,
        isInstanceAdmin: false,
      });
      await repos.users.create({
        id: appId,
        email: "p102-app@example.com",
        displayName: "P102 App",
        createdAt: nowIso,
        isInstanceAdmin: false,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wsId,
        userId: reqId,
        role: "admin",
        createdAt: nowIso,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wsId,
        userId: appId,
        role: "member",
        createdAt: nowIso,
      });
    });

    const reqActor: AuditActorContext = {
      userId: reqId,
      actorType: "user",
      channel: "web",
    };
    const proj = await work.createProject(reqActor, wsId, {
      name: "P1-02 Proj",
      kind: "general",
      visibility: "workspace",
    });
    if (!proj.ok) throw new Error("expected project");
    const task1 = await work.createTask(reqActor, proj.data.project.id, {
      title: "Stale Subject Task",
      dueOn: "2027-03-10",
    });
    const task2 = await work.createTask(reqActor, proj.data.project.id, {
      title: "Concurrent Execute Task",
      dueOn: "2027-03-10",
    });
    if (!task1.ok || !task2.ok) throw new Error("expected tasks");

    await workflowApprovals.upsertPolicy({
      workspaceId: wsId,
      policyId: "single",
      revision: 1,
      mode: "single",
      approvalMs: 86_400_000,
      approvers: [appId],
    });

    const port = workflowApprovals.createApprovalPort(wsId);
    const makeApproved = async (taskId: typeof task1.data.task.id, dueOn: string) => {
      const op = await workflowApprovals.openOperation({
        workspaceId: wsId,
        taskId,
        requesterUserId: reqId,
        requestedDueOn: dueOn,
      });
      const created = await port.create(
        {
          tenantId: wsId,
          operationId: op.id,
          approvalStepId: "manager",
          occurrence: 1,
          policyId: "single",
          policyRevision: 1,
          runId: "r",
          nodeId: "n",
        },
        `p102:${op.id}`,
        signal(),
      );
      if (created.status !== "created") throw new Error("expected created");
      const ans = await workflowApprovals.answerApproval({
        workspaceId: wsId,
        actorUserId: appId,
        requestId: created.requestId,
        answer: "approve",
        requestKey: `ans:${created.requestId}`,
      });
      expect(ans.status).toBe("accepted");
      return op;
    };

    // 1. Direct dueOn edit via work.updateTask bumps subjectContentVersion and
    // causes executeOperation to reject with stale_subject AND mark operation Stale.
    const staleOp = await makeApproved(task1.data.task.id, "2027-04-01");
    const manualEdit = await work.updateTask(
      reqActor,
      task1.data.task.id,
      { dueOn: "2027-03-20", expectedVersion: task1.data.task.version },
      { workspaceId: wsId, requireExpectedVersion: true },
    );
    expect(manualEdit.ok).toBe(true);
    if (!manualEdit.ok) throw new Error("expected manualEdit");

    const staleOutcome = await workflowApprovals.executeOperation({
      tenantId: wsId,
      actor: reqId,
      commandId: "stale-cmd-1",
      operationId: staleOp.id,
      expectedRecordVersion: manualEdit.data.task.version,
    });
    expect(staleOutcome).toEqual({ status: "rejected", reason: "stale_subject" });

    const persistedOp = await db.uow.run((repos) =>
      repos.approvalOperations.findByWorkspaceAndId(wsId, staleOp.id),
    );
    expect(persistedOp?.state).toBe("stale");

    // 2. Concurrent identical executeOperation calls reusing the same commandId
    // resolve deterministically to one commit + one replay (never throw UNIQUE_VIOLATION),
    // a subsequent conflicting fingerprint gets conflict, and a task.updated realtime event
    // is emitted on commit.
    const raceOp = await makeApproved(task2.data.task.id, "2027-04-15");
    let notified = 0;
    const unsub = realtimeHub.subscribe(wsId, () => {
      notified += 1;
    });
    cleanups.push(async () => unsub());

    const raceOutcomes = await Promise.all([
      workflowApprovals.executeOperation({
        tenantId: wsId,
        actor: reqId,
        commandId: "race-exec-key",
        operationId: raceOp.id,
        expectedRecordVersion: task2.data.task.version,
      }),
      workflowApprovals.executeOperation({
        tenantId: wsId,
        actor: reqId,
        commandId: "race-exec-key",
        operationId: raceOp.id,
        expectedRecordVersion: task2.data.task.version,
      }),
    ]);
    expect(raceOutcomes.every((o) => o.status === "committed")).toBe(true);
    expect(
      raceOutcomes
        .map((o) => (o.status === "committed" ? o.replayed : null))
        .sort(),
    ).toEqual([false, true]);
    expect(
      await workflowApprovals.executeOperation({
        tenantId: wsId,
        actor: reqId,
        commandId: "race-exec-key",
        operationId: raceOp.id,
        expectedRecordVersion: task2.data.task.version + 99,
      }),
    ).toEqual({ status: "rejected", reason: "conflict" });
    expect(notified).toBeGreaterThanOrEqual(1);

    const taskUpdatedEvents = await db.kysely
      .selectFrom("realtime_events")
      .select(["event_type", "target_id"])
      .where("workspace_id", "=", wsId)
      .where("event_type", "=", "task.updated")
      .where("target_id", "=", task2.data.task.id)
      .execute();
    expect(taskUpdatedEvents).toHaveLength(1);

    // 3. Date-range validation: moving startOn past an earlier requestedDueOn while
    // pending causes executeOperation to reject with conflict without mutating the task.
    const task3 = await work.createTask(reqActor, proj.data.project.id, {
      title: "Range Check Task",
      startOn: "2027-03-01",
      dueOn: "2027-03-31",
    });
    if (!task3.ok) throw new Error("expected task3");
    const rangeOp = await makeApproved(task3.data.task.id, "2027-03-15");
    const movedStart = await work.updateTask(
      reqActor,
      task3.data.task.id,
      { startOn: "2027-03-20", expectedVersion: task3.data.task.version },
      { workspaceId: wsId, requireExpectedVersion: true },
    );
    expect(movedStart.ok).toBe(true);
    if (!movedStart.ok) throw new Error("expected movedStart");

    const rangeOutcome = await workflowApprovals.executeOperation({
      tenantId: wsId,
      actor: reqId,
      commandId: "range-check-cmd",
      operationId: rangeOp.id,
      expectedRecordVersion: movedStart.data.task.version,
    });
    expect(rangeOutcome).toEqual({ status: "rejected", reason: "conflict" });
    const task3After = await db.uow.run((repos) =>
      repos.tasks.findById(task3.data.task.id),
    );
    expect(task3After?.dueOn).toBe("2027-03-31");
    expect(task3After?.startOn).toBe("2027-03-20");

    // 4. Serialized race between ApprovalPort.create and cancelOperation(withdrawn):
    // withdrawal must never leave an orphaned pending approval on a canceled operation.
    const withdrawRaceOp = await workflowApprovals.openOperation({
      workspaceId: wsId,
      taskId: task3.data.task.id,
      requesterUserId: reqId,
      requestedDueOn: "2027-04-10",
    });
    const [createRes, cancelRes] = await Promise.all([
      port.create(
        {
          tenantId: wsId,
          operationId: withdrawRaceOp.id,
          approvalStepId: "manager",
          occurrence: 1,
          policyId: "single",
          policyRevision: 1,
          runId: "r-race",
          nodeId: "n-race",
        },
        `race-create:${withdrawRaceOp.id}`,
        signal(),
      ),
      workflowApprovals.cancelOperation({
        tenantId: wsId,
        actor: reqId,
        commandId: `race-withdraw:${withdrawRaceOp.id}`,
        operationId: withdrawRaceOp.id,
        reason: "withdrawn",
      }),
    ]);
    expect(cancelRes).toEqual({ status: "canceled", replayed: false });
    if (createRes.status === "created") {
      expect(await port.query(createRes.requestId, signal())).toMatchObject({
        status: "terminal",
        decision: { result: "canceled" },
      });
    } else {
      expect(createRes).toEqual({
        status: "rejected",
        reason: "operation_closed",
      });
    }
  });
});
