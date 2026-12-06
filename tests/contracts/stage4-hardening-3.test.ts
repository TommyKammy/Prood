import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAiUseCases,
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkUseCases,
  deliverNext,
  type AuthPort,
  type AuthSessionInfo,
  type Delivery,
  type RuleDefinition,
  type TransactionRepositories,
} from "@prood/application";
import type {
  AiGenerationResponse,
  DbDriverKind,
  TaskResponse,
} from "@prood/contracts";
import type {
  AuditActorContext,
  ProjectId,
  StatusId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import {
  createAiSecretCipher,
  createOpenAiCompatibleLlmClient,
} from "@prood/integration-llm";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";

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

async function createDb(): Promise<KyselyBackedDatabaseClient> {
  const dir = mkdtempSync(join(tmpdir(), "prood-27h3-"));
  if (targetDb === "sqlite") {
    const db = createSqliteDatabase({ filePath: join(dir, "prood.sqlite") });
    cleanups.push(async () => {
      await db.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    });
    await db.migrate();
    return db;
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is required when PROOD_TEST_DB=postgres");
  }
  const schema = `prood_27h3_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  await createPostgresSchema(url, schema);
  const db = createPostgresDatabase({ connectionString: url, schema });
  cleanups.push(async () => {
    await db.close().catch(() => undefined);
    await dropPostgresSchema(url, schema);
    rmSync(dir, { recursive: true, force: true });
  });
  await db.migrate();
  return db;
}

function createHeaderAuth(
  sessions: Record<string, AuthSessionInfo>,
): AuthPort {
  return {
    async handler() {
      return new Response("not used", { status: 404 });
    },
    async getSession(headers: Headers) {
      const tok = headers.get("x-test-session");
      return tok ? (sessions[tok] ?? null) : null;
    },
  };
}

async function startMockLlm(initialContent = "Matched answer."): Promise<{
  baseUrl: string;
  callCount: number;
  lastAuthHeader: string | null;
}> {
  const state: { baseUrl: string; callCount: number; lastAuthHeader: string | null } = {
    baseUrl: "",
    callCount: 0,
    lastAuthHeader: null,
  };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      state.callCount += 1;
      state.lastAuthHeader =
        typeof req.headers.authorization === "string"
          ? req.headers.authorization
          : null;
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        model?: string;
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          model: body.model ?? "gpt-4o-mini",
          choices: [{ message: { role: "assistant", content: initialContent } }],
          usage: { prompt_tokens: 15, completion_tokens: 10, total_tokens: 25 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind mock LLM server");
  }
  state.baseUrl = `http://127.0.0.1:${addr.port}`;
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return state;
}

async function seedWorkspace(db: KyselyBackedDatabaseClient) {
  const ids = createSystemIdGenerator();
  const nowIso = "2026-10-01T10:00:00.000Z";
  const workspaceId = ids.next("wks") as WorkspaceId;
  const otherWorkspaceId = ids.next("wks") as WorkspaceId;
  const adminId = ids.next("usr") as UserId;
  const memberId = ids.next("usr") as UserId;
  const projectId = ids.next("prj") as ProjectId;
  const privateProjectId = ids.next("prj") as ProjectId;
  const todoId = ids.next("sts") as StatusId;
  const doingId = ids.next("sts") as StatusId;
  const doneId = ids.next("sts") as StatusId;
  const privTodoId = ids.next("sts") as StatusId;

  await db.uow.run(async (repos) => {
    await repos.workspaces.create({
      id: workspaceId,
      slug: `ws-27h3-${workspaceId.slice(-6)}`,
      name: "Hardening 3 Workspace",
      createdAt: nowIso,
    });
    await repos.workspaces.create({
      id: otherWorkspaceId,
      slug: `ws-27h3-b-${otherWorkspaceId.slice(-6)}`,
      name: "Other Workspace",
      createdAt: nowIso,
    });
    await repos.users.create({
      id: adminId,
      email: "admin-27h3@example.test",
      displayName: "Admin 27H3",
      createdAt: nowIso,
    });
    await repos.users.linkAuthIdentity({
      authProvider: "better-auth",
      authSubject: `sub-${adminId}`,
      userId: adminId,
      createdAt: nowIso,
    });
    await repos.users.create({
      id: memberId,
      email: "member-27h3@example.test",
      displayName: "Member 27H3",
      createdAt: nowIso,
    });
    await repos.users.linkAuthIdentity({
      authProvider: "better-auth",
      authSubject: `sub-${memberId}`,
      userId: memberId,
      createdAt: nowIso,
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
      workspaceId: otherWorkspaceId,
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
    await repos.projects.create({
      id: projectId,
      workspaceId,
      kind: "general",
      visibility: "workspace",
      name: "Shared Project",
      description: "",
      createdAt: nowIso,
    });
    await repos.statuses.create({
      id: todoId,
      workspaceId,
      projectId,
      name: "Todo",
      category: "todo",
      position: 0,
      createdAt: nowIso,
    });
    await repos.statuses.create({
      id: doingId,
      workspaceId,
      projectId,
      name: "Doing",
      category: "in_progress",
      position: 1,
      createdAt: nowIso,
    });
    await repos.statuses.create({
      id: doneId,
      workspaceId,
      projectId,
      name: "Done",
      category: "done",
      position: 2,
      createdAt: nowIso,
    });
    await repos.projects.create({
      id: privateProjectId,
      workspaceId,
      kind: "general",
      visibility: "private",
      name: "Admin Secret Project",
      description: "",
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
      id: privTodoId,
      workspaceId,
      projectId: privateProjectId,
      name: "Todo",
      category: "todo",
      position: 0,
      createdAt: nowIso,
    });
  });

  const adminActor: AuditActorContext = {
    actorType: "user",
    userId: adminId,
    channel: "web",
  };
  const memberActor: AuditActorContext = {
    actorType: "user",
    userId: memberId,
    channel: "web",
  };
  return {
    ids,
    workspaceId,
    otherWorkspaceId,
    adminId,
    memberId,
    projectId,
    privateProjectId,
    todoId,
    doingId,
    doneId,
    privTodoId,
    adminActor,
    memberActor,
  };
}

describe(`Stage 4 Hardening Part 3 Contracts (${targetDb})`, () => {
  it("guards automation repository queries after transaction commit via runQuery", async () => {
    const db = await createDb();
    const fx = await seedWorkspace(db);
    let leakedAutomation!: TransactionRepositories["automation"];
    await db.uow.run(async (repos) => {
      leakedAutomation = repos.automation;
    });
    await expect(leakedAutomation.members(fx.workspaceId)).rejects.toThrow();
    await expect(leakedAutomation.routed(fx.projectId)).rejects.toThrow();
    await expect(
      leakedAutomation.receipt(fx.workspaceId, "run_nonexistent"),
    ).rejects.toThrow();
  });

  it("suppresses cascading automation triggers on undo compensation and rejects GRAPH_TOO_LARGE in Dry-Run", async () => {
    const db = await createDb();
    const fx = await seedWorkspace(db);
    const clock = { now: () => new Date("2026-10-01T12:00:00.000Z") };
    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock,
      realtimeHub: createRealtimeHub(),
    });

    const created = await work.createTask(fx.adminActor, fx.projectId, {
      title: "Undo isolation task",
      statusId: fx.todoId,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const taskId = (created.data as TaskResponse).task.id;

    // Rule 1: manual reversible rule Todo -> Doing
    const rule1Def: RuleDefinition = {
      when: "manual",
      apply: true,
      reversible: true,
      action: { field: "statusId", value: fx.doingId },
    };
    const pub1 = await work.manageAutomation(
      fx.adminActor,
      fx.projectId,
      "rule_reversible",
      { op: "publish", revision: 0, delegate: fx.adminId, definition: rule1Def },
    );
    expect(pub1.ok).toBe(true);

    // Rule 2: triggers when status changes Doing -> Todo and moves task to Done
    const rule2Def: RuleDefinition = {
      when: "status.changed",
      from: fx.doingId,
      to: fx.todoId,
      apply: true,
      reversible: false,
      action: { field: "statusId", value: fx.doneId },
    };
    const pub2 = await work.manageAutomation(
      fx.adminActor,
      fx.projectId,
      "rule_on_revert",
      { op: "publish", revision: 0, delegate: fx.adminId, definition: rule2Def },
    );
    expect(pub2.ok).toBe(true);

    // Execute Rule 1 (Todo -> Doing)
    await work.manualAutomation(
      fx.adminActor,
      fx.projectId,
      "rule_reversible",
      taskId,
    );
    let d1: Delivery | null = null;
    await deliverNext(
      { uow: db.uow, clock, idGenerator: fx.ids },
      fx.workspaceId,
      async (d) => {
        d1 = d;
        return "run_undo_cascade_test";
      },
    );
    expect(d1).not.toBeNull();
    const exec1 = await work.executeAutomation(
      fx.workspaceId,
      d1!.event,
      d1!.rule,
      "run_undo_cascade_test",
      fx.projectId,
      d1!.revision,
    );
    expect(exec1.status).toBe("applied");

    // Undo Rule 1 (Doing -> Todo compensation) -> MUST NOT enqueue Rule 2!
    const undoRes = await work.decideAutomation(
      fx.adminActor,
      fx.projectId,
      "rule_reversible",
      "run_undo_cascade_test",
      "undo",
    );
    expect(undoRes.ok).toBe(true);

    let cascaded: Delivery | null = null;
    await deliverNext(
      { uow: db.uow, clock, idGenerator: fx.ids },
      fx.workspaceId,
      async (d) => {
        cascaded = d;
        return "run_unexpected_cascade";
      },
    );
    expect(cascaded).toBeNull();

    const taskAfterUndo = await db.uow.run((r) => r.tasks.findById(taskId));
    expect(taskAfterUndo?.statusId).toBe(fx.todoId);

    // Dry-Run parity: a compound rule whose compiled Draflow graph exceeds 64 KiB
    // MUST fail simulateAutomation with 400 VALIDATION_ERROR just like publish.
    const hugeNoteBody = "x".repeat(15_000);
    const oversizedDef: RuleDefinition = {
      when: "manual",
      apply: true,
      reversible: false,
      action: { field: "statusId", value: fx.doingId },
      extraActions: [
        { type: "create_note", title: "Part 1", body: hugeNoteBody },
        { type: "create_note", title: "Part 2", body: hugeNoteBody },
        { type: "create_note", title: "Part 3", body: hugeNoteBody },
        { type: "create_note", title: "Part 4", body: hugeNoteBody },
        { type: "create_note", title: "Part 5", body: hugeNoteBody },
      ],
    };
    const simRes = await work.simulateAutomation(
      fx.adminActor,
      fx.projectId,
      "rule_oversized",
      taskId,
      oversizedDef,
    );
    expect(simRes.ok).toBe(false);
    if (!simRes.ok) {
      expect(simRes.status).toBe(400);
      expect(simRes.code).toBe("VALIDATION_ERROR");
    }
  });

  it("enforces bounce reason max length, 50-schedule project cap, and Stage 4 route rate limits", async () => {
    const db = await createDb();
    const fx = await seedWorkspace(db);
    let nowMs = Date.parse("2026-10-01T12:00:00.000Z");
    const clock = { now: () => new Date(nowMs) };
    const auth = createHeaderAuth({
      "tok-admin": {
        sessionId: "sess-admin-27h3",
        authProvider: "better-auth",
        authSubject: `sub-${fx.adminId}`,
        email: "admin-27h3@example.test",
        emailVerified: true,
        name: "Admin 27H3",
        expiresAt: "2027-01-01T00:00:00.000Z",
      },
    });
    const app = createApp({
      dbHealth: db,
      uow: db.uow,
      idGenerator: fx.ids,
      clock,
      auth,
      realtimeHub: createRealtimeHub(),
      routeRateLimit: { maxRequests: 2, windowMs: 60_000 },
    });

    const postJson = (path: string, body: unknown) =>
      app.request(path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-session": "tok-admin",
        },
        body: JSON.stringify(body),
      });

    // 1. Bounce reason > 500 chars -> 400; 500 chars -> 200; 3rd request -> 429 RATE_LIMITED
    const bouncePath = `/api/v1/workspaces/${fx.workspaceId}/notifications/bounces`;
    const tooLong = await postJson(bouncePath, {
      userId: fx.memberId,
      reason: "r".repeat(501),
    });
    expect(tooLong.status).toBe(400);

    const exactLimit = await postJson(bouncePath, {
      userId: fx.memberId,
      reason: "r".repeat(500),
    });
    expect(exactLimit.status).toBe(200);

    const rateLimitedNotif = await postJson(bouncePath, {
      userId: fx.memberId,
      reset: true,
    });
    expect(rateLimitedNotif.status).toBe(429);
    expect(rateLimitedNotif.headers.get("retry-after")).toBeTruthy();

    // Advance clock past window -> reset works
    nowMs += 61_000;
    const afterResetWindow = await postJson(bouncePath, {
      userId: fx.memberId,
      reset: true,
    });
    expect(afterResetWindow.status).toBe(200);

    // 2. Automation route rate limit
    const autoPath = `/api/v1/projects/${fx.projectId}/automation/r1`;
    expect((await postJson(autoPath, { op: "options" })).status).toBe(200);
    expect((await postJson(autoPath, { op: "options" })).status).toBe(200);
    expect((await postJson(autoPath, { op: "options" })).status).toBe(429);

    // 3. Schedules route rate limit
    const schedPath = `/api/v1/projects/${fx.projectId}/schedules`;
    expect(
      (
        await postJson(schedPath, {
          name: "Sched 1",
          kind: "due_reminder",
          cronExpr: "0 9 * * *",
          config: { triggerKinds: ["due_today"] },
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await postJson(schedPath, {
          name: "Sched 2",
          kind: "due_reminder",
          cronExpr: "0 9 * * *",
          config: { triggerKinds: ["due_today"] },
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await postJson(schedPath, {
          name: "Sched 3",
          kind: "due_reminder",
          cronExpr: "0 9 * * *",
          config: { triggerKinds: ["due_today"] },
        })
      ).status,
    ).toBe(429);

    // 4. Per-project 50-schedule cap (via use cases directly after the 2 created above)
    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock,
      realtimeHub: createRealtimeHub(),
    });
    for (let i = 3; i <= 49; i += 1) {
      const res = await work.createScheduledJob(fx.adminActor, fx.projectId, {
        name: `Sched ${i}`,
        kind: "due_reminder",
        cronExpr: "0 9 * * *",
        config: { triggerKinds: ["due_today"] },
      });
      expect(res.ok).toBe(true);
    }
    // Concurrent creates at count 49 must serialize via FOR UPDATE so total stays <= 50
    const [raceA, raceB] = await Promise.all([
      work.createScheduledJob(fx.adminActor, fx.projectId, {
        name: "Sched 50A",
        kind: "due_reminder",
        cronExpr: "0 9 * * *",
        config: { triggerKinds: ["due_today"] },
      }),
      work.createScheduledJob(fx.adminActor, fx.projectId, {
        name: "Sched 50B",
        kind: "due_reminder",
        cronExpr: "0 9 * * *",
        config: { triggerKinds: ["due_today"] },
      }),
    ]);
    const raceResults = [raceA, raceB];
    expect(raceResults.filter((r) => r.ok)).toHaveLength(1);
    const rejectedRace = raceResults.find((r) => !r.ok);
    expect(rejectedRace).toBeDefined();
    if (rejectedRace && !rejectedRace.ok) {
      expect(rejectedRace.status).toBe(409);
      expect(rejectedRace.code).toBe("CONFLICT");
    }
    const overCap = await work.createScheduledJob(fx.adminActor, fx.projectId, {
      name: "Sched 51",
      kind: "due_reminder",
      cronExpr: "0 9 * * *",
      config: { triggerKinds: ["due_today"] },
    });
    expect(overCap.ok).toBe(false);
    if (!overCap.ok) {
      expect(overCap.status).toBe(409);
      expect(overCap.code).toBe("CONFLICT");
    }
  });

  it("supports multi-word search-assist fallback without private-project leakage and enforces workspaceId AAD on AI keys", async () => {
    const db = await createDb();
    const fx = await seedWorkspace(db);
    const mockLlm = await startMockLlm("Payment retry guidance from authorized items.");
    const clock = { now: () => new Date("2026-10-01T12:00:00.000Z") };
    const cipher = createAiSecretCipher("contract-test-master-secret-key-01");
    const llmGateway = createOpenAiCompatibleLlmClient({
      allowedHosts: ["127.0.0.1"],
    });
    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock,
      realtimeHub: createRealtimeHub(),
    });
    const ai = createAiUseCases({
      uow: db.uow,
      idGenerator: fx.ids,
      clock,
      llmGateway,
      aiSecretCipher: cipher,
    });

    // Enable AI gateway on workspace A with API key (encrypted with v2 + workspaceId AAD)
    const settingsRes = await ai.updateAiSettings(
      fx.adminActor,
      fx.workspaceId,
      {
        enabled: true,
        providerKind: "openai_compatible",
        baseUrl: mockLlm.baseUrl,
        models: { search_assist: "gpt-4o-mini" },
        apiKey: "sk-workspace-a-secret-9999",
      },
    );
    expect(settingsRes.ok).toBe(true);

    // Seed tasks: one matching both terms, one matching one term, one in private project
    const bothTask = await work.createTask(fx.adminActor, fx.projectId, {
      title: "Fix billing retry timeout",
      description: "Gateway webhook retries time out under burst",
      statusId: fx.todoId,
    });
    const singleTask = await work.createTask(fx.adminActor, fx.projectId, {
      title: "Quarterly billing audit",
      description: "Reconcile invoices",
      statusId: fx.todoId,
    });
    const secretTask = await work.createTask(fx.adminActor, fx.privateProjectId, {
      title: "Confidential billing timeout secret",
      description: "Private admin-only details",
      statusId: fx.privTodoId,
    });
    expect(bothTask.ok && singleTask.ok && secretTask.ok).toBe(true);
    if (!bothTask.ok || !singleTask.ok || !secretTask.ok) return;

    // Seed 12 inherited subtasks (project_id IS NULL) under the private task that
    // match "billing" and "timeout" directly, ensuring token fallback paginates past them.
    const secretSubtaskIds: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const sub = await work.createTask(fx.adminActor, fx.privateProjectId, {
        parentTaskId: (secretTask.data as TaskResponse).task.id,
        title: i % 2 === 0 ? `billing private sub ${i}` : `timeout private sub ${i}`,
        statusId: fx.privTodoId,
      });
      expect(sub.ok).toBe(true);
      if (sub.ok) {
        secretSubtaskIds.push((sub.data as TaskResponse).task.id);
      }
    }

    // Member searches multi-word natural-language query where exact phrase doesn't exist
    const searchRes = await ai.generateSearchAssist(
      fx.memberActor,
      fx.workspaceId,
      { query: "billing timeout" },
    );
    if (!searchRes.ok) {
      throw new Error(`generateSearchAssist failed: ${JSON.stringify(searchRes)}`);
    }
    const data = searchRes.data as AiGenerationResponse;
    expect(mockLlm.callCount).toBe(1);
    expect(mockLlm.lastAuthHeader).toBe("Bearer sk-workspace-a-secret-9999");

    const rawCitations = (data.proposal.content.citations ?? []) as Array<{
      id: string;
    }>;
    const citationIds = rawCitations.map((c) => c.id);
    // Multi-term match ranked first, single-term match included, private task & subtasks strictly excluded
    expect(citationIds[0]).toBe((bothTask.data as TaskResponse).task.id);
    expect(citationIds).toContain((singleTask.data as TaskResponse).task.id);
    expect(citationIds).not.toContain((secretTask.data as TaskResponse).task.id);
    for (const subId of secretSubtaskIds) {
      expect(citationIds).not.toContain(subId);
    }

    // Non-matching multi-word query still short-circuits with 0 LLM calls
    const beforeEmptyCalls = mockLlm.callCount;
    const emptyRes = await ai.generateSearchAssist(
      fx.memberActor,
      fx.workspaceId,
      { query: "nonexistent xylophone" },
    );
    expect(emptyRes.ok).toBe(true);
    expect(mockLlm.callCount).toBe(beforeEmptyCalls);

    // Cross-workspace ciphertext swap: copy workspace A's v2 encrypted key into workspace B
    const wsASettings = await db.uow.run((r) =>
      r.ai.findSettings(fx.workspaceId),
    );
    expect(wsASettings?.apiKeyEncrypted?.startsWith("v2:")).toBe(true);

    const wsBSettingsRes = await ai.updateAiSettings(
      fx.adminActor,
      fx.otherWorkspaceId,
      {
        enabled: true,
        providerKind: "openai_compatible",
        baseUrl: mockLlm.baseUrl,
        models: { search_assist: "gpt-4o-mini" },
        apiKey: "sk-workspace-b-initial-0000",
      },
    );
    expect(wsBSettingsRes.ok).toBe(true);

    // Simulate DB-level ciphertext substitution from workspace A into workspace B
    await db.uow.run(async (r) => {
      const currentB = await r.ai.findSettings(fx.otherWorkspaceId);
      if (!currentB) throw new Error("expected workspace B settings");
      await r.ai.upsertSettings({
        ...currentB,
        apiKeyEncrypted: wsASettings!.apiKeyEncrypted,
        updatedBy: fx.adminId,
      });
    });

    // Seed a searchable item in workspace B so search-assist attempts LLM call + decryption
    const wsBProjectId = fx.ids.next("prj") as ProjectId;
    const wsBTodoId = fx.ids.next("sts") as StatusId;
    await db.uow.run(async (r) => {
      await r.projects.create({
        id: wsBProjectId,
        workspaceId: fx.otherWorkspaceId,
        kind: "general",
        visibility: "workspace",
        name: "B Project",
        description: "",
        createdAt: "2026-10-01T12:00:00.000Z",
      });
      await r.statuses.create({
        id: wsBTodoId,
        workspaceId: fx.otherWorkspaceId,
        projectId: wsBProjectId,
        name: "Todo",
        category: "todo",
        position: 0,
        createdAt: "2026-10-01T12:00:00.000Z",
      });
    });
    await work.createTask(fx.adminActor, wsBProjectId, {
      title: "Workspace B probe task",
      statusId: wsBTodoId,
    });

    const beforeSwapCalls = mockLlm.callCount;
    const swappedRes = await ai.generateSearchAssist(
      fx.adminActor,
      fx.otherWorkspaceId,
      { query: "probe" },
    );
    expect(swappedRes.ok).toBe(false);
    if (!swappedRes.ok) {
      expect(swappedRes.status).toBe(503);
    }
    expect(mockLlm.callCount).toBe(beforeSwapCalls);
  });
});
