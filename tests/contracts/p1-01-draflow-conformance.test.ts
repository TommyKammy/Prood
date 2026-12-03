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

describe(`Draflow P1-01 host conformance (${targetDb})`, () => {
  for (const check of conformanceCases) {
    it(`${check.id} — ${check.title}`, async (ctx) => {
      if (check.contract === "business-update") {
        ctx.skip("P1-02 business update contract is scoped to PR 2");
        return;
      }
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
  });
});
