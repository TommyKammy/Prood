import { fixtureWrite } from "../fixture-submission.js";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createRealtimeUseCases,
  createSystemIdGenerator,
  createWorkUseCases,
  type AuthPort,
  type AuthSessionInfo,
  type Delivery,
  type EmailTransportPort,
  type OutboundEmailMessage,
  type RuleDefinition,
} from "@prood/application";
import type {
  AiGenerationResponse,
  AiProposalListResponse,
  DbDriverKind,
  NoteResponse,
  TaskResponse,
  WorkspaceSearchResponse,
} from "@prood/contracts";
import type {
  AuditActorContext,
  NoteId,
  ProjectId,
  StatusId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { EmailSendError } from "@prood/integration-email";
import {
  createAiSecretCipher,
  createOpenAiCompatibleLlmClient,
} from "@prood/integration-llm";
import { mapOutboxEventToRetraced } from "@prood/integration-retraced";
import {
  parseBackupKeyMaterial,
  type KyselyBackedDatabaseClient,
} from "@prood/persistence-common";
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
import { createApp } from "@prood/server";
import { createProodWorker, DraflowDispatchError } from "@prood/worker";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

interface IsolatedDb {
  dir: string;
  sqliteFilePath?: string;
  pgUrl?: string;
  pgSchema?: string;
  openClient: () => KyselyBackedDatabaseClient;
}

async function createIsolatedDb(): Promise<IsolatedDb> {
  const dir = mkdtempSync(join(tmpdir(), "prood-27-"));
  const opened: KyselyBackedDatabaseClient[] = [];
  if (targetDb === "sqlite") {
    const filePath = join(dir, "prood.sqlite");
    cleanups.push(async () => {
      for (const c of opened) await c.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    });
    return {
      dir,
      sqliteFilePath: filePath,
      openClient: () => {
        const c = createSqliteDatabase({ filePath });
        opened.push(c);
        return c;
      },
    };
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is required when PROOD_TEST_DB=postgres");
  }
  const schema = `prood_27_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  await createPostgresSchema(url, schema);
  cleanups.push(async () => {
    for (const c of opened) await c.close().catch(() => undefined);
    await dropPostgresSchema(url, schema);
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    pgUrl: url,
    pgSchema: schema,
    openClient: () => {
      const c = createPostgresDatabase({ connectionString: url, schema });
      opened.push(c);
      return c;
    },
  };
}

interface MockLlmState {
  baseUrl: string;
  mode: "ok" | "503";
  capturedBodies: string[];
  capturedAuthHeaders: Array<string | undefined>;
}

async function startLocalOpenAiServer(): Promise<MockLlmState> {
  const state: MockLlmState = {
    baseUrl: "",
    mode: "ok",
    capturedBodies: [],
    capturedAuthHeaders: [],
  };

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      state.capturedBodies.push(raw);
      state.capturedAuthHeaders.push(req.headers.authorization);

      if (state.mode === "503") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "llm gateway outage" }));
        return;
      }

      const parsed = JSON.parse(raw) as { model?: string };
      res.writeHead(200, {
        "content-type": "application/json",
        "x-litellm-response-cost": "0.0020",
      });
      res.end(
        JSON.stringify({
          model: parsed.model ?? "gpt-4o-mini",
          choices: [
            {
              message: {
                content:
                  "Stage 4 longitudinal AI summary.\nNext action: complete approval review.",
              },
            },
          ],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 60,
            total_tokens: 180,
          },
        }),
      );
    });
  });

  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected TCP address");
  }
  state.baseUrl = `http://127.0.0.1:${addr.port}`;
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return state;
}

function createHeaderAuthPort(
  sessionsByToken: Record<string, AuthSessionInfo>,
): AuthPort {
  return {
    async handler() {
      return new Response("not used", { status: 404 });
    },
    async getSession(headers: Headers) {
      const token = headers.get("x-test-session");
      if (!token) return null;
      return sessionsByToken[token] ?? null;
    },
  };
}

interface ExitHarness {
  iso: IsolatedDb;
  db: KyselyBackedDatabaseClient;
  app: ReturnType<typeof createApp>;
  ids: ReturnType<typeof createSystemIdGenerator>;
  work: ReturnType<typeof createWorkUseCases>;
  clock: { now: () => Date; set: (d: Date) => void };
  workspaceId: WorkspaceId;
  publicProjectId: ProjectId;
  privateProjectId: ProjectId;
  todoStatusId: StatusId;
  reviewStatusId: StatusId;
  privateStatusId: StatusId;
  adminId: UserId;
  memberId: UserId;
  approverId: UserId;
  viewerId: UserId;
  adminActor: AuditActorContext;
  memberActor: AuditActorContext;
  reqAs: (
    role: "admin" | "member" | "approver" | "viewer",
    method: string,
    path: string,
    body?: unknown,
  ) => Promise<Response>;
}

async function setupExitHarness(initialNow: Date): Promise<ExitHarness> {
  const iso = await createIsolatedDb();
  const db = iso.openClient();
  await db.migrate();

  let current = new Date(initialNow.getTime());
  const clock = {
    now: () => new Date(current.getTime()),
    set: (d: Date) => {
      current = new Date(d.getTime());
    },
  };

  const ids = createSystemIdGenerator();
  const nowIso = clock.now().toISOString();
  const workspaceId = ids.next("wks");
  const publicProjectId = ids.next("prj");
  const privateProjectId = ids.next("prj");
  const todoStatusId = ids.next("sts");
  const reviewStatusId = ids.next("sts");
  const privateStatusId = ids.next("sts");
  const adminId = ids.next("usr");
  const memberId = ids.next("usr");
  const approverId = ids.next("usr");
  const viewerId = ids.next("usr");

  const users = [
    { id: adminId, email: "admin27@example.com", name: "Admin 27", sub: "sub-admin-27", tok: "tok-admin" },
    { id: memberId, email: "member27@example.com", name: "Member 27", sub: "sub-member-27", tok: "tok-member" },
    { id: approverId, email: "approver27@example.com", name: "Approver 27", sub: "sub-approver-27", tok: "tok-approver" },
    { id: viewerId, email: "viewer27@example.com", name: "Viewer 27", sub: "sub-viewer-27", tok: "tok-viewer" },
  ] as const;

  await db.uow.run(async (repos) => {
    for (const u of users) {
      await repos.users.create({
        id: u.id,
        email: u.email,
        displayName: u.name,
        isInstanceAdmin: u.id === adminId,
        createdAt: nowIso,
      });
      await repos.users.linkAuthIdentity({
        authProvider: "better-auth",
        authSubject: u.sub,
        userId: u.id,
        createdAt: nowIso,
      });
    }

    await repos.workspaces.create({
      id: workspaceId,
      slug: "stage4-exit-ws",
      name: "Stage 4 Exit Workspace",
      createdAt: nowIso,
    });
    await repos.workspaceSettings.upsert({
      workspaceId,
      defaultLocale: "en",
      devProjectsEnabled: false,
      timezone: "Asia/Tokyo",
      updatedAt: nowIso,
    });

    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId,
      userId: adminId,
      role: "admin",
      createdAt: nowIso,
    });
    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId,
      userId: memberId,
      role: "member",
      createdAt: nowIso,
    });
    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId,
      userId: approverId,
      role: "member",
      createdAt: nowIso,
    });
    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId,
      userId: viewerId,
      role: "viewer",
      createdAt: nowIso,
    });

    await repos.projects.create({
      id: publicProjectId,
      workspaceId,
      name: "Release Engineering",
      description: "Public Stage 4 verification project",
      kind: "general",
      visibility: "workspace",
      createdAt: nowIso,
    });
    await repos.statuses.create({
      id: todoStatusId,
      workspaceId,
      projectId: publicProjectId,
      name: "To Do",
      category: "todo",
      position: 0,
      createdAt: nowIso,
    });
    await repos.statuses.create({
      id: reviewStatusId,
      workspaceId,
      projectId: publicProjectId,
      name: "Review",
      category: "in_progress",
      position: 1,
      createdAt: nowIso,
    });

    await repos.projects.create({
      id: privateProjectId,
      workspaceId,
      name: "Board Private",
      description: "Private project for isolation verification",
      kind: "general",
      visibility: "private",
      createdAt: nowIso,
    });
    await repos.projects.upsertMembership({
      id: ids.next("mbr"),
      projectId: privateProjectId,
      userId: adminId,
      role: "admin",
      createdAt: nowIso,
    });
    await repos.statuses.create({
      id: privateStatusId,
      workspaceId,
      projectId: privateProjectId,
      name: "Private Open",
      category: "todo",
      position: 0,
      createdAt: nowIso,
    });
  });

  const sessions: Record<string, AuthSessionInfo> = {};
  for (const u of users) {
    sessions[u.tok] = {
      sessionId: `sess_${u.id}`,
      authProvider: "better-auth",
      authSubject: u.sub,
      email: u.email,
      name: u.name,
      emailVerified: true,
      expiresAt: "2027-01-01T00:00:00.000Z",
    };
  }

  const realtimeHub = createRealtimeHub();
  const work = createWorkUseCases({
    uow: db.uow,
    idGenerator: ids,
    clock,
    realtimeHub,
  });

  const app = createApp({
    clock,
    dbHealth: db,
    auth: createHeaderAuthPort(sessions),
    uow: db.uow,
    idGenerator: ids,
    realtimeHub,
    llmGateway: createOpenAiCompatibleLlmClient({
      allowedHosts: ["127.0.0.1"],
    }),
    aiSecretCipher: createAiSecretCipher(
      "stage4-27-exit-verification-secret-32-chars",
    ),
  });

  const tokenMap = {
    admin: "tok-admin",
    member: "tok-member",
    approver: "tok-approver",
    viewer: "tok-viewer",
  } as const;

  return {
    iso,
    db,
    app,
    ids,
    work,
    clock,
    workspaceId,
    publicProjectId,
    privateProjectId,
    todoStatusId,
    reviewStatusId,
    privateStatusId,
    adminId,
    memberId,
    approverId,
    viewerId,
    adminActor: { userId: adminId, actorType: "user", channel: "web" },
    memberActor: { userId: memberId, actorType: "user", channel: "web" },
    reqAs(role, method, path, body) {
      const headers = new Headers({ "x-test-session": tokenMap[role] });
      if (body !== undefined) {
        headers.set("content-type", "application/json");
      }
      return Promise.resolve(
        app.request(path, fixtureWrite(path, {
          method,
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        })),
      );
    },
  };
}

