import { fixtureWrite } from "../../fixture-submission.js";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkUseCases,
  type AuthPort,
  type AuthSessionInfo,
  type Delivery,
  type RuleDefinition,
} from "@prood/application";
import type {
  AiGenerationResponse,
  DbDriverKind,
  NoteResponse,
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
  createMailpitClient,
  createSmtpEmailTransport,
} from "@prood/integration-email";
import {
  createAiSecretCipher,
  createOpenAiCompatibleLlmClient,
} from "@prood/integration-llm";
import {
  createRetracedClient,
  type RetracedEventNode,
} from "@prood/integration-retraced";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";
import { createProodWorker } from "@prood/worker";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const RETRACED_URL =
  process.env.PROOD_RETRACED_URL ?? "http://127.0.0.1:13000/auditlog";
const RETRACED_PROJECT_ID = process.env.PROOD_RETRACED_PROJECT_ID ?? "prood";
const RETRACED_API_TOKEN =
  process.env.PROOD_RETRACED_API_TOKEN ?? "prood-retraced-token";
const MAILPIT_SMTP_HOST = process.env.PROOD_MAILPIT_SMTP_HOST ?? "127.0.0.1";
const MAILPIT_SMTP_PORT = Number(process.env.PROOD_MAILPIT_SMTP_PORT ?? "1025");
const MAILPIT_HTTP_URL =
  process.env.PROOD_MAILPIT_HTTP_URL ?? "http://127.0.0.1:8025";

const retraced = createRetracedClient({
  baseUrl: RETRACED_URL,
  projectId: RETRACED_PROJECT_ID,
  apiToken: RETRACED_API_TOKEN,
});
const mailpit = createMailpitClient(MAILPIT_HTTP_URL);
const cleanups: Array<() => Promise<void>> = [];

