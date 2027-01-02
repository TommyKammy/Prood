import { createProodWorker } from "@prood/worker";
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
  createDraflowHostAdapter,
  createRealtimeHub,
  createRulePublicationUseCases,
  createSystemIdGenerator,
  createWorkflowApprovalUseCases,
  createWorkUseCases,
  PROOD_AGENT_CHANGE_ROUTE_RULE,
  PROOD_DUE_CHANGE_LONG_DELAY_ROUTE_RULE,
} from "@prood/application";
import { computeContentDigest } from "@draflow/rules/manage";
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

describe(`Draflow P1 + H2-P1 host conformance (H1b + H2-P1 + C1: 84 cases, zero skipped) (${targetDb})`, () => {
  it("runs all 84 kit 0.6.0 cases with zero skipped", () => {
    expect(conformanceCases.length).toBe(84);
    const ids = new Set(conformanceCases.map((c) => c.id));
    for (const newId of [
      "business.purpose",
      "business.race-same-row",
      "change-set.race",
      "rule-publication.editor",
    ]) {
      expect(ids.has(newId)).toBe(true);
    }
  });

  for (const check of conformanceCases) {
    it(`${check.id} — ${check.title}`, async () => {
      const host = await openProodConformanceHost({
        driver: targetDb,
        allowMultiApproval: true,
      });
      try {
        const reason = unsupported(host, check);
        expect(reason).toBeUndefined();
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
      { expectedVersion: 1, decision: "approved", note: "Bypass attempt" },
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
    const expiry = (approvalExpiryEnabled: boolean) => createProodWorker({
      uow: db.uow, clock, workflowApprovals, approvalExpiryEnabled,
    });
    expect(await expiry(false).runApprovalExpiryOnce()).toBe(0);
    const enabled = expiry(true);
    expect(await enabled.runApprovalExpiryOnce()).toBe(2);
    expect(await enabled.runApprovalExpiryOnce()).toBe(0);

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

    const rejectedExecution = await workflowApprovals.executeOperation({
      tenantId: wsId, actor: "external-principal", commandId: "not-a-member",
      operationId: raceOp.id, expectedRecordVersion: task2.data.task.version,
    });
    expect(rejectedExecution).toMatchObject({ status: "rejected", reason: "forbidden" });
    expect(await db.uow.run(r => r.outbox.listAll())).toContainEqual(expect.objectContaining({
      eventType: "operation.execute.denied", targetId: raceOp.id, outcome: "denied", reasonCode: "FORBIDDEN",
    }));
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

  it("supports H1b ALL/ANY multi-approver unified inbox & dashboard visibility, progress tracking, overdue conflict, H1a opt-out, and partial-answer backup/restore", async () => {
    const { db, dir, sqlitePath, pgSchema } = await createIsolatedDb();
    let nowMs = Date.UTC(2027, 3, 1, 9, 0, 0, 0);
    const clock = { now: () => new Date(nowMs) };
    const ids = createSystemIdGenerator();
    const work = createWorkUseCases({ uow: db.uow, idGenerator: ids, clock });
    const workflowApprovals = createWorkflowApprovalUseCases({
      uow: db.uow,
      idGenerator: ids,
      clock,
    });
    const h1aOnlyApprovals = createWorkflowApprovalUseCases({
      uow: db.uow,
      idGenerator: ids,
      clock,
      allowMultiApproval: false,
    });

    const wsId: WorkspaceId = ids.next("wks");
    const reqId: UserId = ids.next("usr");
    const app1Id: UserId = ids.next("usr");
    const app2Id: UserId = ids.next("usr");
    const nowIso = clock.now().toISOString();

    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wsId,
        slug: "p1-h1b-ws",
        name: "P1 H1b Workspace",
        createdAt: nowIso,
      });
      for (const [id, email, name, role] of [
        [reqId, "h1b-req@example.com", "H1b Req", "admin"],
        [app1Id, "h1b-app1@example.com", "H1b App 1", "member"],
        [app2Id, "h1b-app2@example.com", "H1b App 2", "member"],
      ] as const) {
        await repos.users.create({
          id,
          email,
          displayName: name,
          createdAt: nowIso,
          isInstanceAdmin: false,
        });
        await repos.memberships.create({
          id: ids.next("mbr"),
          workspaceId: wsId,
          userId: id,
          role,
          createdAt: nowIso,
        });
      }
    });

    const reqActor: AuditActorContext = {
      userId: reqId,
      actorType: "user",
      channel: "web",
    };
    const app1Actor: AuditActorContext = {
      userId: app1Id,
      actorType: "user",
      channel: "web",
    };
    const app2Actor: AuditActorContext = {
      userId: app2Id,
      actorType: "user",
      channel: "web",
    };

    const proj = await work.createProject(reqActor, wsId, {
      name: "H1b Proj",
      kind: "general",
      visibility: "workspace",
    });
    if (!proj.ok) throw new Error("expected project");
    const task1 = await work.createTask(reqActor, proj.data.project.id, {
      title: "H1b ALL Task",
      dueOn: "2027-04-15",
    });
    const task2 = await work.createTask(reqActor, proj.data.project.id, {
      title: "H1b Overdue Conflict Task",
      dueOn: "2027-04-15",
    });
    if (!task1.ok || !task2.ok) throw new Error("expected tasks");

    await workflowApprovals.upsertPolicy({
      workspaceId: wsId,
      policyId: "all-two",
      revision: 1,
      mode: "all",
      approvalMs: 60_000,
      approvers: [app1Id, app2Id],
    });
    await workflowApprovals.upsertPolicy({
      workspaceId: wsId,
      policyId: "single-two",
      revision: 1,
      mode: "single",
      approvalMs: 60_000,
      approvers: [app1Id, app2Id],
    });

    const op1 = await workflowApprovals.openOperation({
      workspaceId: wsId,
      taskId: task1.data.task.id,
      requesterUserId: reqId,
      requestedDueOn: "2027-05-01",
      reason: "Needs dual approval",
    });

    // H1a opt-out still refuses 2-approver ALL policy, and mode="single" refuses 2 distinct approvers even in H1b.
    const h1aRefused = await h1aOnlyApprovals.createApprovalPort(wsId).create(
      {
        tenantId: wsId,
        operationId: op1.id,
        approvalStepId: "manager",
        occurrence: 1,
        policyId: "all-two",
        policyRevision: 1,
        runId: "r-h1a",
        nodeId: "n1",
      },
      `h1a-refuse:${op1.id}`,
      signal(),
    );
    expect(h1aRefused).toEqual({
      status: "rejected",
      reason: "multiple_approvers",
    });

    const port = workflowApprovals.createApprovalPort(wsId);
    const singleTwoRefused = await port.create(
      {
        tenantId: wsId,
        operationId: op1.id,
        approvalStepId: "manager",
        occurrence: 1,
        policyId: "single-two",
        policyRevision: 1,
        runId: "r-s2",
        nodeId: "n1",
      },
      `single-two:${op1.id}`,
      signal(),
    );
    expect(singleTwoRefused).toEqual({
      status: "rejected",
      reason: "multiple_approvers",
    });

    // Create ALL approval with 2 assignees.
    const created1 = await port.create(
      {
        tenantId: wsId,
        operationId: op1.id,
        approvalStepId: "manager",
        occurrence: 1,
        policyId: "all-two",
        policyRevision: 1,
        runId: "r-all",
        nodeId: "n1",
      },
      `all:${op1.id}`,
      signal(),
    );
    expect(created1.status).toBe("created");
    if (created1.status !== "created") throw new Error("expected created1");

    // Both assignees receive unified inbox notifications AND see the pending approval on My Home.
    const [inbox1, inbox2, home1, home2] = await Promise.all([
      work.listInbox(app1Actor, wsId),
      work.listInbox(app2Actor, wsId),
      work.getHomeSummary(app1Actor, wsId),
      work.getHomeSummary(app2Actor, wsId),
    ]);
    expect(
      inbox1.ok &&
        inbox1.data.items.some((item) => item.approvalId === created1.requestId),
    ).toBe(true);
    expect(
      inbox2.ok &&
        inbox2.data.items.some((item) => item.approvalId === created1.requestId),
    ).toBe(true);
    expect(
      home1.ok &&
        home1.data.pendingApprovalsForMe.some(
          (approval) => approval.id === created1.requestId,
        ),
    ).toBe(true);
    expect(
      home2.ok &&
        home2.data.pendingApprovalsForMe.some(
          (approval) => approval.id === created1.requestId,
        ),
    ).toBe(true);

    // First approver records partial answer -> getApprovalProgress shows 1/2 pending.
    expect(
      await workflowApprovals.answerApproval({
        workspaceId: wsId,
        actorUserId: app1Id,
        requestId: created1.requestId,
        answer: "approve",
        requestKey: `ans1:${created1.requestId}`,
      }),
    ).toEqual({ status: "recorded", replayed: false });

    const midProgress = await workflowApprovals.getApprovalProgress(
      wsId,
      created1.requestId,
    );
    expect(midProgress).toMatchObject({
      requestId: created1.requestId,
      operationId: op1.id,
      status: "pending",
      mode: "all",
      assignees: [app1Id, app2Id],
      receipt: undefined,
    });
    expect(midProgress?.answers).toHaveLength(1);
    expect(midProgress?.answers[0]).toMatchObject({
      actorUserId: app1Id,
      answer: "approve",
      seq: 1,
    });

    // Encrypted backup/restore while partially answered preserves assignees + partial answer,
    // and the second approver can complete the approval on the restored DB.
    const key = {
      kind: "raw-key" as const,
      keyBytes: new Uint8Array(randomBytes(32)),
    };
    let restoredDb: KyselyBackedDatabaseClient;
    if (targetDb === "sqlite") {
      const backupPath = join(dir, "h1b-backup.enc");
      const restoredPath = join(dir, "h1b-restored.sqlite");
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
      const snapshotPath = join(dir, "h1b-pg-snapshot.enc");
      const dstSchema = `prood_h1br_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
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
      await restoredWorkflow.answerApproval({
        workspaceId: wsId,
        actorUserId: app2Id,
        requestId: created1.requestId,
        answer: "approve",
        requestKey: `ans2:${created1.requestId}`,
      }),
    ).toEqual({ status: "accepted", result: "approved", replayed: false });
    const finalProgress = await restoredWorkflow.getApprovalProgress(
      wsId,
      created1.requestId,
    );
    expect(finalProgress?.status).toBe("approved");
    expect(finalProgress?.receipt?.decisions).toEqual([
      { actor: app1Id, answer: "approve" },
      { actor: app2Id, answer: "approve" },
    ]);

    // Overdue conflict edge case: if app1 already answered and the approval becomes overdue,
    // app1 submitting a different key still expires the overdue approval AND returns conflict.
    const op2 = await workflowApprovals.openOperation({
      workspaceId: wsId,
      taskId: task2.data.task.id,
      requesterUserId: reqId,
      requestedDueOn: "2027-05-10",
    });
    const created2 = await port.create(
      {
        tenantId: wsId,
        operationId: op2.id,
        approvalStepId: "manager",
        occurrence: 1,
        policyId: "all-two",
        policyRevision: 1,
        runId: "r-exp",
        nodeId: "n1",
      },
      `all-exp:${op2.id}`,
      signal(),
    );
    if (created2.status !== "created") throw new Error("expected created2");
    expect(
      await workflowApprovals.answerApproval({
        workspaceId: wsId,
        actorUserId: app1Id,
        requestId: created2.requestId,
        answer: "approve",
        requestKey: `exp-ans1:${created2.requestId}`,
      }),
    ).toEqual({ status: "recorded", replayed: false });

    nowMs += 60_000;
    expect(
      await workflowApprovals.answerApproval({
        workspaceId: wsId,
        actorUserId: app1Id,
        requestId: created2.requestId,
        answer: "reject",
        requestKey: `exp-ans1-again:${created2.requestId}`,
      }),
    ).toEqual({ status: "conflict" });
    expect(await port.query(created2.requestId, signal())).toMatchObject({
      status: "terminal",
      decision: { result: "expired" },
    });

    // Consistent snapshot check: concurrent getApprovalProgress reads racing final approval
    // must never observe status="pending" with a receipt or answers missing receipt decisions.
    const op3 = await workflowApprovals.openOperation({
      workspaceId: wsId,
      taskId: task2.data.task.id,
      requesterUserId: reqId,
      requestedDueOn: "2027-05-20",
    });
    const created3 = await port.create(
      {
        tenantId: wsId,
        operationId: op3.id,
        approvalStepId: "manager",
        occurrence: 1,
        policyId: "all-two",
        policyRevision: 1,
        runId: "r-snap",
        nodeId: "n1",
      },
      `all-snap:${op3.id}`,
      signal(),
    );
    if (created3.status !== "created") throw new Error("expected created3");
    expect(
      await workflowApprovals.answerApproval({
        workspaceId: wsId,
        actorUserId: app1Id,
        requestId: created3.requestId,
        answer: "approve",
        requestKey: `snap-ans1:${created3.requestId}`,
      }),
    ).toEqual({ status: "recorded", replayed: false });

    const [finalAnswer, ...snapshots] = await Promise.all([
      workflowApprovals.answerApproval({
        workspaceId: wsId,
        actorUserId: app2Id,
        requestId: created3.requestId,
        answer: "approve",
        requestKey: `snap-ans2:${created3.requestId}`,
      }),
      ...Array.from({ length: 8 }, () =>
        workflowApprovals.getApprovalProgress(wsId, created3.requestId),
      ),
    ]);
    expect(finalAnswer).toEqual({
      status: "accepted",
      result: "approved",
      replayed: false,
    });
    for (const snap of snapshots) {
      expect(snap).not.toBeNull();
      if (!snap) continue;
      expect(snap.assignees).toEqual([app1Id, app2Id]);
      if (snap.status === "pending") {
        expect(snap.receipt).toBeUndefined();
        expect(snap.answers).toHaveLength(1);
      } else {
        expect(snap.status).toBe("approved");
        expect(snap.receipt?.result).toBe("approved");
        expect(
          snap.answers.map((a) => ({ actor: a.actorUserId, answer: a.answer })),
        ).toEqual(snap.receipt?.decisions);
      }
    }
  });
});

describe(`I1a Contract 8 — createDraflowHostAdapter workspace scoping, delivery queue, and resolveRule (${targetDb})`, () => {
  it("pins approvals, commands, and delivery strictly to workspaceId, supports tenantId-free claim/confirm, and resolves published rules", async () => {
    const { db } = await createIsolatedDb();
    let nowMs = Date.UTC(2027, 0, 15, 9, 0, 0, 0);
    const clock = { now: () => new Date(nowMs) };
    const ids = createSystemIdGenerator();
    const deps = { uow: db.uow, idGenerator: ids, clock };
    const work = createWorkUseCases(deps);
    const workflowApprovals = createWorkflowApprovalUseCases(deps);

    const setupWorkspace = async (slug: string, emailPrefix: string) => {
      const wsId: WorkspaceId = ids.next("wks");
      const requesterId: UserId = ids.next("usr");
      const approverId: UserId = ids.next("usr");
      const nowIso = clock.now().toISOString();
      await db.uow.run(async (repos) => {
        await repos.workspaces.create({
          id: wsId,
          slug,
          name: slug,
          createdAt: nowIso,
        });
        await repos.workspaceSettings.upsert({
          workspaceId: wsId,
          devProjectsEnabled: false,
          defaultLocale: "en",
          timezone: "Asia/Tokyo",
          updatedAt: nowIso,
        });
        for (const [userId, name, role] of [
          [requesterId, "Requester", "admin"],
          [approverId, "Approver", "member"],
        ] as const) {
          await repos.users.create({
            id: userId,
            email: `${emailPrefix}-${name.toLowerCase()}@example.com`,
            displayName: name,
            createdAt: nowIso,
            isInstanceAdmin: false,
          });
          await repos.memberships.create({
            id: ids.next("mbr"),
            workspaceId: wsId,
            userId,
            role,
            createdAt: nowIso,
          });
        }
      });
      const reqActor: AuditActorContext = {
        userId: requesterId,
        actorType: "user",
        channel: "web",
      };
      const proj = await work.createProject(reqActor, wsId, {
        name: `${slug}-project`,
      });
      expect(proj.ok).toBe(true);
      if (!proj.ok) throw new Error("project create failed");
      const createdTask = await work.createTask(reqActor, proj.data.project.id, {
        title: `${slug}-task`,
        dueOn: "2027-01-31",
      });
      expect(createdTask.ok).toBe(true);
      if (!createdTask.ok) throw new Error("task create failed");
      await workflowApprovals.upsertPolicy({
        workspaceId: wsId,
        policyId: "due-change.project-admin",
        revision: 1,
        mode: "single",
        approvalMs: 3 * 86_400_000,
        approvers: [approverId],
      });
      return {
        wsId,
        requesterId,
        approverId,
        taskId: createdTask.data.task.id,
      };
    };

    const wsA = await setupWorkspace("i1a-adapter-a", "adp-a");
    const wsB = await setupWorkspace("i1a-adapter-b", "adp-b");

    const adapterA = createDraflowHostAdapter(deps, wsA.wsId);
    const adapterB = createDraflowHostAdapter(deps, wsB.wsId);

    // 1. resolveRule returns @draflow/rule-node RuleResolver shape for published rule and undefined otherwise.
    const resolved = await adapterA.resolveRule(
      { id: "due-change.long-delay-route", revision: 1 },
      signal(),
    );
    expect(resolved).toEqual(PROOD_DUE_CHANGE_LONG_DELAY_ROUTE_RULE);
    expect(resolved?.definition.id).toBe("due-change.long-delay-route");
    expect(resolved?.definition.revision).toBe(1);
    expect(resolved?.dependencies).toEqual([]);
    const resolvedChangeSet = await adapterA.resolveRule(
      { id: "agent-change.route", revision: 1 },
      signal(),
    );
    expect(resolvedChangeSet).toEqual(PROOD_AGENT_CHANGE_ROUTE_RULE);
    expect(resolvedChangeSet?.definition.id).toBe("agent-change.route");
    expect(resolvedChangeSet?.definition.revision).toBe(1);
    expect(resolvedChangeSet?.dependencies).toEqual([]);
    expect(
      await adapterA.resolveRule(
        { id: "due-change.long-delay-route", revision: 2 },
        signal(),
      ),
    ).toBeUndefined();
    expect(
      await adapterA.resolveRule({ id: "unknown.rule", revision: 1 }, signal()),
    ).toBeUndefined();

    // 2. Operation opened in wsA is visible only on adapterA.delivery (without tenantId), never on adapterB.
    const opA = await workflowApprovals.openOperation({
      workspaceId: wsA.wsId,
      taskId: wsA.taskId,
      requesterUserId: wsA.requesterId,
      requestedDueOn: "2027-02-20",
    });

    expect(
      await adapterB.delivery.claim({ leaseToken: "b-lease-1", leaseMs: 30_000 }),
    ).toBeUndefined();

    const firstClaim = await adapterA.delivery.claim({
      leaseToken: "a-lease-1",
      leaseMs: 30_000,
    });
    expect(firstClaim).toBeDefined();
    expect(firstClaim?.eventType).toBe("operation.requested");
    expect(firstClaim?.attempt).toBe(1);
    if (firstClaim?.eventType === "operation.requested") {
      expect(firstClaim.payload.operationId).toBe(opA.id);
      expect(firstClaim.payload.operationType).toBe("task.dueChange");
      expect(firstClaim.payload.subject).toEqual({
        previousDueOn: "2027-01-31",
        requestedDueOn: "2027-02-20",
      });
      expect(firstClaim.payload.facts).toEqual({ delayDays: 20 });
    }

    // Cross-workspace confirm must fail even with the exact deliveryId and leaseToken.
    expect(
      await adapterB.delivery.confirm({
        deliveryId: firstClaim!.deliveryId,
        leaseToken: "a-lease-1",
        receipt: "wrong-ws",
      }),
    ).toBe(false);

    // Lease expiry re-delivers with identical eventId and attempt=2; stale lease cannot confirm.
    nowMs += 30_000;
    const secondClaim = await adapterA.delivery.claim({
      leaseToken: "a-lease-2",
      leaseMs: 30_000,
    });
    expect(secondClaim?.deliveryId).toBe(firstClaim?.deliveryId);
    expect(secondClaim?.eventId).toBe(firstClaim?.eventId);
    expect(secondClaim?.attempt).toBe(2);
    expect(
      await adapterA.delivery.confirm({
        deliveryId: firstClaim!.deliveryId,
        leaseToken: "a-lease-1",
        receipt: "run-stale",
      }),
    ).toBe(false);
    expect(
      await adapterA.delivery.confirm({
        deliveryId: firstClaim!.deliveryId,
        leaseToken: "a-lease-2",
        receipt: "run-ok",
      }),
    ).toBe(true);
    expect(
      await adapterA.delivery.confirm({
        deliveryId: firstClaim!.deliveryId,
        leaseToken: "a-lease-2",
        receipt: "run-ok",
      }),
    ).toBe(true);
    expect(
      await adapterA.delivery.claim({ leaseToken: "a-lease-3", leaseMs: 30_000 }),
    ).toBeUndefined();

    // 3. Approval & command ports are strictly pinned to workspaceId.
    const createReq = {
      tenantId: wsA.wsId,
      operationId: opA.id,
      approvalStepId: "manager",
      occurrence: 1,
      policyId: "due-change.project-admin",
      policyRevision: 1,
      runId: "run-adapter-1",
      nodeId: "approve-admin",
    };
    const crossCreate = await adapterB.approvals.create(
      createReq,
      "cross-create-1",
      signal(),
    );
    expect(crossCreate.status).toBe("rejected");

    const created = await adapterA.approvals.create(
      createReq,
      "ok-create-1",
      signal(),
    );
    expect(created.status).toBe("created");
    if (created.status !== "created") throw new Error("expected created");

    expect(await adapterB.approvals.query(created.requestId, signal())).toEqual(
      { status: "unknown" },
    );
    expect(await adapterA.approvals.query(created.requestId, signal())).toEqual(
      { status: "pending" },
    );

    const answered = await workflowApprovals.answerApproval({
      workspaceId: wsA.wsId,
      actorUserId: wsA.approverId,
      requestId: created.requestId,
      answer: "approve",
      requestKey: "adp-approve-1",
    });
    expect(answered).toEqual({
      status: "accepted",
      result: "approved",
      replayed: false,
    });

    // Decision delivery lands only on adapterA.delivery.
    expect(
      await adapterB.delivery.claim({ leaseToken: "b-dec", leaseMs: 30_000 }),
    ).toBeUndefined();
    const decDelivery = await adapterA.delivery.claim({
      leaseToken: "a-dec",
      leaseMs: 30_000,
    });
    expect(decDelivery?.eventType).toBe("approval.decision.committed");
    expect(
      await adapterA.delivery.confirm({
        deliveryId: decDelivery!.deliveryId,
        leaseToken: "a-dec",
        receipt: "dec-ok",
      }),
    ).toBe(true);

    // Cross-workspace command execution is refused; adapterA.commands applies and records cleanly.
    expect(
      await adapterB.commands.execute(
        {
          type: "apply",
          commandId: "cmd-cross-apply",
          operationId: opA.id,
          input: {},
        },
        signal(),
      ),
    ).toEqual({ status: "refused", reason: "not_found" });

    const applied = await adapterA.commands.execute(
      {
        type: "apply",
        commandId: "cmd-apply-1",
        operationId: opA.id,
        input: {},
      },
      signal(),
    );
    expect(applied.status).toBe("succeeded");

    const recorded = await adapterA.commands.execute(
      {
        type: "record",
        commandId: "cmd-record-1",
        operationId: opA.id,
        input: { target: "calendar", status: "reflected", reference: "cal-42" },
      },
      signal(),
    );
    expect(recorded).toEqual({ status: "succeeded", data: {}, replayed: false });
    expect(
      await adapterB.commands.result(
        { type: "apply", commandId: "cmd-apply-1" },
        signal(),
      ),
    ).toEqual({ status: "unknown" });
    expect(
      await adapterA.commands.result(
        { type: "apply", commandId: "cmd-apply-1" },
        signal(),
      ),
    ).toMatchObject({ status: "succeeded", replayed: true });
  });
});

describe(`R2-P1 rule publication: D-R2-4 legacy rules, audit outbox, disabled admin, and backup/restore (${targetDb})`, () => {
  it("preserves D-R2-4 digests for legacy rev 1, publishes rev 2 with canonical digest, audits to outbox, refuses disabled admins, and survives backup/restore", async () => {
    const { db, dir, sqlitePath, pgSchema } = await createIsolatedDb();
    const nowMs = Date.UTC(2027, 4, 10, 9, 0, 0, 0);
    const clock = { now: () => new Date(nowMs) };
    const ids = createSystemIdGenerator();
    const deps = { uow: db.uow, idGenerator: ids, clock };
    const rules = createRulePublicationUseCases(deps);

    const wsA: WorkspaceId = ids.next("wks");
    const wsB: WorkspaceId = ids.next("wks");
    const adminA: UserId = ids.next("usr");
    const disabledAdminA: UserId = ids.next("usr");
    const nowIso = clock.now().toISOString();

    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wsA,
        slug: "r2-p1-ws-a",
        name: "R2-P1 WS A",
        createdAt: nowIso,
      });
      await repos.workspaces.create({
        id: wsB,
        slug: "r2-p1-ws-b",
        name: "R2-P1 WS B",
        createdAt: nowIso,
      });
      await repos.users.create({
        id: adminA,
        email: "r2-admin@example.com",
        displayName: "R2 Admin",
        createdAt: nowIso,
        isInstanceAdmin: false,
      });
      await repos.users.create({
        id: disabledAdminA,
        email: "r2-disabled-admin@example.com",
        displayName: "R2 Disabled Admin",
        createdAt: nowIso,
        isInstanceAdmin: false,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wsA,
        userId: adminA,
        role: "admin",
        createdAt: nowIso,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wsA,
        userId: disabledAdminA,
        role: "admin",
        createdAt: nowIso,
      });
    });
    await db.kysely
      .updateTable("users")
      .set({ disabled_at: nowIso })
      .where("id", "=", disabledAdminA)
      .execute();

    const adapterA = createDraflowHostAdapter(deps, wsA);
    const adapterB = createDraflowHostAdapter(deps, wsB);

    // 1. Legacy D-R2-4 rules resolve verbatim with their original pre-canonical digests
    expect(
      await adapterA.resolveRule({ id: "due-change.long-delay-route", revision: 1 }, signal()),
    ).toEqual(PROOD_DUE_CHANGE_LONG_DELAY_ROUTE_RULE);
    expect(
      await adapterA.resolveRule({ id: "agent-change.route", revision: 1 }, signal()),
    ).toEqual(PROOD_AGENT_CHANGE_ROUTE_RULE);

    // 2. Re-publishing legacy rev 1 with identical content -> already_published; modified -> revision_conflict
    expect(
      await rules.publishRuleDefinition({
        workspaceId: wsA,
        actorUserId: adminA,
        definition: PROOD_DUE_CHANGE_LONG_DELAY_ROUTE_RULE.definition,
      }),
    ).toEqual({ status: "refused", reasons: ["already_published"] });

    expect(
      await rules.publishRuleDefinition({
        workspaceId: wsA,
        actorUserId: adminA,
        definition: {
          ...PROOD_DUE_CHANGE_LONG_DELAY_ROUTE_RULE.definition,
          when: { all: [{ field: "delayDays", op: "gte", value: 7 }] },
        },
      }),
    ).toEqual({ status: "refused", reasons: ["revision_conflict"] });

    // 3. Disabled workspace admin is refused with ['forbidden']
    const rev2Def = {
      ...PROOD_DUE_CHANGE_LONG_DELAY_ROUTE_RULE.definition,
      revision: 2,
      when: { all: [{ field: "delayDays", op: "gte", value: 10 }] },
    };
    expect(
      await rules.publishRuleDefinition({
        workspaceId: wsA,
        actorUserId: disabledAdminA,
        definition: rev2Def,
      }),
    ).toEqual({ status: "refused", reasons: ["forbidden"] });

    // 4. Publishing rev 2 of legacy rule succeeds with canonical digest while rev 1 retains D-R2-4 digest
    const expectedDigest = await computeContentDigest(rev2Def);
    expect(expectedDigest.ok).toBe(true);
    if (!expectedDigest.ok) throw new Error("expected digest");

    const pubRev2 = await rules.publishRuleDefinition({
      workspaceId: wsA,
      actorUserId: adminA,
      definition: rev2Def,
    });
    expect(pubRev2).toEqual({
      status: "published",
      id: "due-change.long-delay-route",
      revision: 2,
      contentDigest: expectedDigest.contentDigest,
    });

    // Workspace A sees rev 1 (D-R2-4 digest) and rev 2 (canonical digest); Workspace B sees rev 1 only
    expect(
      await adapterA.resolveRule({ id: "due-change.long-delay-route", revision: 1 }, signal()),
    ).toEqual(PROOD_DUE_CHANGE_LONG_DELAY_ROUTE_RULE);
    expect(
      await adapterA.resolveRule({ id: "due-change.long-delay-route", revision: 2 }, signal()),
    ).toEqual({
      definition: rev2Def,
      contentDigest: expectedDigest.contentDigest,
      dependencies: [],
    });
    expect(
      await adapterB.resolveRule({ id: "due-change.long-delay-route", revision: 2 }, signal()),
    ).toBeUndefined();

    // 5. Outbox audit event recorded in same commit
    const auditEvents = await db.kysely
      .selectFrom("outbox_events")
      .select(["event_type", "action", "actor_user_id", "target_id", "payload_json"])
      .where("workspace_id", "=", wsA)
      .where("event_type", "=", "rule.definition.published")
      .execute();
    expect(auditEvents).toHaveLength(1);
    expect(auditEvents[0]).toMatchObject({
      event_type: "rule.definition.published",
      action: "rule.publish",
      actor_user_id: adminA,
      target_id: "due-change.long-delay-route@2",
    });

    // 6. Encrypted backup & restore preserves published revisions verbatim
    const key = {
      kind: "raw-key" as const,
      keyBytes: new Uint8Array(randomBytes(32)),
    };
    let restoredDb: KyselyBackedDatabaseClient;
    if (targetDb === "sqlite") {
      const backupPath = join(dir, "r2-backup.enc");
      const restoredPath = join(dir, "r2-restored.sqlite");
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
      const snapshotPath = join(dir, "r2-pg-snapshot.enc");
      const dstSchema = `prood_r2r_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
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

    const restoredAdapter = createDraflowHostAdapter(
      { uow: restoredDb.uow, idGenerator: ids, clock },
      wsA,
    );
    expect(
      await restoredAdapter.resolveRule(
        { id: "due-change.long-delay-route", revision: 2 },
        signal(),
      ),
    ).toEqual({
      definition: rev2Def,
      contentDigest: expectedDigest.contentDigest,
      dependencies: [],
    });
  });

  it("upgrades v31 -> v32 cleanly, records H2-P1 audit events without extra decision deliveries, and preserves H2-P1 data across encrypted backup/restore", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prood-h2-p1-mig-"));
    let db: KyselyBackedDatabaseClient;
    let sqlitePath: string | undefined;
    let pgSchema: string | undefined;

    if (targetDb === "sqlite") {
      sqlitePath = join(dir, "prood.sqlite");
      db = createSqliteDatabase({ filePath: sqlitePath });
      cleanups.push(async () => {
        await db.close();
        rmSync(dir, { recursive: true, force: true });
      });
    } else {
      const url = process.env.DATABASE_URL!;
      pgSchema = `prood_h2m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      await createPostgresSchema(url, pgSchema);
      db = createPostgresDatabase({ connectionString: url, schema: pgSchema });
      cleanups.push(async () => {
        await db.close();
        await dropPostgresSchema(url, pgSchema!);
        rmSync(dir, { recursive: true, force: true });
      });
    }

    // 1. Migrate to v31 and seed an existing pre-v32 approval + answer row
    const atV31 = await db.migrate({ targetVersion: 31 });
    expect(atV31.currentVersion).toBe(31);

    let nowMs = Date.UTC(2027, 2, 1, 9, 0, 0, 0);
    const clock = { now: () => new Date(nowMs) };
    const ids = createSystemIdGenerator();
    const wsId: WorkspaceId = ids.next("wks");
    const adminId: UserId = ids.next("usr");
    const requesterId: UserId = ids.next("usr");
    const approver1Id: UserId = ids.next("usr");
    const approver2Id: UserId = ids.next("usr");
    const delegateId: UserId = ids.next("usr");
    const nowIso = clock.now().toISOString();

    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wsId,
        slug: "h2-p1-ws",
        name: "H2-P1 Workspace",
        createdAt: nowIso,
      });
      for (const [id, email, role] of [
        [adminId, "admin@h2.test", "admin"],
        [requesterId, "req@h2.test", "member"],
        [approver1Id, "app1@h2.test", "member"],
        [approver2Id, "app2@h2.test", "member"],
        [delegateId, "del@h2.test", "member"],
      ] as const) {
        await repos.users.create({
          id,
          email,
          displayName: email,
          createdAt: nowIso,
          isInstanceAdmin: false,
        });
        await repos.memberships.create({
          id: ids.next("mbr"),
          workspaceId: wsId,
          userId: id,
          role,
          createdAt: nowIso,
        });
      }
    });

    const work = createWorkUseCases({ uow: db.uow, idGenerator: ids, clock });
    const adminActor: AuditActorContext = {
      userId: adminId,
      actorType: "user",
      channel: "web",
    };
    const proj = await work.createProject(adminActor, wsId, {
      name: "H2 Project",
      kind: "general",
      visibility: "workspace",
    });
    if (!proj.ok) throw new Error("expected project");
    const preTaskId = ids.next("tsk");
    await db.kysely
      .insertInto("tasks")
      .values({
        id: preTaskId,
        workspace_id: wsId,
        project_id: proj.data.project.id,
        parent_task_id: null,
        status_id: proj.data.project.statuses[0]?.id ?? null,
        title: "H2 Task",
        description: "",
        assignee_id: null,
        created_by: adminId,
        due_on: "2027-03-31",
        completed_at: null,
        position: 1,
        sort_order: "a0",
        version: 1,
        subject_content_version: 1,
        created_at: nowIso,
        updated_at: nowIso,
        deleted_at: null,
      })
      .execute();
    const task = { ok: true as const, data: { task: { id: preTaskId } } };

    const preApprovalId = ids.next("apr");
    await db.kysely
      .insertInto("task_approvals")
      .values({
        id: preApprovalId,
        workspace_id: wsId,
        task_id: task.data.task.id,
        requested_by: requesterId,
        approver_user_id: approver1Id,
        status: "approved",
        request_note: "",
        decision_note: "",
        decided_by: approver1Id,
        decided_at: nowIso,
        version: 2,
        source: "workflow",
        operation_id: "opr_pre_v32",
        approval_step_id: "manager",
        occurrence: 1,
        policy_id: "single",
        policy_revision: 1,
        approval_mode: "single",
        purpose: "change-due-date",
        subject_content_version: 1,
        due_at_ms: nowMs + 86_400_000,
        decided_at_ms: nowMs,
        create_idempotency_key: "pre-v32-create",
        create_fingerprint: "fp-pre-v32",
        cancel_idempotency_key: null,
        immutable_snapshot_ref: null,
        created_at: nowIso,
        updated_at: nowIso,
      })
      .execute();

    // Insert a legacy v31 answer row directly (without on_behalf_of_user_id / slot_user_id)
    const preAnswerId = ids.next("aan");
    await db.kysely.executeQuery({
      sql:
        targetDb === "sqlite"
          ? `INSERT INTO task_approval_answers (id, approval_id, workspace_id, actor_user_id, answer, request_key, seq, decided_result, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          : `INSERT INTO task_approval_answers (id, approval_id, workspace_id, actor_user_id, answer, request_key, seq, decided_result, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      parameters: [
        preAnswerId,
        preApprovalId,
        wsId,
        approver1Id,
        "approve",
        "pre-v32-key",
        1,
        "approved",
        nowIso,
      ],
      query: { kind: "InsertQueryNode" } as never,
      queryId: { queryId: "h2-p1-pre-v32-answer" },
    });

    // 2. Upgrade to v32 and verify backfill of slot_user_id
    const upgraded = await db.migrate();
    expect(upgraded).toEqual({ appliedVersions: [32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });
    const migratedAnswer = await db.uow.run((repos) =>
      repos.workflowApprovals.findAnswerByApprovalAndSlot(
        preApprovalId,
        approver1Id,
      ),
    );
    expect(migratedAnswer).toMatchObject({
      id: preAnswerId,
      actorUserId: approver1Id,
      onBehalfOfUserId: null,
      slotUserId: approver1Id,
      answer: "approve",
    });

    // 3. Exercise H2-P1 send-back + reassignment + delegation and verify audit outbox & deliveries
    const workflowApprovals = createWorkflowApprovalUseCases({
      uow: db.uow,
      idGenerator: ids,
      clock,
    });
    await workflowApprovals.upsertPolicy({
      workspaceId: wsId,
      policyId: "single",
      revision: 1,
      mode: "single",
      approvalMs: 86_400_000,
      approvers: [approver1Id],
    });
    const op = await workflowApprovals.openOperation({
      workspaceId: wsId,
      taskId: task.data.task.id,
      requesterUserId: requesterId,
      requestedDueOn: "2027-04-15",
    });
    const port = workflowApprovals.createApprovalPort(wsId);
    const created = await port.create(
      {
        tenantId: wsId,
        operationId: op.id,
        approvalStepId: "manager",
        occurrence: 1,
        policyId: "single",
        policyRevision: 1,
        runId: "run-h2",
        nodeId: "approval",
      },
      `h2-create:${op.id}`,
      signal(),
    );
    if (created.status !== "created") throw new Error("expected created");

    const [moveA, moveB] = await Promise.all([
      workflowApprovals.reassignApproval({
        workspaceId: wsId,
        actorUserId: adminId,
        requestId: created.requestId,
        fromUserId: approver1Id,
        toUserId: approver2Id,
        reason: "OOO coverage",
        requestKey: "h2-reassign-1",
      }),
      workflowApprovals.reassignApproval({
        workspaceId: wsId,
        actorUserId: adminId,
        requestId: created.requestId,
        fromUserId: approver1Id,
        toUserId: approver2Id,
        reason: "OOO coverage",
        requestKey: "h2-reassign-1",
      }),
    ]);
    expect(
      [moveA, moveB].sort((a, b) =>
        Number("replayed" in a && a.replayed) -
        Number("replayed" in b && b.replayed),
      ),
    ).toEqual([
      { status: "moved", replayed: false },
      { status: "moved", replayed: true },
    ]);

    // Replacement assignee receives an approval_requested inbox item
    const approver2Inbox = await work.listInbox(
      { userId: approver2Id, actorType: "user", channel: "web" },
      wsId,
    );
    expect(approver2Inbox.ok).toBe(true);
    if (approver2Inbox.ok) {
      expect(
        approver2Inbox.data.items.some(
          (item) =>
            item.kind === "approval_requested" &&
            item.approvalId === created.requestId,
        ),
      ).toBe(true);
    }

    // Reassignment must NOT produce decision events or workflow deliveries
    expect(await workflowApprovals.listDecisionEvents(wsId)).toEqual([]);

    const delegateActor: AuditActorContext = {
      userId: delegateId,
      actorType: "user",
      channel: "web",
    };
    // Before delegation is created, delegate cannot inspect the approval detail
    const detailBefore = await workflowApprovals.getApprovalRequestDetail(
      delegateActor,
      wsId,
      created.requestId,
    );
    expect(detailBefore.ok).toBe(false);
    if (!detailBefore.ok) {
      expect(detailBefore.status).toBe(403);
    }

    const delegated = await workflowApprovals.delegateApproval({
      workspaceId: wsId,
      fromUserId: approver2Id,
      toUserId: delegateId,
      startsAtMs: nowMs,
      endsAtMs: nowMs + 3_600_000,
      requestKey: "h2-delegate-1",
    });
    expect(delegated.status).toBe("delegated");
    if (delegated.status !== "delegated") throw new Error("expected delegated");

    // While delegation is active, delegate can read the approval request detail
    const detailActive = await workflowApprovals.getApprovalRequestDetail(
      delegateActor,
      wsId,
      created.requestId,
    );
    expect(detailActive.ok).toBe(true);
    if (detailActive.ok) {
      expect(detailActive.data.approval.requestId).toBe(created.requestId);
    }

    const answered = await workflowApprovals.answerApproval({
      workspaceId: wsId,
      actorUserId: delegateId,
      onBehalfOfUserId: approver2Id,
      requestId: created.requestId,
      answer: "return",
      requestKey: "h2-return-1",
    });
    expect(answered).toEqual({
      status: "accepted",
      result: "rejected",
      replayed: false,
    });

    const revoked = await workflowApprovals.revokeApprovalDelegation({
      workspaceId: wsId,
      actorUserId: approver2Id,
      delegationId: delegated.delegationId,
    });
    expect(revoked).toEqual({ status: "revoked", replayed: false });

    // Once delegation is revoked, delegate is denied access to the approval detail again
    const detailAfterRevoke = await workflowApprovals.getApprovalRequestDetail(
      delegateActor,
      wsId,
      created.requestId,
    );
    expect(detailAfterRevoke.ok).toBe(false);
    if (!detailAfterRevoke.ok) {
      expect(detailAfterRevoke.status).toBe(403);
    }

    const outboxTypes = (
      await db.kysely
        .selectFrom("outbox_events")
        .select(["event_type"])
        .where("workspace_id", "=", wsId)
        .execute()
    ).map((row) => row.event_type);
    expect(outboxTypes).toContain("approval.reassigned");
    expect(outboxTypes).toContain("approval.delegation.created");
    expect(outboxTypes).toContain("approval.delegation.revoked");
    expect(
      outboxTypes.filter((t) => t === "approval.decision.committed"),
    ).toHaveLength(1);

    const expectedReceipt = await workflowApprovals.getReceipt(
      wsId,
      created.requestId,
    );
    expect(expectedReceipt?.reason).toBe("returned");
    expect(expectedReceipt?.decisions).toEqual([
      { actor: delegateId, answer: "return", onBehalfOf: approver2Id },
    ]);
    expect(expectedReceipt?.reassignments).toEqual([
      {
        from: approver1Id,
        to: approver2Id,
        actor: adminId,
        reason: "OOO coverage",
        at: nowMs,
      },
    ]);

    // 4. Encrypted backup & restore preserves H2-P1 receipt reason, reassignments, and delegations
    const key = {
      kind: "raw-key" as const,
      keyBytes: new Uint8Array(randomBytes(32)),
    };
    let restoredDb: KyselyBackedDatabaseClient;
    if (targetDb === "sqlite") {
      const backupPath = join(dir, "h2-backup.enc");
      const restoredPath = join(dir, "h2-restored.sqlite");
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
      const snapshotPath = join(dir, "h2-pg-snapshot.enc");
      const dstSchema = `prood_h2r_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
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
    ).toEqual(expectedReceipt);
    const restoredQuery = await restoredWorkflow
      .createApprovalPort(wsId)
      .query(created.requestId, signal());
    expect(restoredQuery).toMatchObject({
      status: "terminal",
      decision: { result: "rejected", reason: "returned" },
    });
    const restoredDelegation = await restoredDb.uow.run((repos) =>
      repos.workflowApprovals.findDelegationByKey(wsId, "h2-delegate-1"),
    );
    expect(restoredDelegation).toMatchObject({
      id: delegated.delegationId,
      fromUserId: approver2Id,
      toUserId: delegateId,
      revokedAtMs: nowMs,
    });
  });
});
