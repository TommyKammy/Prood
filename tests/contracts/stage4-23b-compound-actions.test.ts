import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDoc } from "@nobita/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkUseCases,
  deliverNext,
  type AutomationHttpExecutionInput,
  type AutomationHttpExecutorPort,
  type Delivery,
  type DraflowWorkflowDocument,
  type RuleDefinition,
} from "@prood/application";
import type { DbDriverKind } from "@prood/contracts";
import type { ProjectId, StatusId, TaskPublicId, UserId, WorkspaceId } from "@prood/domain";
import { createDraflowOperatorClient } from "@prood/integration-draflow";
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

const OPERATOR_TOKEN = "prood-stage4-23b-operator-token-01";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function createIsolatedClient(): Promise<KyselyBackedDatabaseClient> {
  const dir = mkdtempSync(join(tmpdir(), "prood-23b-"));
  if (targetDb === "sqlite") {
    const client = createSqliteDatabase({ filePath: join(dir, "prood.sqlite") });
    await client.migrate();
    cleanups.push(async () => {
      await client.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    });
    return client;
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is required when PROOD_TEST_DB=postgres");
  }
  const pgSchema = `prood_23b_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  await createPostgresSchema(url, pgSchema);
  const client = createPostgresDatabase({
    connectionString: url,
    schema: pgSchema,
  });
  await client.migrate();
  cleanups.push(async () => {
    await client.close().catch(() => undefined);
    await dropPostgresSchema(url, pgSchema);
    rmSync(dir, { recursive: true, force: true });
  });
  return client;
}

async function startMockDraflowServer(options: {
  organization: string;
  token: string;
}) {
  const grants = new Map<string, { origin: string; enabled: boolean }>();
  const activeRevision = new Map<string, number>();

  const computeReview = (wf: DraflowWorkflowDocument): string =>
    createHash("sha256")
      .update(
        JSON.stringify([
          options.organization,
          activeRevision.get(wf.id) ?? null,
          wf,
        ]),
      )
      .digest("hex");

  const evaluateGrants = (wf: DraflowWorkflowDocument) => {
    const effects = wf.nodes
      .filter((node) => node.type === "draflow.httpRequest")
      .map((node) => {
        const credRef = node.credentials?.httpAuth;
        const url =
          typeof node.parameters.url === "string" ? node.parameters.url : "";
        const method =
          typeof node.parameters.method === "string"
            ? node.parameters.method
            : "GET";
        const parsed = URL.parse(url);
        let grantStatus = "anonymous";
        if (credRef) {
          const grant = grants.get(credRef);
          if (!grant) grantStatus = "noGrant";
          else if (!grant.enabled) grantStatus = "disabled";
          else if (!parsed || parsed.origin !== grant.origin)
            grantStatus = "originMismatch";
          else grantStatus = "matched";
        }
        return {
          workflowId: wf.id,
          revision: activeRevision.get(wf.id) ?? null,
          nodeId: node.id,
          nodeName: node.name,
          phase: "execution" as const,
          kind: ["GET", "HEAD"].includes(method.toUpperCase())
            ? ("read" as const)
            : ("write" as const),
          method: method.toUpperCase(),
          destination: parsed ? parsed.origin + parsed.pathname : null,
          credentialRefs: credRef ? [credRef] : [],
          grantStatus,
        };
      });
    return { triggers: [{ triggerId: "trigger", effects }] };
  };

  const server: HttpServer = createServer(async (req, res) => {
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${options.token}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: 401 }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      op?: string;
      workflow?: DraflowWorkflowDocument;
      review?: string;
      compareActive?: boolean;
    };
    const wf = body.workflow;
    if (!wf) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: 400 }));
      return;
    }
    if (body.op === "preview") {
      const checked = evaluateGrants(wf);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          workflowId: wf.id,
          workflowName: wf.name,
          activeRevision: activeRevision.get(wf.id) ?? null,
          review: computeReview(wf),
          changes: [{ trigger: "trigger", added: checked.triggers[0]!.effects }],
        }),
      );
      return;
    }
    if (body.op === "checkHttpGrants") {
      const checked = evaluateGrants(wf);
      res.writeHead(200, { "content-type": "application/json" });
      if (body.compareActive === true) {
        res.end(
          JSON.stringify({
            workflowId: wf.id,
            workflowName: wf.name,
            activeRevision: activeRevision.get(wf.id) ?? null,
            changes: [{ trigger: "trigger", added: checked.triggers[0]!.effects }],
          }),
        );
      } else {
        res.end(JSON.stringify(checked));
      }
      return;
    }
    if (body.op === "release" || body.op === "releaseWithHttpGrants") {
      const expectedReview = computeReview(wf);
      if (body.review !== expectedReview) {
        res.writeHead(409, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: 409 }));
        return;
      }
      if (body.op === "releaseWithHttpGrants") {
        const checked = evaluateGrants(wf);
        const blocking = checked.triggers[0]!.effects.filter(
          (e) => e.grantStatus !== "matched" && e.grantStatus !== "anonymous",
        );
        if (blocking.length > 0) {
          res.writeHead(422, { "content-type": "application/json" });
          res.end(JSON.stringify(checked));
          return;
        }
      }
      const nextRev = (activeRevision.get(wf.id) ?? 0) + 1;
      activeRevision.set(wf.id, nextRev);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(nextRev));
      return;
    }
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: 400 }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind mock Draflow server");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );

  return {
    baseUrl,
    setGrant(ref: string, origin: string, enabled = true) {
      grants.set(ref, { origin, enabled });
    },
    clearGrant(ref: string) {
      grants.delete(ref);
    },
    bumpActiveRevision(workflowId: string) {
      activeRevision.set(workflowId, (activeRevision.get(workflowId) ?? 0) + 1);
    },
  };
}

interface SeedFixture {
  db: KyselyBackedDatabaseClient;
  ids: ReturnType<typeof createSystemIdGenerator>;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  adminId: UserId;
  approverId: UserId;
  coworkerId: UserId;
  todoStatusId: StatusId;
  doingStatusId: StatusId;
  doneStatusId: StatusId;
  taskId: TaskPublicId;
  existingNoteId: string;
}

async function seedWorkspaceFixture(
  db: KyselyBackedDatabaseClient,
): Promise<SeedFixture> {
  const ids = createSystemIdGenerator();
  const now = "2026-12-05T10:00:00.000Z";
  const workspaceId = ids.next("wks");
  const projectId = ids.next("prj");
  const adminId = ids.next("usr");
  const approverId = ids.next("usr");
  const coworkerId = ids.next("usr");
  const todoStatusId = ids.next("sts");
  const doingStatusId = ids.next("sts");
  const doneStatusId = ids.next("sts");
  const existingNoteId = ids.next("not");

  await db.uow.run(async (repos) => {
    await repos.users.create({
      id: adminId,
      email: "admin-23b@example.com",
      displayName: "Admin Lead",
      isInstanceAdmin: true,
      createdAt: now,
    });
    await repos.users.create({
      id: approverId,
      email: "approver-23b@example.com",
      displayName: "Approver One",
      isInstanceAdmin: false,
      createdAt: now,
    });
    await repos.users.create({
      id: coworkerId,
      email: "coworker-23b@example.com",
      displayName: "Coworker Two",
      isInstanceAdmin: false,
      createdAt: now,
    });
    await repos.workspaces.create({
      id: workspaceId,
      name: "Stage4 23b Workspace",
      slug: `stage4-23b-${workspaceId.slice(-6)}`,
      createdAt: now,
    });
    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId,
      userId: adminId,
      role: "admin",
      createdAt: now,
    });
    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId,
      userId: approverId,
      role: "member",
      createdAt: now,
    });
    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId,
      userId: coworkerId,
      role: "member",
      createdAt: now,
    });
    await repos.projects.create({
      id: projectId,
      workspaceId,
      name: "Automation Project",
      kind: "general",
      description: "",
      visibility: "workspace",
      createdAt: now,
    });
    await repos.statuses.create({
      id: todoStatusId,
      workspaceId,
      projectId,
      name: "Todo",
      category: "todo",
      position: 0,
      createdAt: now,
    });
    await repos.statuses.create({
      id: doingStatusId,
      workspaceId,
      projectId,
      name: "In Progress",
      category: "in_progress",
      position: 1,
      createdAt: now,
    });
    await repos.statuses.create({
      id: doneStatusId,
      workspaceId,
      projectId,
      name: "Done",
      category: "done",
      position: 2,
      createdAt: now,
    });
    const existingDoc = JSON.stringify({
      version: 1,
      id: `doc_${existingNoteId.slice(4)}`,
      title: "Existing Project Spec",
      blocks: [
        {
          id: "blk_existing001",
          type: "paragraph",
          text: [{ text: "Original content must never be overwritten." }],
          props: {},
          children: [],
        },
      ],
    });
    await repos.notes.create({
      id: existingNoteId,
      workspaceId,
      projectId,
      title: "Existing Project Spec",
      icon: null,
      docJson: existingDoc,
      searchText: "existing project spec original content must never be overwritten.",
      createdBy: adminId,
      createdAt: now,
    });
  });

  const work = createWorkUseCases({
    uow: db.uow,
    idGenerator: ids,
    clock: { now: () => new Date("2026-12-05T10:01:00.000Z") },
    realtimeHub: createRealtimeHub(),
  });
  const created = await work.createTask(
    { userId: adminId, actorType: "user", channel: "web" },
    projectId,
    {
      title: "Ship release checklist",
      statusId: todoStatusId,
    },
  );
  if (!created.ok) {
    throw new Error(`Failed to create seed task: ${created.code}`);
  }

  return {
    db,
    ids,
    workspaceId,
    projectId,
    adminId,
    approverId,
    coworkerId,
    todoStatusId,
    doingStatusId,
    doneStatusId,
    taskId: created.data.task.id,
    existingNoteId,
  };
}

describe(`Stage 4 PR 23b compound automation & safety (${targetDb})`, () => {
  it("dry-run (simulateAutomation) produces full compound breakdown with strictly 0 writes and 0 HTTP calls", async () => {
    const db = await createIsolatedClient();
    const fx = await seedWorkspaceFixture(db);
    const httpCalls: AutomationHttpExecutionInput[] = [];
    const httpExecutor: AutomationHttpExecutorPort = {
      async execute(input) {
        httpCalls.push(input);
        return { ok: true, status: 200 };
      },
    };
    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock: { now: () => new Date("2026-12-05T10:05:00.000Z") },
      realtimeHub: createRealtimeHub(),
      automationHttpExecutor: httpExecutor,
    });

    const countSnapshot = async () => {
      const [tasks, comments, approvals, notes, inbox, receipts, deliveries, outbox] =
        await Promise.all([
          db.kysely.selectFrom("tasks").select("id").execute(),
          db.kysely.selectFrom("task_comments").select("id").execute(),
          db.kysely.selectFrom("task_approvals").select("id").execute(),
          db.kysely.selectFrom("notes").select("id").execute(),
          db.kysely.selectFrom("inbox_items").select("id").execute(),
          db.kysely.selectFrom("automation_receipts").select("run_id").execute(),
          db.kysely.selectFrom("automation_deliveries").select("event_id").execute(),
          db.kysely.selectFrom("outbox_events").select("id").execute(),
        ]);
      return {
        tasks: tasks.length,
        comments: comments.length,
        approvals: approvals.length,
        notes: notes.length,
        inbox: inbox.length,
        receipts: receipts.length,
        deliveries: deliveries.length,
        outbox: outbox.length,
      };
    };

    const beforeCounts = await countSnapshot();

    const definition: RuleDefinition = {
      when: "manual",
      apply: true,
      reversible: true,
      action: { field: "statusId", value: fx.doingStatusId },
      extraActions: [
        { type: "add_comment", body: "Dry run comment" },
        {
          type: "create_subtask",
          title: "Dry run subtask",
          assigneeId: fx.coworkerId,
          statusId: fx.todoStatusId,
        },
        {
          type: "request_approval",
          approverUserId: fx.approverId,
          note: "Please approve",
        },
        {
          type: "request_approval",
          approverUserId: fx.approverId,
          note: "Duplicate approval for same approver should simulate as would_skip",
        },
        {
          type: "create_note",
          title: "Dry run handoff",
          body: "Should never be persisted",
        },
      ],
      httpRequest: {
        method: "POST",
        url: "https://hooks.example.com/dryrun",
        credentialRef: "hooks.key",
      },
    };

    const sim = await work.simulateAutomation(
      { userId: fx.adminId, actorType: "user", channel: "web" },
      fx.projectId,
      "dry_run_compound",
      fx.taskId,
      definition,
    );

    expect(sim.ok).toBe(true);
    if (!sim.ok) return;
    expect(sim.data.dryRun).toBe(true);
    expect(sim.data.status).toBe("prepared");
    expect(sim.data.reason).toBe("eligible");
    expect(sim.data.actions?.map((a) => [a.type, a.status])).toEqual([
      ["update_task", "would_apply"],
      ["add_comment", "would_apply"],
      ["create_subtask", "would_apply"],
      ["request_approval", "would_apply"],
      ["request_approval", "would_skip"],
      ["create_note", "would_apply"],
      ["http_request", "would_apply"],
    ]);

    const afterCounts = await countSnapshot();
    expect(afterCounts).toEqual(beforeCounts);
    expect(httpCalls).toHaveLength(0);
  });

  it("executes compound actions atomically, creates separate new note & normal task approval, dispatches HTTP once out-of-tx, and replays idempotently", async () => {
    const db = await createIsolatedClient();
    const fx = await seedWorkspaceFixture(db);
    const draflow = await startMockDraflowServer({
      organization: fx.workspaceId,
      token: OPERATOR_TOKEN,
    });
    draflow.setGrant("hooks.notify", "https://hooks.example.com", true);

    const httpCalls: AutomationHttpExecutionInput[] = [];
    const httpExecutor: AutomationHttpExecutorPort = {
      async execute(input) {
        httpCalls.push(input);
        return { ok: true, status: 202 };
      },
    };
    const draflowClient = createDraflowOperatorClient({
      baseUrl: draflow.baseUrl,
      serviceToken: OPERATOR_TOKEN,
    });
    const clock = { now: () => new Date("2026-12-05T10:10:00.000Z") };
    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock,
      realtimeHub: createRealtimeHub(),
      draflowPublication: draflowClient,
      automationHttpExecutor: httpExecutor,
    });

    const definition: RuleDefinition = {
      when: "manual",
      apply: true,
      reversible: true,
      action: { field: "statusId", value: fx.doingStatusId },
      extraActions: [
        { type: "add_comment", body: "Automated handoff comment" },
        {
          type: "create_subtask",
          title: "Automated QA check",
          assigneeId: fx.coworkerId,
          statusId: fx.todoStatusId,
        },
        {
          type: "request_approval",
          approverUserId: fx.approverId,
          note: "Sign off QA",
        },
        {
          type: "create_note",
          title: "Existing Project Spec",
          body: "Automated separate note body\nSecond line",
        },
      ],
      httpRequest: {
        method: "POST",
        url: "https://hooks.example.com/events",
        credentialRef: "hooks.notify",
      },
    };

    const adminActor = {
      userId: fx.adminId,
      actorType: "user" as const,
      channel: "web" as const,
    };

    // Phase 9 preview
    const preview = await work.manageAutomation(
      adminActor,
      fx.projectId,
      "handoff_rule",
      {
        op: "preview",
        revision: 0,
        delegate: fx.adminId,
        definition,
      },
    );
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.data.draflow?.connected).toBe(true);
    expect(preview.data.draflow?.review).toMatch(/^[a-f0-9]{64}$/);
    expect(preview.data.draflow?.httpGrants?.blocked).toBe(false);

    // Phase 10 publish with review digest
    const publish = await work.manageAutomation(
      adminActor,
      fx.projectId,
      "handoff_rule",
      {
        op: "publish",
        revision: 0,
        delegate: fx.adminId,
        definition,
        review: preview.data.draflow!.review,
        requireHttpGrants: true,
      },
    );
    expect(publish.ok).toBe(true);

    // Trigger rule manually
    const manual = await work.manualAutomation(
      adminActor,
      fx.projectId,
      "handoff_rule",
      fx.taskId,
    );
    expect(manual.ok).toBe(true);

    let capturedDelivery: Delivery | null = null;
    const runId = "run_23b_compound_001";
    const delivered = await deliverNext(
      { uow: db.uow, clock, idGenerator: fx.ids },
      fx.workspaceId,
      async (delivery) => {
        capturedDelivery = delivery;
        return runId;
      },
    );
    expect(delivered).toBe(true);
    expect(capturedDelivery).not.toBeNull();
    const delivery = capturedDelivery!;

    // Execute once
    const firstExec = await work.executeAutomation(
      fx.workspaceId,
      delivery.event,
      delivery.rule,
      runId,
      fx.projectId,
      delivery.revision,
    );
    expect(firstExec.status).toBe("applied");
    expect("effects" in firstExec && firstExec.effects).toBeTruthy();
    if ("effects" in firstExec && firstExec.effects) {
      expect(firstExec.effects.commentIds).toHaveLength(1);
      expect(firstExec.effects.subtaskIds).toHaveLength(1);
      expect(firstExec.effects.approvalIds).toHaveLength(1);
      expect(firstExec.effects.noteIds).toHaveLength(1);
      expect(firstExec.effects.httpDispatched).toBe(true);
      expect(firstExec.effects.httpStatus).toBe(202);
    }

    // Verify out-of-tx HTTP call
    expect(httpCalls).toHaveLength(1);
    expect(httpCalls[0]!.operationKey).toBe(
      `prood_http:${fx.workspaceId}:${runId}`,
    );

    // Verify all persisted business effects
    await db.uow.run(async (repos) => {
      const updatedTask = await repos.tasks.findById(fx.taskId);
      expect(updatedTask?.statusId).toBe(fx.doingStatusId);

      const comments = await repos.taskComments.listByTask(fx.taskId);
      expect(comments).toHaveLength(1);
      expect(comments[0]!.body).toBe("Automated handoff comment");

      const subtasks = await repos.tasks.listSubtasksByParentIds([fx.taskId]);
      expect(subtasks).toHaveLength(1);
      expect(subtasks[0]!.title).toBe("Automated QA check");
      expect(subtasks[0]!.projectId).toBeNull();
      expect(subtasks[0]!.assigneeId).toBe(fx.coworkerId);
      expect(subtasks[0]!.statusId).toBe(fx.todoStatusId);

      // Normal task approval (distinct from workflow/portfolio approvals)
      const approvals = await repos.taskApprovals.listByTask(fx.taskId);
      expect(approvals).toHaveLength(1);
      expect(approvals[0]!.approverUserId).toBe(fx.approverId);
      expect(approvals[0]!.source ?? "manual").toBe("manual");

      const inboxItems = await repos.inboxItems.listByRecipient({
        workspaceId: fx.workspaceId,
        recipientUserId: fx.approverId,
      });
      expect(
        inboxItems.some((item) => item.approvalId === approvals[0]!.id),
      ).toBe(true);

      // Brand-new note created WITHOUT overwriting the existing note of the same title
      const notes = await repos.notes.listVisible({
        workspaceId: fx.workspaceId,
        allowedProjectIds: [fx.projectId],
        projectId: fx.projectId,
      });
      expect(notes).toHaveLength(2);
      const original = notes.find((n) => n.id === fx.existingNoteId);
      const createdNote = notes.find((n) => n.id !== fx.existingNoteId);
      expect(original?.docJson).toContain(
        "Original content must never be overwritten.",
      );
      expect(createdNote).toBeDefined();
      const parsedNobita = parseDoc(JSON.parse(createdNote!.docJson));
      expect(parsedNobita.blocks).toHaveLength(2);
      const revisions = await repos.notes.listRevisions(createdNote!.id);
      expect(revisions).toHaveLength(1);
    });

    // Verify comment appears in TaskPane timeline projection
    const timeline = await work.listTaskTimeline(adminActor, fx.taskId, {});
    expect(timeline.ok).toBe(true);
    if (timeline.ok) {
      expect(
        timeline.data.page.entries.some(
          (entry) =>
            entry.family === "comment" &&
            entry.summary.includes("Automated handoff comment"),
        ),
      ).toBe(true);
    }

    // Verify HTTP audit event recorded in outbox
    const httpOutbox = await db.kysely
      .selectFrom("outbox_events")
      .selectAll()
      .where("event_type", "=", "automation.http.succeeded")
      .execute();
    expect(httpOutbox).toHaveLength(1);

    // Idempotent replay with same (workspace, run) applies 0 extra effects, 0 extra HTTP calls,
    // and preserves persisted HTTP status/outcome on the receipt.
    const replay = await work.executeAutomation(
      fx.workspaceId,
      delivery.event,
      delivery.rule,
      runId,
      fx.projectId,
      delivery.revision,
    );
    expect(replay.status).toBe("applied");
    expect("effects" in replay && replay.effects?.httpDispatched).toBe(true);
    expect("effects" in replay && replay.effects?.httpOk).toBe(true);
    expect("effects" in replay && replay.effects?.httpStatus).toBe(202);
    expect(httpCalls).toHaveLength(1);

    // automationHistory exposes both the applied receipt (with persisted HTTP status) and automation.http.succeeded
    const history = await work.automationHistory(adminActor, fx.projectId, fx.taskId);
    expect(history.ok).toBe(true);
    expect((await db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.eventType === "automation.http.succeeded" && e.payload.run === runId)).toEqual([
      expect.objectContaining({ targetId: fx.taskId, actorUserId: fx.adminId, outcome: "succeeded" }),
    ]);
    if (history.ok) {
      expect(
        history.data.entries.some(
          (entry) => entry.event === "automation.http.succeeded" && entry.run === runId,
        ),
      ).toBe(true);
      const appliedEntry = history.data.entries.find(
        (entry) => entry.event === "automation.applied" && entry.run === runId,
      );
      expect(
        appliedEntry && "effects" in appliedEntry && appliedEntry.effects?.httpOk,
      ).toBe(true);
      expect(
        appliedEntry && "effects" in appliedEntry && appliedEntry.effects?.httpStatus,
      ).toBe(202);
    }

    const [commentRows, subtaskRows, approvalRows, noteRows] = await Promise.all([
      db.kysely.selectFrom("task_comments").select("id").execute(),
      db.kysely
        .selectFrom("tasks")
        .select("id")
        .where("parent_task_id", "=", fx.taskId)
        .execute(),
      db.kysely.selectFrom("task_approvals").select("id").execute(),
      db.kysely.selectFrom("notes").select("id").execute(),
    ]);
    expect(commentRows).toHaveLength(1);
    expect(subtaskRows).toHaveLength(1);
    expect(approvalRows).toHaveLength(1);
    expect(noteRows).toHaveLength(2);
  });

  it("denies immediately on delegate disable (disabledAt), demotion, departure, or delegation revocation with 0 writes and 0 HTTP calls", async () => {
    const scenarios = [
      "disabled",
      "demoted",
      "departed",
      "revoked",
    ] as const;

    for (const scenario of scenarios) {
      const db = await createIsolatedClient();
      const fx = await seedWorkspaceFixture(db);
      const httpCalls: AutomationHttpExecutionInput[] = [];
      const clock = { now: () => new Date("2026-12-05T10:15:00.000Z") };
      const work = createWorkUseCases({
        uow: db.uow,
        idGenerator: fx.ids,
        clock,
        realtimeHub: createRealtimeHub(),
        automationHttpExecutor: {
          async execute(input) {
            httpCalls.push(input);
            return { ok: true, status: 200 };
          },
        },
      });
      const adminActor = {
        userId: fx.adminId,
        actorType: "user" as const,
        channel: "web" as const,
      };
      const def: RuleDefinition = {
        when: "manual",
        apply: true,
        action: { field: "statusId", value: fx.doingStatusId },
        extraActions: [
          { type: "add_comment", body: `Should not write (${scenario})` },
        ],
      };

      const pub = await work.manageAutomation(
        adminActor,
        fx.projectId,
        `deny_${scenario}`,
        { op: "publish", revision: 0, delegate: fx.adminId, definition: def },
      );
      expect(pub.ok).toBe(true);

      const manual = await work.manualAutomation(
        adminActor,
        fx.projectId,
        `deny_${scenario}`,
        fx.taskId,
      );
      expect(manual.ok).toBe(true);

      let deliveredItem: Delivery | null = null;
      const runId = `run_deny_${scenario}`;
      await deliverNext(
        { uow: db.uow, clock, idGenerator: fx.ids },
        fx.workspaceId,
        async (d) => {
          deliveredItem = d;
          return runId;
        },
      );
      expect(deliveredItem).not.toBeNull();

      // Mutate authorization state before execution
      if (scenario === "disabled") {
        await db.kysely
          .updateTable("users")
          .set({ disabled_at: "2026-12-05T10:16:00.000Z" })
          .where("id", "=", fx.adminId)
          .execute();
      } else if (scenario === "demoted") {
        await db.kysely
          .updateTable("workspace_memberships")
          .set({ role: "viewer" })
          .where("workspace_id", "=", fx.workspaceId)
          .where("user_id", "=", fx.adminId)
          .execute();
      } else if (scenario === "departed") {
        await db.kysely
          .deleteFrom("workspace_memberships")
          .where("workspace_id", "=", fx.workspaceId)
          .where("user_id", "=", fx.adminId)
          .execute();
      } else if (scenario === "revoked") {
        const stopRes = await work.manageAutomation(
          adminActor,
          fx.projectId,
          `deny_${scenario}`,
          { op: "stop", revision: 1 },
        );
        expect(stopRes.ok).toBe(true);
      }

      const exec = await work.executeAutomation(
        fx.workspaceId,
        deliveredItem!.event,
        deliveredItem!.rule,
        runId,
        fx.projectId,
        deliveredItem!.revision,
      );
      expect(exec.status).toBe("denied");
      expect(httpCalls).toHaveLength(0);

      const comments = await db.kysely
        .selectFrom("task_comments")
        .select("id")
        .execute();
      expect(comments).toHaveLength(0);
    }
  });

  it("conditionally compensates (undo) unmodified tasks and safely skips (409 CONFLICT) after another user edits the task", async () => {
    const db = await createIsolatedClient();
    const fx = await seedWorkspaceFixture(db);
    const clock = { now: () => new Date("2026-12-05T10:20:00.000Z") };
    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock,
      realtimeHub: createRealtimeHub(),
    });
    const adminActor = {
      userId: fx.adminId,
      actorType: "user" as const,
      channel: "web" as const,
    };
    const coworkerActor = {
      userId: fx.coworkerId,
      actorType: "user" as const,
      channel: "web" as const,
    };

    const def: RuleDefinition = {
      when: "manual",
      apply: true,
      reversible: true,
      action: { field: "statusId", value: fx.doingStatusId },
      extraActions: [{ type: "add_comment", body: "Automated status bump" }],
    };

    const pub = await work.manageAutomation(
      adminActor,
      fx.projectId,
      "reversible_rule",
      { op: "publish", revision: 0, delegate: fx.adminId, definition: def },
    );
    expect(pub.ok).toBe(true);

    // Run 1: Undo succeeds when task has not been edited by another user
    await work.manualAutomation(
      adminActor,
      fx.projectId,
      "reversible_rule",
      fx.taskId,
    );
    let d1: Delivery | null = null;
    await deliverNext(
      { uow: db.uow, clock, idGenerator: fx.ids },
      fx.workspaceId,
      async (d) => {
        d1 = d;
        return "run_undo_ok";
      },
    );
    const exec1 = await work.executeAutomation(
      fx.workspaceId,
      d1!.event,
      d1!.rule,
      "run_undo_ok",
      fx.projectId,
      d1!.revision,
    );
    expect(exec1.status).toBe("applied");

    const undoOk = await work.decideAutomation(
      adminActor,
      fx.projectId,
      "reversible_rule",
      "run_undo_ok",
      "undo",
    );
    expect(undoOk.ok).toBe(true);
    expect(await db.uow.run(r => r.outbox.listAll())).toContainEqual(expect.objectContaining({
      eventType: "automation.undo", targetId: fx.taskId, actorUserId: fx.adminId, outcome: "succeeded",
    }));

    const afterUndo = await db.uow.run((r) => r.tasks.findById(fx.taskId));
    expect(afterUndo?.statusId).toBe(fx.todoStatusId);

    // Run 2: Another user edits the task after automation applied -> undo MUST safely skip (409)
    await work.manualAutomation(
      adminActor,
      fx.projectId,
      "reversible_rule",
      fx.taskId,
    );
    let d2: Delivery | null = null;
    await deliverNext(
      { uow: db.uow, clock, idGenerator: fx.ids },
      fx.workspaceId,
      async (d) => {
        d2 = d;
        return "run_undo_conflict";
      },
    );
    const exec2 = await work.executeAutomation(
      fx.workspaceId,
      d2!.event,
      d2!.rule,
      "run_undo_conflict",
      fx.projectId,
      d2!.revision,
    );
    expect(exec2.status).toBe("applied");

    const currentTask = await db.uow.run((r) => r.tasks.findById(fx.taskId));
    const userEdit = await work.updateTask(coworkerActor, fx.taskId, {
      title: "Coworker updated title",
      statusId: fx.doneStatusId,
      expectedVersion: currentTask!.version,
    });
    expect(userEdit.ok).toBe(true);

    const undoConflict = await work.decideAutomation(
      adminActor,
      fx.projectId,
      "reversible_rule",
      "run_undo_conflict",
      "undo",
    );
    expect(undoConflict.ok).toBe(false);
    if (!undoConflict.ok) {
      expect(undoConflict.status).toBe(409);
      expect(undoConflict.code).toBe("CONFLICT");
    }

    const preservedTask = await db.uow.run((r) => r.tasks.findById(fx.taskId));
    expect(preservedTask?.statusId).toBe(fx.doneStatusId);
    expect(preservedTask?.title).toBe("Coworker updated title");
  });

  it("enforces Phase 9–10 review digest & HTTP grant pre-check (422 vs 409 vs 200) and returns definitions in automationOptions", async () => {
    const db = await createIsolatedClient();
    const fx = await seedWorkspaceFixture(db);
    const draflow = await startMockDraflowServer({
      organization: fx.workspaceId,
      token: OPERATOR_TOKEN,
    });
    const draflowClient = createDraflowOperatorClient({
      baseUrl: draflow.baseUrl,
      serviceToken: OPERATOR_TOKEN,
    });
    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock: { now: () => new Date("2026-12-05T10:30:00.000Z") },
      realtimeHub: createRealtimeHub(),
      draflowPublication: draflowClient,
    });
    const adminActor = {
      userId: fx.adminId,
      actorType: "user" as const,
      channel: "web" as const,
    };
    const definition: RuleDefinition = {
      when: "status.changed",
      to: fx.doneStatusId,
      apply: true,
      action: { field: "statusId", value: fx.doneStatusId },
      extraActions: [{ type: "add_comment", body: "Notified external webhook" }],
      httpRequest: {
        method: "POST",
        url: "https://hooks.example.com/release",
        credentialRef: "hooks.release",
      },
    };

    // 1. Preview & check_grants before grant exists -> blocked: true
    const preview1 = await work.manageAutomation(
      adminActor,
      fx.projectId,
      "release_hook",
      { op: "preview", revision: 0, delegate: fx.adminId, definition },
    );
    expect(preview1.ok).toBe(true);
    if (!preview1.ok) return;
    expect(preview1.data.draflow?.httpGrants?.blocked).toBe(true);

    // 2. Publish while grant missing -> 422 HTTP_GRANT_DRIFT
    const blockedPub = await work.manageAutomation(
      adminActor,
      fx.projectId,
      "release_hook",
      {
        op: "publish",
        revision: 0,
        delegate: fx.adminId,
        definition,
        review: preview1.data.draflow!.review,
        requireHttpGrants: true,
      },
    );
    expect(blockedPub.ok).toBe(false);
    if (!blockedPub.ok) {
      expect(blockedPub.status).toBe(422);
      expect(blockedPub.code).toBe("HTTP_GRANT_DRIFT");
    }

    // 3. Grant added -> check_grants reports ready
    draflow.setGrant("hooks.release", "https://hooks.example.com", true);
    const grantCheck = await work.manageAutomation(
      adminActor,
      fx.projectId,
      "release_hook",
      { op: "check_grants", revision: 0, delegate: fx.adminId, definition },
    );
    expect(grantCheck.ok).toBe(true);
    if (!grantCheck.ok) return;
    expect(grantCheck.data.draflow?.httpGrants?.blocked).toBe(false);

    // 4. Stale review digest (Draflow active revision bumped) -> 409 CONFLICT
    draflow.bumpActiveRevision(preview1.data.draflow!.workflowId);
    const stalePub = await work.manageAutomation(
      adminActor,
      fx.projectId,
      "release_hook",
      {
        op: "publish",
        revision: 0,
        delegate: fx.adminId,
        definition,
        review: preview1.data.draflow!.review,
        requireHttpGrants: true,
      },
    );
    expect(stalePub.ok).toBe(false);
    if (!stalePub.ok) {
      expect(stalePub.status).toBe(409);
      expect(stalePub.code).toBe("VERSION_CONFLICT");
    }

    // 5. Fresh preview + publish -> 200 OK
    const preview2 = await work.manageAutomation(
      adminActor,
      fx.projectId,
      "release_hook",
      { op: "preview", revision: 0, delegate: fx.adminId, definition },
    );
    expect(preview2.ok).toBe(true);
    if (!preview2.ok) return;

    const okPub = await work.manageAutomation(
      adminActor,
      fx.projectId,
      "release_hook",
      {
        op: "publish",
        revision: 0,
        delegate: fx.adminId,
        definition,
        review: preview2.data.draflow!.review,
        requireHttpGrants: true,
      },
    );
    expect(okPub.ok).toBe(true);

    // 6. automationOptions includes saved rule definition with extraActions & httpRequest
    const opts = await work.automationOptions(adminActor, fx.projectId);
    expect(opts.ok).toBe(true);
    if (!opts.ok) return;
    const saved = opts.data.rules.find((r) => r.rule === "release_hook");
    expect(saved?.definition?.extraActions).toHaveLength(1);
    expect(saved?.definition?.httpRequest?.url).toBe(
      "https://hooks.example.com/release",
    );
  });

  it("allocates issue keys for automation subtasks, requires write-capable approvers, resets HTTP plan on tx retry, and persists HTTP failures", async () => {
    const db = await createIsolatedClient();
    const fx = await seedWorkspaceFixture(db);
    const viewerId = fx.ids.next("usr");
    const now = "2026-12-05T10:35:00.000Z";
    await db.uow.run(async (repos) => {
      await repos.users.create({
        id: viewerId,
        email: "viewer-23b@example.com",
        displayName: "Read Only Viewer",
        isInstanceAdmin: false,
        createdAt: now,
      });
      await repos.memberships.create({
        id: fx.ids.next("mbr"),
        workspaceId: fx.workspaceId,
        userId: viewerId,
        role: "viewer",
        createdAt: now,
      });
    });

    const clock = { now: () => new Date("2026-12-05T10:36:00.000Z") };
    const httpCalls: AutomationHttpExecutionInput[] = [];
    let httpShouldFail = true;
    const httpExecutor: AutomationHttpExecutorPort = {
      async execute(input) {
        httpCalls.push(input);
        if (httpShouldFail) {
          return { ok: false, status: 500, errorCode: "upstream_500" };
        }
        return { ok: true, status: 200 };
      },
    };
    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock,
      realtimeHub: createRealtimeHub(),
      automationHttpExecutor: httpExecutor,
    });
    const adminActor = {
      userId: fx.adminId,
      actorType: "user" as const,
      channel: "web" as const,
    };

    // 1. Viewer approver MUST be rejected on publish & simulate
    const viewerApprovalRule: RuleDefinition = {
      when: "manual",
      apply: true,
      action: { field: "statusId", value: fx.doingStatusId },
      extraActions: [{ type: "request_approval", approverUserId: viewerId }],
    };
    const viewerPub = await work.manageAutomation(
      adminActor,
      fx.projectId,
      "viewer_approval_rule",
      {
        op: "publish",
        revision: 0,
        delegate: fx.adminId,
        definition: viewerApprovalRule,
      },
    );
    expect(viewerPub.ok).toBe(false);
    if (!viewerPub.ok) expect(viewerPub.status).toBe(400);

    // 2. Enable development project issue keys (AUTO-*) and verify create_subtask allocates an issue key
    const displayedWorkspace = await work.getWorkspaceSettings(adminActor, fx.workspaceId);
    if (!displayedWorkspace.ok) throw new Error(displayedWorkspace.code);
    const wsSettings = await work.updateWorkspaceSettings(adminActor, fx.workspaceId, {
      expectedUpdatedAt: displayedWorkspace.data.settings.updatedAt,
      devProjectsEnabled: true,
    });
    expect(wsSettings.ok).toBe(true);
    const devEnabled = await work.enableDevProject(adminActor, fx.projectId, {
      prefix: "AUTO",
    });
    expect(devEnabled.ok).toBe(true);

    const subtaskAndHttpRule: RuleDefinition = {
      when: "manual",
      apply: true,
      action: { field: "statusId", value: fx.doingStatusId },
      extraActions: [
        { type: "create_subtask", title: "Keyed subtask", statusId: fx.todoStatusId },
      ],
      httpRequest: {
        method: "POST",
        url: "https://hooks.example.com/fail-once",
      },
    };
    // Publish via Draflow mock so httpRequest is allowed
    const draflow = await startMockDraflowServer({
      organization: fx.workspaceId,
      token: OPERATOR_TOKEN,
    });
    const workWithDraflow = createWorkUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock,
      realtimeHub: createRealtimeHub(),
      draflowPublication: createDraflowOperatorClient({
        baseUrl: draflow.baseUrl,
        serviceToken: OPERATOR_TOKEN,
      }),
      automationHttpExecutor: httpExecutor,
    });
    const prev = await workWithDraflow.manageAutomation(
      adminActor,
      fx.projectId,
      "subtask_http_fail",
      {
        op: "preview",
        revision: 0,
        delegate: fx.adminId,
        definition: subtaskAndHttpRule,
      },
    );
    expect(prev.ok).toBe(true);
    if (!prev.ok) return;
    const pub = await workWithDraflow.manageAutomation(
      adminActor,
      fx.projectId,
      "subtask_http_fail",
      {
        op: "publish",
        revision: 0,
        delegate: fx.adminId,
        definition: subtaskAndHttpRule,
        review: prev.data.draflow!.review,
        requireHttpGrants: true,
      },
    );
    expect(pub.ok).toBe(true);

    await workWithDraflow.manualAutomation(
      adminActor,
      fx.projectId,
      "subtask_http_fail",
      fx.taskId,
    );
    let del1: Delivery | null = null;
    await deliverNext(
      { uow: db.uow, clock, idGenerator: fx.ids },
      fx.workspaceId,
      async (d) => {
        del1 = d;
        return "run_subtask_http_fail";
      },
    );

    const execFail = await workWithDraflow.executeAutomation(
      fx.workspaceId,
      del1!.event,
      del1!.rule,
      "run_subtask_http_fail",
      fx.projectId,
      del1!.revision,
    );
    expect(execFail.status).toBe("applied");
    expect(await workWithDraflow.lookupBusinessReceipt({
      ...del1!, run: "run_subtask_http_fail",
    })).toEqual({ status: "applied" });
    expect("effects" in execFail && execFail.effects?.subtaskIds).toHaveLength(1);
    const createdSubtaskId =
      "effects" in execFail ? execFail.effects!.subtaskIds[0]! : "";

    // Verify subtask received a development issue key (AUTO-2) atomically
    await db.uow.run(async (repos) => {
      const keyMap = await repos.issueKeys.findByTaskIds([
        createdSubtaskId as TaskPublicId,
      ]);
      const subtaskKey = keyMap.get(createdSubtaskId as TaskPublicId);
      expect(subtaskKey).toBeDefined();
      expect(subtaskKey?.currentPrefix).toBe("AUTO");
      expect(subtaskKey?.issueNumber).toBeGreaterThanOrEqual(2);
    });

    // Verify HTTP 500 failure is persisted on replay (without re-dispatching) and visible in history
    const replayFail = await workWithDraflow.executeAutomation(
      fx.workspaceId,
      del1!.event,
      del1!.rule,
      "run_subtask_http_fail",
      fx.projectId,
      del1!.revision,
    );
    expect(replayFail.status).toBe("applied");
    expect("effects" in replayFail && replayFail.effects?.httpOk).toBe(false);
    expect("effects" in replayFail && replayFail.effects?.httpStatus).toBe(500);
    expect("effects" in replayFail && replayFail.effects?.httpErrorCode).toBe(
      "upstream_500",
    );
    expect(httpCalls).toHaveLength(1);

    const hist = await workWithDraflow.automationHistory(
      adminActor,
      fx.projectId,
      fx.taskId,
    );
    expect(hist.ok).toBe(true);
    expect((await db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.eventType === "automation.http.failed" && e.payload.run === "run_subtask_http_fail")).toEqual([
      expect.objectContaining({ targetId: fx.taskId, actorUserId: fx.adminId, outcome: "denied" }),
    ]);
    if (hist.ok) {
      expect(
        hist.data.entries.some(
          (entry) =>
            entry.event === "automation.http.failed" &&
            entry.run === "run_subtask_http_fail",
        ),
      ).toBe(true);
    }

    // 3. Transient tx retry where retry hits `canceled` MUST NOT dispatch rolled-back HTTP plan
    httpShouldFail = false;
    await workWithDraflow.manualAutomation(
      adminActor,
      fx.projectId,
      "subtask_http_fail",
      fx.taskId,
    );
    let del2: Delivery | null = null;
    await deliverNext(
      { uow: db.uow, clock, idGenerator: fx.ids },
      fx.workspaceId,
      async (d) => {
        del2 = d;
        return "run_retry_rollback";
      },
    );

    let txAttempts = 0;
    let allowStart = true;
    const flakyUow = {
      async run<T>(fn: Parameters<typeof db.uow.run<T>>[0]): Promise<T> {
        txAttempts += 1;
        if (txAttempts === 1) {
          // Simulate a rolled-back first attempt (e.g. serialization conflict after callback assigned plan)
          try {
            await db.uow.run(async (repos) => {
              await fn(repos);
              throw new Error("SIMULATED_TRANSIENT_ROLLBACK");
            });
          } catch (err) {
            if (
              !(err instanceof Error) ||
              err.message !== "SIMULATED_TRANSIENT_ROLLBACK"
            ) {
              throw err;
            }
          }
          allowStart = false;
          return db.uow.run(fn);
        }
        return db.uow.run(fn);
      },
    };
    const flakyWork = createWorkUseCases({
      uow: flakyUow,
      idGenerator: fx.ids,
      clock,
      realtimeHub: createRealtimeHub(),
      automationHttpExecutor: httpExecutor,
    });
    const retryRes = await flakyWork.executeAutomation(
      fx.workspaceId,
      del2!.event,
      del2!.rule,
      "run_retry_rollback",
      fx.projectId,
      del2!.revision,
      false,
      () => allowStart,
    );
    expect(retryRes.status).toBe("canceled");
    // HTTP call count MUST still be 1 (the rolled-back attempt did NOT leak its HTTP plan!)
    expect(httpCalls).toHaveLength(1);

    // 4. Executing an httpRequest rule WITHOUT automationHttpExecutor MUST deny before commit
    // (0 task/subtask writes, 0 receipt) and remain recoverable once an executor is configured.
    const workWithoutHttp = createWorkUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock,
      realtimeHub: createRealtimeHub(),
    });
    const subtasksBefore = await db.kysely
      .selectFrom("tasks")
      .select("id")
      .where("parent_task_id", "=", fx.taskId)
      .execute();
    const deniedNoExec = await workWithoutHttp.executeAutomation(
      fx.workspaceId,
      del2!.event,
      del2!.rule,
      "run_retry_rollback",
      fx.projectId,
      del2!.revision,
    );
    expect(deniedNoExec.status).toBe("denied");
    const subtasksAfterDeny = await db.kysely
      .selectFrom("tasks")
      .select("id")
      .where("parent_task_id", "=", fx.taskId)
      .execute();
    expect(subtasksAfterDeny).toHaveLength(subtasksBefore.length);
    const receiptAfterDeny = await db.uow.run((r) =>
      r.automation.receipt(fx.workspaceId, "run_retry_rollback"),
    );
    expect(receiptAfterDeny).toBeNull();

    // Retrying the same run once an HTTP executor IS configured succeeds cleanly!
    const recovered = await workWithDraflow.executeAutomation(
      fx.workspaceId,
      del2!.event,
      del2!.rule,
      "run_retry_rollback",
      fx.projectId,
      del2!.revision,
    );
    expect(recovered.status).toBe("applied");
    expect("effects" in recovered && recovered.effects?.httpOk).toBe(true);
    expect("effects" in recovered && recovered.effects?.httpStatus).toBe(200);
    expect(httpCalls).toHaveLength(2);
  });
});