describe(`Stage 4 PR 27 Exit Verification [${targetDb}]`, () => {
  it("completes the full longitudinal Stage 4 chain (schedule -> Draflow compound -> SMTP -> AI separate note -> DR replay -> Retraced audit & metrics) with zero duplicates", async () => {
    // 2026-12-05T23:55:00Z = 2026-12-06 08:55 JST
    const h = await setupExitHarness(new Date("2026-12-05T23:55:00.000Z"));
    const llm = await startLocalOpenAiServer();
    const secretAiKey = "sk-exit-secret-9999";

    // Configure workspace AI gateway
    const aiCfgRes = await h.reqAs(
      "admin",
      "PATCH",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      {
        enabled: true,
        providerKind: "litellm",
        baseUrl: llm.baseUrl,
        apiKey: secretAiKey,
        models: {
          task_summary: "gpt-4o-mini",
          note_draft: "gpt-4o-mini",
          search_assist: "gpt-4o-mini",
          automation_rule_draft: "gpt-4o-mini",
        },
        monthlyBudgetMicros: 50_000,
        monthlyTokenLimit: 50_000,
        timeoutMs: 10_000,
      },
    );
    expect(aiCfgRes.status).toBe(200);

    // Seed an existing note (must NEVER be overwritten by automation or AI)
    const existingNoteRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/notes`,
      { projectId: h.publicProjectId, title: "Original Release Checklist" },
    );
    expect(existingNoteRes.status).toBe(201);
    const existingNote = ((await existingNoteRes.json()) as NoteResponse).note;

    // Seed task due today (2026-12-06 in Asia/Tokyo) assigned to member
    const taskRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/projects/${h.publicProjectId}/tasks`,
      {
        title: "Cutover Release v4.0",
        description: "Verify DB migrations, notifications, and AI gateway.",
        statusId: h.todoStatusId,
        assigneeId: h.memberId,
        dueOn: "2026-12-06",
      },
    );
    expect(taskRes.status).toBe(201);
    const sourceTask = ((await taskRes.json()) as TaskResponse).task;

    // 1. Register due_reminder scheduled job
    const dueJob = await h.work.createScheduledJob(
      h.adminActor,
      h.publicProjectId,
      {
        name: "stage4-exit-due-watcher",
        kind: "due_reminder",
        cronExpr: "* * * * *",
        config: { triggerKinds: ["due_today", "due_before_1h", "due_overdue"] },
      },
    );
    expect(dueJob.ok).toBe(true);

    // 2. Publish compound status.changed automation rule (comment + subtask + approval + separate note)
    const ruleDef: RuleDefinition = {
      when: "status.changed",
      from: h.todoStatusId,
      to: h.reviewStatusId,
      apply: true,
      reversible: true,
      action: { field: "assigneeId", value: h.memberId },
      extraActions: [
        { type: "add_comment", body: "Automated QA handoff started." },
        {
          type: "create_subtask",
          title: "Run smoke checks",
          assigneeId: h.memberId,
          statusId: h.todoStatusId,
        },
        {
          type: "request_approval",
          approverUserId: h.approverId,
          note: "Approve v4.0 cutover",
        },
        {
          type: "create_note",
          title: "Automation Handoff Log",
          body: "Automated handoff note created during Review transition.",
        },
      ],
    };
    const published = await h.work.manageAutomation(
      h.adminActor,
      h.publicProjectId,
      "exit_compound_rule",
      {
        op: "publish",
        revision: 0,
        delegate: h.adminId,
        definition: ruleDef,
      },
    );
    expect(published.ok).toBe(true);

    // Capture SMTP emails & Draflow deliveries
    const sentEmails: OutboundEmailMessage[] = [];
    const smtpTransport: EmailTransportPort = {
      async sendMail(msg) {
        sentEmails.push(msg);
        return { messageId: `<exit-${sentEmails.length}@prood.test>` };
      },
    };
    const draflowDeliveries: Array<{ delivery: Delivery; runId: string }> = [];

    const worker = createProodWorker({
      uow: h.db.uow,
      workerId: "stage4-exit-worker",
      clock: h.clock,
      idGenerator: h.ids,
      emailTransport: smtpTransport,
      emailAppBaseUrl: "https://prood.example.test",
      retentionEnabled: false,
      approvalExpiryEnabled: false,
      automationDispatcher: async (delivery) => {
        const runId = `run_exit_${draflowDeliveries.length + 1}`;
        draflowDeliveries.push({ delivery, runId });
        return runId;
      },
    });

    // 3. Fire due_today schedule trigger at 2026-12-06 09:00 JST (00:00Z)
    h.clock.set(new Date("2026-12-06T00:00:00.000Z"));
    const schedProcessed = await worker.runSchedulesOnce();
    expect(schedProcessed).toBe(1);

    // 4. Transition task To Do -> Review -> triggers Draflow delivery + compound execution
    const patchRes = await h.reqAs(
      "member",
      "PATCH",
      `/api/v1/tasks/${sourceTask.id}`,
      {
        statusId: h.reviewStatusId,
        expectedVersion: sourceTask.version,
      },
    );
    expect(patchRes.status).toBe(200);
    const patchedTask = ((await patchRes.json()) as TaskResponse).task;

    const dispatched = await worker.runAutomationOnce();
    expect(dispatched).toBe(true);
    expect(draflowDeliveries).toHaveLength(1);
    const { delivery, runId } = draflowDeliveries[0]!;

    const execResult = await h.work.executeAutomation(
      h.workspaceId,
      delivery.event,
      delivery.rule,
      runId,
      h.publicProjectId,
      delivery.revision,
    );
    expect(execResult.status).toBe("applied");

    // 5. Drain SMTP email queue -> should deliver due_reminder (member) + approval_requested (approver)
    const emailRes = await worker.runEmailNotificationsOnce();
    expect(emailRes.sent).toBeGreaterThanOrEqual(2);
    const recipients = sentEmails.map((m) => m.to);
    expect(recipients).toContain("member27@example.com");
    expect(recipients).toContain("approver27@example.com");
    const emailCountAfterFirstPass = sentEmails.length;

    // 6. Generate AI task summary -> saves as SEPARATE new Nobita note, leaving source task & existing note untouched!
    const aiRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/task-summary`,
      { taskId: sourceTask.id, saveAsNewNote: true },
    );
    expect(aiRes.status).toBe(201);
    const aiData = (await aiRes.json()) as AiGenerationResponse;
    expect(aiData.createdNote?.id).toMatch(/^not_/);
    expect(aiData.createdNote?.id).not.toBe(existingNote.id);
    expect(llm.capturedAuthHeaders[0]).toBe(`Bearer ${secretAiKey}`);

    // Verify source task & existing note were NOT overwritten by AI
    const taskAfterAi = await h.db.uow.run((repos) =>
      repos.tasks.findById(sourceTask.id),
    );
    expect(taskAfterAi?.title).toBe(patchedTask.title);
    expect(taskAfterAi?.description).toBe(patchedTask.description);
    const existingNoteAfterAi = await h.db.uow.run((repos) =>
      repos.notes.findById(existingNote.id),
    );
    expect(existingNoteAfterAi?.version).toBe(existingNote.version);
    expect(existingNoteAfterAi?.docJson).toBe(existingNote.docJson);

    // 7. Disaster Recovery & Replay Idempotency:
    //    Reconnect a fresh DB client, run restore finalize, start a fresh worker, and replay schedule + Draflow callback + email drain!
    const recoveredDb = h.iso.openClient();
    const realtimeUc = createRealtimeUseCases({
      uow: recoveredDb.uow,
      idGenerator: h.ids,
      clock: h.clock,
    });
    const finalized = await realtimeUc.finalizeRestore();
    expect(finalized.epoch).toBeTruthy();

    const recoveredWork = createWorkUseCases({
      uow: recoveredDb.uow,
      idGenerator: h.ids,
      clock: h.clock,
    });
    const recoveredWorker = createProodWorker({
      uow: recoveredDb.uow,
      workerId: "stage4-exit-recovered-worker",
      clock: h.clock,
      idGenerator: h.ids,
      emailTransport: smtpTransport,
      emailAppBaseUrl: "https://prood.example.test",
      retentionEnabled: false,
      approvalExpiryEnabled: false,
      automationDispatcher: async (d) => `run_should_not_fire_${d.event}`,
    });

    // Advance 5 minutes within same JST day and replay schedule, automation callback, and email drain
    h.clock.set(new Date("2026-12-06T00:05:00.000Z"));
    await recoveredWorker.runSchedulesOnce();
    const replayExec = await recoveredWork.executeAutomation(
      h.workspaceId,
      delivery.event,
      delivery.rule,
      runId,
      h.publicProjectId,
      delivery.revision,
    );
    expect(replayExec.status).toBe("applied"); // idempotent replay!
    const replayAutoDispatched = await recoveredWorker.runAutomationOnce();
    expect(replayAutoDispatched).toBe(false);
    const replayEmail = await recoveredWorker.runEmailNotificationsOnce();
    expect(replayEmail.sent).toBe(0);

    // Strictly ZERO duplicates across comments, subtasks, approvals, notes, and emails!
    expect(sentEmails).toHaveLength(emailCountAfterFirstPass);
    await recoveredDb.uow.run(async (repos) => {
      const comments = await repos.taskComments.listByTask(sourceTask.id);
      expect(comments).toHaveLength(1);
      const subtasks = await repos.tasks.listSubtasksByParentIds([sourceTask.id]);
      expect(subtasks).toHaveLength(1);
      const approvals = await repos.taskApprovals.listByTask(sourceTask.id);
      expect(approvals).toHaveLength(1);
      const allNotes = await repos.notes.listVisible({
        workspaceId: h.workspaceId,
        allowedProjectIds: [h.publicProjectId],
      });
      // Original checklist + Automation Handoff Log + AI Summary Note = exactly 3
      expect(allNotes).toHaveLength(3);
    });

    // 8. Retraced Audit Trail & ProodWorkerMetrics completeness
    const outboxEvents = await recoveredDb.uow.run((repos) =>
      repos.outbox.listByWorkspace(h.workspaceId),
    );
    const retracedEvents = outboxEvents.map(mapOutboxEventToRetraced);
    const actions = new Set(retracedEvents.map((e) => e.action));
    expect(actions.has("task.due.today")).toBe(true);
    expect(actions.has("task.updated")).toBe(true);
    expect(actions.has("automation.applied")).toBe(true);
    expect(actions.has("notification.email.sent")).toBe(true);
    expect(actions.has("note.created")).toBe(true);
    expect(actions.has("ai.execution.completed")).toBe(true);
    expect(JSON.stringify(retracedEvents)).not.toContain(secretAiKey);

    const metrics = await recoveredWorker.getMetrics();
    expect(metrics.email?.sent).toBeGreaterThanOrEqual(2);
    expect(metrics.email?.pending).toBe(0);
    expect(metrics.ai).toEqual({
      inFlight: 0,
      expiredInFlight: 0,
      oldestExpiredInFlightAt: null,
      succeeded: 1,
      failed: 0,
      denied: 0,
      budgetExceeded: 0,
      timeout: 0,
      totalTokens: 180,
      estimatedCostMicros: 2_000,
    });
  });

  it("keeps core Prood APIs 100% operational during simultaneous SMTP, AI, and Draflow outages and recovers cleanly", async () => {
    const h = await setupExitHarness(new Date("2026-12-06T01:00:00.000Z"));
    const llm = await startLocalOpenAiServer();

    await h.reqAs(
      "admin",
      "PATCH",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      {
        enabled: true,
        providerKind: "openai_compatible",
        baseUrl: llm.baseUrl,
        models: { task_summary: "local-qwen" },
        timeoutMs: 5_000,
      },
    );

    // Publish an automation rule so a task status transition enqueues a Draflow delivery
    await h.work.manageAutomation(
      h.adminActor,
      h.publicProjectId,
      "outage_rule",
      {
        op: "publish",
        revision: 0,
        delegate: h.adminId,
        definition: {
          when: "status.changed",
          from: h.todoStatusId,
          to: h.reviewStatusId,
          apply: true,
          action: { field: "assigneeId", value: h.memberId },
        },
      },
    );

    // Cut off ALL 3 external dependencies simultaneously!
    llm.mode = "503";
    let smtpDown = true;
    let draflowDown = true;
    const sentAfterRecovery: OutboundEmailMessage[] = [];

    const smtpTransport: EmailTransportPort = {
      async sendMail(msg) {
        if (smtpDown) {
          throw new EmailSendError("SMTP 421 temporary outage", {
            responseCode: 421,
            permanent: false,
          });
        }
        sentAfterRecovery.push(msg);
        return { messageId: `<recovered-${sentAfterRecovery.length}@prood.test>` };
      },
    };

    const worker = createProodWorker({
      uow: h.db.uow,
      workerId: "outage-worker",
      clock: h.clock,
      idGenerator: h.ids,
      emailTransport: smtpTransport,
      retentionEnabled: false,
      approvalExpiryEnabled: false,
      automationDispatcher: async (delivery) => {
        if (draflowDown) {
          throw new DraflowDispatchError("Draflow 503 outage", {
            status: 503,
            retryable: true,
          });
        }
        return `run_recovered_${delivery.event}`;
      },
    });

    // Core Prood operations MUST remain 100% healthy during total outage!
    const createdTaskRes = await h.reqAs(
      "admin",
      "POST",
      `/api/v1/projects/${h.publicProjectId}/tasks`,
      {
        title: "Core Task Under Total Outage",
        description: "Must succeed even when SMTP, AI, and Draflow are down.",
        statusId: h.todoStatusId,
        assigneeId: h.memberId, // enqueues task_assigned email
      },
    );
    expect(createdTaskRes.status).toBe(201);
    const task = ((await createdTaskRes.json()) as TaskResponse).task;

    const patchRes = await h.reqAs(
      "admin",
      "PATCH",
      `/api/v1/tasks/${task.id}`,
      { statusId: h.reviewStatusId, expectedVersion: task.version },
    );
    expect(patchRes.status).toBe(200);

    const commentRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/tasks/${task.id}/comments`,
      { body: "Core comment during outage." },
    );
    expect(commentRes.status).toBe(201);

    const noteRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/notes`,
      { projectId: h.publicProjectId, title: "Core Note Under Outage" },
    );
    expect(noteRes.status).toBe(201);

    const searchRes = await h.reqAs(
      "member",
      "GET",
      `/api/v1/workspaces/${h.workspaceId}/search?q=Outage`,
    );
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as WorkspaceSearchResponse;
    expect(searchJson.items.length).toBeGreaterThanOrEqual(2);

    // Trigger failing external dependencies -> clean fault isolation, never 500
    const aiDownRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/task-summary`,
      { taskId: task.id, saveAsNewNote: false },
    );
    expect(aiDownRes.status).toBe(503);

    const emailOutage = await worker.runEmailNotificationsOnce();
    expect(emailOutage.sent).toBe(0);
    await worker.runAutomationOnce();

    // Operator metrics accurately surface degraded state
    const degradedMetrics = await worker.getMetrics();
    expect(degradedMetrics.ai?.failed).toBe(1);
    expect(degradedMetrics.email?.pending).toBeGreaterThanOrEqual(1);
    expect(degradedMetrics.automation?.pending).toBeGreaterThanOrEqual(1);

    // Restore all 3 dependencies -> queued work recovers cleanly with zero duplicates!
    llm.mode = "ok";
    smtpDown = false;
    draflowDown = false;
    h.clock.set(new Date("2026-12-06T01:10:00.000Z")); // past retry backoff

    const emailRecovered = await worker.runEmailNotificationsOnce();
    expect(emailRecovered.sent).toBeGreaterThanOrEqual(1);
    expect(sentAfterRecovery.length).toBeGreaterThanOrEqual(1);

    const autoRecovered = await worker.runAutomationOnce();
    expect(autoRecovered).toBe(true);

    const aiRecovered = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/task-summary`,
      { taskId: task.id, saveAsNewNote: true },
    );
    expect(aiRecovered.status).toBe(201);

    const healthyMetrics = await worker.getMetrics();
    expect(healthyMetrics.ai?.succeeded).toBe(1);
    expect(healthyMetrics.ai?.failed).toBe(1);
    expect(healthyMetrics.email?.pending).toBe(0);
    expect(healthyMetrics.automation?.pending).toBe(0);
  });

  it("enforces zero privilege escalation across automation, SMTP notifications, and AI after project revocation and user disabling", async () => {
    const h = await setupExitHarness(new Date("2026-12-06T02:00:00.000Z"));
    const llm = await startLocalOpenAiServer();

    await h.reqAs(
      "admin",
      "PATCH",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      {
        enabled: true,
        providerKind: "openai_compatible",
        baseUrl: llm.baseUrl,
        models: { task_summary: "local-qwen", search_assist: "local-qwen" },
      },
    );

    // Grant member temporary admin access to privateProjectId
    await h.db.uow.run(async (repos) => {
      await repos.projects.upsertMembership({
        id: h.ids.next("mbr"),
        projectId: h.privateProjectId,
        userId: h.memberId,
        role: "admin",
        createdAt: "2026-12-06T02:00:00.000Z",
      });
    });

    // Create private task assigned to member (enqueues task_assigned email) + run AI search assist while authorized
    const privTaskRes = await h.reqAs(
      "admin",
      "POST",
      `/api/v1/projects/${h.privateProjectId}/tasks`,
      {
        title: "BOARD_CONFIDENTIAL_EXIT_SECRET",
        description: "Confidential board memo BOARD_CONFIDENTIAL_EXIT_SECRET",
        statusId: h.privateStatusId,
        assigneeId: h.memberId,
      },
    );
    expect(privTaskRes.status).toBe(201);
    const privTask = ((await privTaskRes.json()) as TaskResponse).task;

    // Publish automation rule delegated to member on privateProjectId and enqueue delivery
    await h.work.manageAutomation(
      h.memberActor,
      h.privateProjectId,
      "private_delegate_rule",
      {
        op: "publish",
        revision: 0,
        delegate: h.memberId,
        definition: {
          when: "manual",
          apply: true,
          action: { field: "assigneeId", value: h.memberId },
          extraActions: [{ type: "add_comment", body: "Should be denied after revocation" }],
        },
      },
    );
    await h.work.manualAutomation(
      h.memberActor,
      h.privateProjectId,
      "private_delegate_rule",
      privTask.id,
    );

    const searchBeforeRevoke = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/search-assist`,
      { query: "BOARD_CONFIDENTIAL_EXIT_SECRET" },
    );
    expect(searchBeforeRevoke.status).toBe(201);
    const cachedProposalId = (
      (await searchBeforeRevoke.json()) as AiGenerationResponse
    ).proposal.id;

    // REVOKE member's access to privateProjectId before delivery/execution!
    await h.db.uow.run(async (repos) => {
      await repos.projects.deleteMembership(h.privateProjectId, h.memberId);
    });

    const deliveredEmails: OutboundEmailMessage[] = [];
    const smtpTransport: EmailTransportPort = {
      async sendMail(msg) {
        deliveredEmails.push(msg);
        return { messageId: `<should-not-send-${deliveredEmails.length}>` };
      },
    };
    const capturedDeliveries: Delivery[] = [];
    const worker = createProodWorker({
      uow: h.db.uow,
      workerId: "revoke-worker",
      clock: h.clock,
      idGenerator: h.ids,
      emailTransport: smtpTransport,
      retentionEnabled: false,
      approvalExpiryEnabled: false,
      automationDispatcher: async (d) => {
        capturedDeliveries.push(d);
        return "run_revoked_1";
      },
    });

    // 1. Pre-send SMTP re-authorization MUST suppress email with ZERO sends!
    const emailRes = await worker.runEmailNotificationsOnce();
    expect(emailRes.sent).toBe(0);
    expect(emailRes.suppressed).toBeGreaterThanOrEqual(1);
    expect(deliveredEmails).toHaveLength(0);

    // 2. Automation execution with revoked delegate MUST be denied!
    await worker.runAutomationOnce();
    expect(capturedDeliveries).toHaveLength(1);
    const autoDenied = await h.work.executeAutomation(
      h.workspaceId,
      capturedDeliveries[0]!.event,
      capturedDeliveries[0]!.rule,
      "run_revoked_1",
      h.privateProjectId,
      capturedDeliveries[0]!.revision,
    );
    expect(autoDenied.status).toBe("denied");

    // 3. AI task summary MUST reject 404 without calling LLM!
    const llmCallsBefore = llm.capturedBodies.length;
    const aiDenied = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/task-summary`,
      { taskId: privTask.id, saveAsNewNote: false },
    );
    expect(aiDenied.status).toBe(404);
    expect(llm.capturedBodies).toHaveLength(llmCallsBefore);

    // 4. AI search assist querying "Confidential" MUST short-circuit with 0 candidates
    //    (zero LLM calls and zero private title/body leakage)!
    const searchAfterRevoke = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/search-assist`,
      { query: "Confidential" },
    );
    expect(searchAfterRevoke.status).toBe(201);
    expect(llm.capturedBodies).toHaveLength(llmCallsBefore);
    const searchAfterJson = (await searchAfterRevoke.json()) as AiGenerationResponse;
    expect(JSON.stringify(searchAfterJson.proposal.content)).toContain(
      "No matching authorized tasks or notes were found.",
    );
    expect(JSON.stringify(searchAfterJson)).not.toContain(
      "BOARD_CONFIDENTIAL_EXIT_SECRET",
    );

    // 5. Previously cached workspace-search proposal citing private project MUST be hidden!
    const propsRes = await h.reqAs(
      "member",
      "GET",
      `/api/v1/workspaces/${h.workspaceId}/ai/proposals`,
    );
    expect(propsRes.status).toBe(200);
    const propsJson = (await propsRes.json()) as AiProposalListResponse;
    expect(propsJson.proposals.map((p) => p.id)).not.toContain(cachedProposalId);

    // 6. User disabling (`disabledAt`) MUST deny automation, suppress pending SMTP,
    //    and reject AI & schedule API calls with 401!
    const pubTaskForDisabledRes = await h.reqAs(
      "admin",
      "POST",
      `/api/v1/projects/${h.publicProjectId}/tasks`,
      {
        title: "Public Task For Approver Before Disable",
        statusId: h.todoStatusId,
        assigneeId: h.approverId,
      },
    );
    expect(pubTaskForDisabledRes.status).toBe(201);
    const pubTaskForDisabled = ((await pubTaskForDisabledRes.json()) as TaskResponse).task;

    await h.db.uow.run(async (repos) => {
      await repos.projects.upsertMembership({
        id: h.ids.next("mbr"),
        projectId: h.publicProjectId,
        userId: h.approverId,
        role: "admin",
        createdAt: "2026-12-06T02:01:00.000Z",
      });
    });
    const approverActor: AuditActorContext = {
      userId: h.approverId,
      actorType: "user",
      channel: "web",
    };
    const pubRuleForApprover = await h.work.manageAutomation(
      approverActor,
      h.publicProjectId,
      "approver_disabled_rule",
      {
        op: "publish",
        revision: 0,
        delegate: h.approverId,
        definition: {
          when: "manual",
          apply: true,
          action: { field: "statusId", value: h.reviewStatusId },
        },
      },
    );
    expect(pubRuleForApprover.ok).toBe(true);
    await h.work.manualAutomation(
      approverActor,
      h.publicProjectId,
      "approver_disabled_rule",
      pubTaskForDisabled.id,
    );

    // Disable approver user BEFORE SMTP send & automation execution!
    await h.db.kysely
      .updateTable("users")
      .set({ disabled_at: "2026-12-06T02:02:00.000Z" })
      .where("id", "=", h.approverId)
      .execute();

    const disabledEmailRes = await worker.runEmailNotificationsOnce();
    expect(disabledEmailRes.sent).toBe(0);
    expect(disabledEmailRes.suppressed).toBeGreaterThanOrEqual(1);
    expect(deliveredEmails).toHaveLength(0);
    const approverEmails = await h.db.kysely
      .selectFrom("email_notifications")
      .select(["delivery_status", "suppression_reason"])
      .where("recipient_user_id", "=", h.approverId)
      .execute();
    expect(approverEmails.length).toBeGreaterThanOrEqual(1);
    expect(
      approverEmails.every((row) => row.delivery_status === "suppressed"),
    ).toBe(true);
    expect(
      approverEmails.some((row) => row.suppression_reason === "user_disabled"),
    ).toBe(true);

    capturedDeliveries.length = 0;
    await worker.runAutomationOnce();
    expect(capturedDeliveries).toHaveLength(1);
    const disabledAuto = await h.work.executeAutomation(
      h.workspaceId,
      capturedDeliveries[0]!.event,
      capturedDeliveries[0]!.rule,
      "run_disabled_1",
      h.publicProjectId,
      capturedDeliveries[0]!.revision,
    );
    expect(disabledAuto.status).toBe("denied");

    const disabledAiRes = await h.reqAs(
      "approver",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/task-summary`,
      { taskId: pubTaskForDisabled.id, saveAsNewNote: false },
    );
    expect(disabledAiRes.status).toBe(401);

    const disabledSchedRes = await h.reqAs(
      "approver",
      "GET",
      `/api/v1/projects/${h.publicProjectId}/schedules`,
    );
    expect(disabledSchedRes.status).toBe(401);
  });

  it("preserves all Stage 4 v31 tables and encrypted AI secrets across real encrypted backup and full-table restore", async () => {
    const h = await setupExitHarness(new Date("2026-12-06T03:00:00.000Z"));
    const llm = await startLocalOpenAiServer();

    // Seed all Stage 4 tables: AI settings (encrypted key), AI execution & proposal,
    // scheduled job & run, email notification, automation rule & published revision.
    const cfgRes = await h.reqAs(
      "admin",
      "PATCH",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      {
        enabled: true,
        providerKind: "litellm",
        baseUrl: llm.baseUrl,
        apiKey: "sk-stage4-backup-restore-secret-9999",
        models: { task_summary: "gpt-4o-mini" },
        monthlyBudgetMicros: 500_000,
        monthlyTokenLimit: 100_000,
      },
    );
    expect(cfgRes.status).toBe(200);

    const taskRes = await h.reqAs(
      "admin",
      "POST",
      `/api/v1/projects/${h.publicProjectId}/tasks`,
      {
        title: "DR Stage 4 Task",
        description: "Verify Stage 4 backup/restore fidelity",
        statusId: h.todoStatusId,
        assigneeId: h.memberId,
        dueOn: "2026-12-06",
      },
    );
    expect(taskRes.status).toBe(201);
    const task = ((await taskRes.json()) as TaskResponse).task;

    const schedRes = await h.work.createScheduledJob(
      h.adminActor,
      h.publicProjectId,
      {
        name: "dr-due-reminder",
        kind: "due_reminder",
        cronExpr: "0 9 * * *",
        config: { triggerKinds: ["due_today"] },
      },
    );
    expect(schedRes.ok).toBe(true);

    const ruleRes = await h.work.manageAutomation(
      h.adminActor,
      h.publicProjectId,
      "dr_rule",
      {
        op: "publish",
        revision: 0,
        delegate: h.adminId,
        definition: {
          when: "manual",
          apply: true,
          action: { field: "statusId", value: h.reviewStatusId },
        },
      },
    );
    expect(ruleRes.ok).toBe(true);

    // Seed a published_rule_revisions record as well to verify full-table Stage 4 DR coverage
    await h.db.kysely
      .insertInto("published_rule_revisions")
      .values({
        id: h.ids.next("out"),
        workspace_id: h.workspaceId,
        rule_id: "dr_rule",
        revision: 1,
        schema_kind: "draflow.rule",
        definition_json: JSON.stringify({ rule: "dr_rule" }),
        content_digest: "a".repeat(64),
        tests_json: null,
        published_by: h.adminId,
        published_at: "2026-12-06T03:00:00.000Z",
      })
      .execute();

    const aiRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/task-summary`,
      { taskId: task.id, saveAsNewNote: false },
    );
    expect(aiRes.status).toBe(201);

    const backupKey = parseBackupKeyMaterial(randomBytes(32));
    const archivePath = join(h.iso.dir, `stage4-v31-${targetDb}.bak`);
    let restoredDb: KyselyBackedDatabaseClient;

    if (targetDb === "sqlite") {
      const backupRes = await backupSqliteDatabase({
        sourcePath: h.iso.sqliteFilePath!,
        outputPath: archivePath,
        encryptionKey: backupKey,
      });
      expect(backupRes.encrypted).toBe(true);
      expect(backupRes.schemaVersion).toBe(90);

      const restoredPath = join(h.iso.dir, "stage4-restored.sqlite");
      await restoreSqliteDatabase({
        inputPath: archivePath,
        targetPath: restoredPath,
        decryptionKey: backupKey,
      });
      restoredDb = createSqliteDatabase({ filePath: restoredPath });
      cleanups.push(async () => {
        await restoredDb.close().catch(() => undefined);
      });
    } else {
      const exportRes = await exportPostgresSchemaSnapshot({
        connectionString: h.iso.pgUrl!,
        schema: h.iso.pgSchema!,
        outputPath: archivePath,
        encryptionKey: backupKey,
      });
      expect(exportRes.encrypted).toBe(true);
      expect(exportRes.schemaVersion).toBe(90);

      const restoredSchema = `prood_27_restored_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      await importPostgresSchemaSnapshot({
        connectionString: h.iso.pgUrl!,
        schema: restoredSchema,
        inputPath: archivePath,
        decryptionKey: backupKey,
      });
      restoredDb = createPostgresDatabase({
        connectionString: h.iso.pgUrl!,
        schema: restoredSchema,
      });
      cleanups.push(async () => {
        await restoredDb.close().catch(() => undefined);
        await dropPostgresSchema(h.iso.pgUrl!, restoredSchema);
      });
    }

    // Run mandatory restore finalize on restored DB
    const finalized = await createRealtimeUseCases({
      uow: restoredDb.uow,
      clock: h.clock,
      idGenerator: h.ids,
    }).finalizeRestore();
    expect(finalized.epoch).toBeTruthy();

    // Verify all Stage 4 tables survived intact in the restored DB
    const restoredJobs = await restoredDb.kysely
      .selectFrom("scheduled_jobs")
      .selectAll()
      .where("workspace_id", "=", h.workspaceId)
      .execute();
    expect(restoredJobs).toHaveLength(1);
    expect(restoredJobs[0]!.name).toBe("dr-due-reminder");

    const restoredEmails = await restoredDb.kysely
      .selectFrom("email_notifications")
      .selectAll()
      .where("workspace_id", "=", h.workspaceId)
      .execute();
    expect(restoredEmails.length).toBeGreaterThanOrEqual(1);

    const restoredAiSettings = await restoredDb.kysely
      .selectFrom("workspace_ai_settings")
      .selectAll()
      .where("workspace_id", "=", h.workspaceId)
      .execute();
    expect(restoredAiSettings).toHaveLength(1);
    expect(restoredAiSettings[0]!.api_key_encrypted).toBeTruthy();
    expect(restoredAiSettings[0]!.api_key_last4).toBe("9999");

    const restoredAiLogs = await restoredDb.kysely
      .selectFrom("ai_execution_logs")
      .selectAll()
      .where("workspace_id", "=", h.workspaceId)
      .execute();
    expect(restoredAiLogs).toHaveLength(1);
    expect(restoredAiLogs[0]!.outcome).toBe("succeeded");

    const restoredRules = await restoredDb.kysely
      .selectFrom("automation_rules")
      .selectAll()
      .where("workspace_id", "=", h.workspaceId)
      .execute();
    expect(restoredRules).toHaveLength(1);
    expect(restoredRules[0]!.rule_id).toBe("dr_rule");

    const restoredRevisions = await restoredDb.kysely
      .selectFrom("published_rule_revisions")
      .selectAll()
      .where("workspace_id", "=", h.workspaceId)
      .execute();
    expect(restoredRevisions).toHaveLength(1);
    expect(restoredRevisions[0]!.rule_id).toBe("dr_rule");

    // Verify the encrypted AI API key decrypts cleanly on the restored DB using the same cipher
    const cipher = createAiSecretCipher(
      "stage4-27-exit-verification-secret-32-chars",
    );
    const decrypted = await cipher.decrypt(
      restoredAiSettings[0]!.api_key_encrypted!,
      restoredAiSettings[0]!.workspace_id,
    );
    expect(decrypted).toBe("sk-stage4-backup-restore-secret-9999");
  });
});