beforeEach(async () => {
  await mailpit.deleteAll();
});

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function createIsolatedDb(): Promise<KyselyBackedDatabaseClient> {
  const dir = mkdtempSync(join(tmpdir(), "prood-stage4-live-"));
  if (targetDb === "sqlite") {
    const db = createSqliteDatabase({
      filePath: join(dir, "prood.sqlite"),
      busyTimeoutMs: 15_000,
    });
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
  const schema = `prood_s4live_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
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

async function waitForRetracedEvents(
  externalIds: readonly string[],
  timeoutMs = 20_000,
): Promise<Map<string, RetracedEventNode>> {
  const deadline = Date.now() + timeoutMs;
  const remaining = new Set(externalIds);
  const found = new Map<string, RetracedEventNode>();
  let lastError: unknown;

  while (Date.now() < deadline && remaining.size > 0) {
    for (const extId of [...remaining]) {
      try {
        const res = await retraced.searchPublisherEvents({
          query: `external_id:${extId}`,
          first: 10,
        });
        if (res.edges.length > 0) {
          found.set(extId, res.edges[0]!.node);
          remaining.delete(extId);
        }
      } catch (err) {
        lastError = err;
      }
    }
    if (remaining.size > 0) {
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  if (remaining.size > 0) {
    throw new Error(
      `Timed out waiting for Retraced events: ${[...remaining].join(", ")}${lastError ? ` (${String(lastError)})` : ""}`,
    );
  }
  return found;
}

function retracedField(node: RetracedEventNode, key: string): string | undefined {
  return node.fields.find((f) => f.key === key)?.value;
}

async function startLocalOpenAiServer(): Promise<{
  baseUrl: string;
  mode: "ok" | "503";
}> {
  const state: { baseUrl: string; mode: "ok" | "503" } = {
    baseUrl: "",
    mode: "ok",
  };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      if (state.mode === "503") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "live outage simulation" }));
        return;
      }
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        model?: string;
      };
      res.writeHead(200, {
        "content-type": "application/json",
        "x-litellm-response-cost": "0.0018",
      });
      res.end(
        JSON.stringify({
          model: parsed.model ?? "gpt-4o-mini",
          choices: [
            {
              message: {
                content:
                  "Live Stage 4 Exit Summary.\nAction: confirm Retraced and Mailpit telemetry.",
              },
            },
          ],
          usage: {
            prompt_tokens: 100,
            completion_tokens: 45,
            total_tokens: 145,
          },
        }),
      );
    });
  });

  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  state.baseUrl = `http://127.0.0.1:${addr.port}`;
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return state;
}

function createHeaderAuthPort(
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

describe(`Stage 4 PR 27 Live External Stack Exit Verification [${targetDb}]`, () => {
  it("runs the full live chain (schedule -> Draflow compound -> real Mailpit SMTP -> real OpenAI-compat AI separate note -> replay -> real Retraced GraphQL) and survives SMTP/AI outages", async () => {
    const db = await createIsolatedDb();
    const ids = createSystemIdGenerator();
    let current = new Date("2026-12-05T23:55:00.000Z"); // 2026-12-06 08:55 JST
    const clock = { now: () => new Date(current.getTime()) };
    const nowIso = clock.now().toISOString();

    const workspaceId = ids.next("wks") as WorkspaceId;
    const projectId = ids.next("prj") as ProjectId;
    const todoStatusId = ids.next("sts") as StatusId;
    const reviewStatusId = ids.next("sts") as StatusId;
    const adminId = ids.next("usr") as UserId;
    const memberId = ids.next("usr") as UserId;
    const approverId = ids.next("usr") as UserId;

    const users = [
      { id: adminId, email: "live-admin@example.com", name: "Live Admin", sub: "live-admin-sub", tok: "tok-admin" },
      { id: memberId, email: "live-member@example.com", name: "Live Member", sub: "live-member-sub", tok: "tok-member" },
      { id: approverId, email: "live-approver@example.com", name: "Live Approver", sub: "live-approver-sub", tok: "tok-approver" },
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
        slug: `s4-live-${workspaceId.slice(-6)}`,
        name: "Stage 4 Live Workspace",
        createdAt: nowIso,
      });
      await repos.workspaceSettings.upsert({
        workspaceId,
        defaultLocale: "en",
        devProjectsEnabled: false,
        timezone: "Asia/Tokyo",
        updatedAt: nowIso,
      });
      for (const [uid, role] of [
        [adminId, "admin"],
        [memberId, "member"],
        [approverId, "member"],
      ] as const) {
        await repos.memberships.create({
          id: ids.next("mbr"),
          workspaceId,
          userId: uid,
          role,
          createdAt: nowIso,
        });
      }
      await repos.projects.create({
        id: projectId,
        workspaceId,
        name: "Live Verification Project",
        description: "End-to-end live verification",
        kind: "general",
        visibility: "workspace",
        createdAt: nowIso,
      });
      await repos.statuses.create({
        id: todoStatusId,
        workspaceId,
        projectId,
        name: "To Do",
        category: "todo",
        position: 0,
        createdAt: nowIso,
      });
      await repos.statuses.create({
        id: reviewStatusId,
        workspaceId,
        projectId,
        name: "Review",
        category: "in_progress",
        position: 1,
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

    const llm = await startLocalOpenAiServer();
    const secretAiKey = "sk-live-exit-secret-8888";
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
      aiSecretCipher: createAiSecretCipher("stage4-live-test-cipher-32-chars-ok"),
    });

    const reqAs = (
      tok: "tok-admin" | "tok-member",
      method: string,
      path: string,
      body?: unknown,
    ) => {
      const headers = new Headers({ "x-test-session": tok });
      if (body !== undefined) headers.set("content-type", "application/json");
      return app.request(path, fixtureWrite(path, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }));
    };

    const adminActor: AuditActorContext = {
      userId: adminId,
      actorType: "user",
      channel: "web",
    };

    // Configure AI settings
    const aiCfg = await reqAs(
      "tok-admin",
      "PATCH",
      `/api/v1/workspaces/${workspaceId}/ai/settings`,
      {
        enabled: true,
        providerKind: "litellm",
        baseUrl: llm.baseUrl,
        apiKey: secretAiKey,
        models: { task_summary: "gpt-4o-mini" },
        monthlyBudgetMicros: 100_000,
        monthlyTokenLimit: 100_000,
        timeoutMs: 10_000,
      },
    );
    expect(aiCfg.status).toBe(200);

    // Seed task due today (2026-12-06 JST) + due_reminder schedule + compound automation rule
    const taskRes = await reqAs(
      "tok-member",
      "POST",
      `/api/v1/projects/${projectId}/tasks`,
      {
        title: "Live Stack Cutover",
        description: "Verify live Mailpit, Retraced, Draflow, and AI gateway.",
        statusId: todoStatusId,
        assigneeId: memberId,
        dueOn: "2026-12-06",
      },
    );
    expect(taskRes.status).toBe(201);
    const task = ((await taskRes.json()) as TaskResponse).task;

    await work.createScheduledJob(adminActor, projectId, {
      name: "live-due-watcher",
      kind: "due_reminder",
      cronExpr: "* * * * *",
      config: { triggerKinds: ["due_today"] },
    });

    const ruleDef: RuleDefinition = {
      when: "status.changed",
      from: todoStatusId,
      to: reviewStatusId,
      apply: true,
      reversible: true,
      action: { field: "assigneeId", value: memberId },
      extraActions: [
        { type: "add_comment", body: "Live automation comment." },
        {
          type: "request_approval",
          approverUserId: approverId,
          note: "Live approval check",
        },
        {
          type: "create_note",
          title: "Live Automation Note",
          body: "Created by Draflow compound action.",
        },
      ],
    };
    const pub = await work.manageAutomation(
      adminActor,
      projectId,
      "live_exit_rule",
      { op: "publish", revision: 0, delegate: adminId, definition: ruleDef },
    );
    expect(pub.ok).toBe(true);

    // Real Mailpit SMTP transport + real Retraced outbox dispatcher!
    const smtpTransport = createSmtpEmailTransport({
      host: MAILPIT_SMTP_HOST,
      port: MAILPIT_SMTP_PORT,
      secure: false,
      from: "Prood <noreply@prood.local>",
    });
    cleanups.push(async () => {
      await smtpTransport.close?.();
    });

    const deliveries: Array<{ delivery: Delivery; runId: string }> = [];
    const worker = createProodWorker({
      uow: db.uow,
      workerId: "stage4-live-worker",
      clock,
      idGenerator: ids,
      emailTransport: smtpTransport,
      emailAppBaseUrl: "https://prood.local",
      outboxDispatcher: retraced.createOutboxDispatcher(),
      retentionEnabled: false,
      approvalExpiryEnabled: false,
      automationDispatcher: async (delivery) => {
        const runId = `run_live_${deliveries.length + 1}`;
        deliveries.push({ delivery, runId });
        return runId;
      },
    });

    // 1. Fire due_today schedule at 09:00 JST (00:00Z)
    current = new Date("2026-12-06T00:00:00.000Z");
    expect(await worker.runSchedulesOnce()).toBe(1);

    // 2. Move task to Review -> Draflow delivery + compound execution
    const movedRes = await reqAs("tok-member", "PATCH", `/api/v1/tasks/${task.id}`, {
      statusId: reviewStatusId,
      expectedVersion: task.version,
    });
    expect(movedRes.status).toBe(200);

    expect(await worker.runAutomationOnce()).toBe(true);
    const { delivery, runId } = deliveries[0]!;
    const applied = await work.executeAutomation(
      workspaceId,
      delivery.event,
      delivery.rule,
      runId,
      projectId,
      delivery.revision,
    );
    expect(applied.status).toBe("applied");

    // 3. Deliver emails to REAL Mailpit SMTP and verify via Mailpit HTTP API!
    const sent = await worker.runEmailNotificationsOnce();
    expect(sent.sent).toBeGreaterThanOrEqual(2);
    const mailpitList = await mailpit.listMessages();
    const toAddresses = mailpitList.flatMap((m) =>
      m.To.map((r) => r.Address),
    );
    expect(toAddresses).toContain("live-member@example.com");
    expect(toAddresses).toContain("live-approver@example.com");
    const firstPassMailCount = mailpitList.length;

    // 4. AI task summary -> separate new Nobita note (source task untouched)
    const aiRes = await reqAs(
      "tok-member",
      "POST",
      `/api/v1/workspaces/${workspaceId}/ai/task-summary`,
      { taskId: task.id, saveAsNewNote: true },
    );
    expect(aiRes.status).toBe(201);
    const aiBody = (await aiRes.json()) as AiGenerationResponse;
    expect(aiBody.createdNote?.id).toMatch(/^not_/);

    // 5. Replay schedule + Draflow callback + email drain -> ZERO duplicate emails/side-effects!
    current = new Date("2026-12-06T00:05:00.000Z");
    await worker.runSchedulesOnce();
    await work.executeAutomation(
      workspaceId,
      delivery.event,
      delivery.rule,
      runId,
      projectId,
      delivery.revision,
    );
    const replayMail = await worker.runEmailNotificationsOnce();
    expect(replayMail.sent).toBe(0);
    expect((await mailpit.listMessages()).length).toBe(firstPassMailCount);

    // 6. Drain ALL outbox events into REAL Retraced and verify end-to-end via Retraced GraphQL API!
    for (let i = 0; i < 10; i += 1) {
      const drained = await worker.runOutboxBatchOnce();
      if (drained === 0) break;
    }

    const outbox = await db.uow.run((repos) =>
      repos.outbox.listByWorkspace(workspaceId),
    );
    const wantedTypes = [
      "task.due.today",
      "automation.applied",
      "notification.email.sent",
      "note.created",
      "ai.execution.completed",
    ];
    const targetEvents = wantedTypes.map((t) => {
      const ev = outbox.find((e) => e.eventType === t);
      expect(ev, `expected outbox event ${t}`).toBeDefined();
      return ev!;
    });

    const retracedNodes = await waitForRetracedEvents(
      targetEvents.map((e) => e.eventId),
    );
    const aiOutbox = targetEvents.find(
      (e) => e.eventType === "ai.execution.completed",
    )!;
    const aiNode = retracedNodes.get(aiOutbox.eventId)!;
    expect(aiNode.action).toBe("ai.execution.completed");
    expect(retracedField(aiNode, "ai.purpose")).toBe("task_summary");
    expect(retracedField(aiNode, "ai.model")).toBe("gpt-4o-mini");
    expect(retracedField(aiNode, "ai.resultNoteId")).toBe(aiBody.createdNote!.id);
    expect(JSON.stringify([...retracedNodes.values()])).not.toContain(secretAiKey);

    // 7. Cut off AI + SMTP -> core Prood task & note writes stay 100% available,
    //    and once SMTP recovers the queued email delivers cleanly with zero duplicates!
    llm.mode = "503";
    const aiOutage = await reqAs(
      "tok-member",
      "POST",
      `/api/v1/workspaces/${workspaceId}/ai/task-summary`,
      { taskId: task.id, saveAsNewNote: false },
    );
    expect(aiOutage.status).toBe(503);

    // Reserve a closed localhost port to simulate an unreachable SMTP relay.
    const closedProbe = createServer();
    await new Promise<void>((resolve) =>
      closedProbe.listen(0, "127.0.0.1", () => resolve()),
    );
    const probeAddr = closedProbe.address();
    if (!probeAddr || typeof probeAddr === "string") {
      throw new Error("Expected TCP address for closed SMTP probe");
    }
    const deadSmtpPort = probeAddr.port;
    await new Promise<void>((resolve) => closedProbe.close(() => resolve()));

    const deadSmtpTransport = createSmtpEmailTransport({
      host: "127.0.0.1",
      port: deadSmtpPort,
      secure: false,
      from: "Prood <noreply@prood.local>",
      connectionTimeoutMs: 1_500,
    });
    cleanups.push(async () => {
      await deadSmtpTransport.close?.();
    });
    const outageWorker = createProodWorker({
      uow: db.uow,
      workerId: "stage4-live-smtp-outage-worker",
      clock,
      idGenerator: ids,
      emailTransport: deadSmtpTransport,
      emailAppBaseUrl: "https://prood.local",
      retentionEnabled: false,
      approvalExpiryEnabled: false,
    });

    // Enqueue a real task_assigned email while SMTP is unreachable.
    const outageTaskRes = await reqAs(
      "tok-admin",
      "POST",
      `/api/v1/projects/${projectId}/tasks`,
      {
        title: "Core Task While SMTP & AI Are Down",
        statusId: todoStatusId,
        assigneeId: memberId,
      },
    );
    expect(outageTaskRes.status).toBe(201);

    const failedSmtpPass = await outageWorker.runEmailNotificationsOnce();
    expect(failedSmtpPass.sent).toBe(0);
    expect(failedSmtpPass.failed).toBeGreaterThanOrEqual(1);
    expect((await mailpit.listMessages()).length).toBe(firstPassMailCount);

    const coreNote = await reqAs(
      "tok-member",
      "POST",
      `/api/v1/workspaces/${workspaceId}/notes`,
      { projectId, title: "Core Note While AI Is Down" },
    );
    expect(coreNote.status).toBe(201);
    const coreNoteBody = (await coreNote.json()) as NoteResponse;
    expect(coreNoteBody.note.id).toMatch(/^not_/);

    // Advance past retry backoff and recover via real Mailpit SMTP -> delivered once, 0 duplicates.
    current = new Date("2026-12-06T00:10:00.000Z");
    const recoveredSmtpPass = await worker.runEmailNotificationsOnce();
    expect(recoveredSmtpPass.sent).toBe(1);
    const afterRecoveryCount = (await mailpit.listMessages()).length;
    expect(afterRecoveryCount).toBe(firstPassMailCount + 1);

    const postRecoveryReplay = await worker.runEmailNotificationsOnce();
    expect(postRecoveryReplay.sent).toBe(0);
    expect((await mailpit.listMessages()).length).toBe(afterRecoveryCount);
  });
});
