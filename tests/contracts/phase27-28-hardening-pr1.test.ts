import { guardRejectedWrite } from "./rejected-write.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkUseCases,
  type AuthPort,
  type AuthSessionInfo,
  type LlmGatewayPort,
} from "@prood/application";
import type {
  DbDriverKind,
  TaskCommentResponse,
  TaskResponse,
  WorkspaceAiSettingsResponse,
} from "@prood/contracts";
import type {
  AuditActorContext,
  ProjectId,
  StatusId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { createProodAccessKitEvaluator } from "@prood/integration-accesskit";
import { createAiSecretCipher } from "@prood/integration-llm";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";

const targetDb =
  (process.env.PROOD_TEST_DB as DbDriverKind | undefined) ?? "sqlite";
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(`PROOD_TEST_DB must be "sqlite" or "postgres"`);
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function humanActor(userId: UserId): AuditActorContext {
  return { userId, actorType: "user", channel: "web" };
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

async function setupHarness() {
  let db: KyselyBackedDatabaseClient;
  if (targetDb === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-hpr1-sqlite-"));
    db = createSqliteDatabase({ filePath: join(dir, "prood.sqlite") });
    cleanups.push(async () => {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    });
  } else {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error("DATABASE_URL is required for PROOD_TEST_DB=postgres");
    }
    const schema = `prood_hpr1_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    await createPostgresSchema(connectionString, schema);
    db = createPostgresDatabase({ connectionString, schema });
    cleanups.push(async () => {
      await db.close();
      await dropPostgresSchema(connectionString, schema);
    });
  }

  let tick = 0;
  const clock = {
    now: () => new Date(Date.UTC(2026, 11, 23, 0, 0, tick++)),
  };
  const ids = createSystemIdGenerator();
  const realtimeHub = createRealtimeHub();
  const authzEvaluator = createProodAccessKitEvaluator({ mode: "dual" });

  await db.migrate();

  const workspaceId = ids.next("wks") as WorkspaceId;
  const projectId = ids.next("prj") as ProjectId;
  const todoStatusId = ids.next("sts") as StatusId;
  const adminId = ids.next("usr") as UserId;
  const memberId = ids.next("usr") as UserId;
  const viewerId = ids.next("usr") as UserId;

  const users = [
    { id: adminId, email: "admin@example.com", name: "Admin", authSub: "hpr1-admin", token: "tok-admin" },
    { id: memberId, email: "member@example.com", name: "Member", authSub: "hpr1-member", token: "tok-member" },
    { id: viewerId, email: "viewer@example.com", name: "Viewer", authSub: "hpr1-viewer", token: "tok-viewer" },
  ] as const;

  const nowIso = clock.now().toISOString();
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
        authSubject: u.authSub,
        userId: u.id,
        createdAt: nowIso,
      });
    }
    await repos.workspaces.create({
      id: workspaceId,
      slug: "hpr1-ws",
      name: "Hardening WS",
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
      userId: viewerId,
      role: "viewer",
      createdAt: nowIso,
    });
    await repos.projects.create({
      id: projectId,
      workspaceId,
      name: "Hardening Project",
      description: "",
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
  });

  const sessions: Record<string, AuthSessionInfo> = {};
  for (const u of users) {
    sessions[u.token] = {
      sessionId: `sess_${u.id}`,
      authProvider: "better-auth",
      authSubject: u.authSub,
      email: u.email,
      name: u.name,
      emailVerified: true,
      expiresAt: "2027-01-01T00:00:00.000Z",
    };
  }

  let llmCalls = 0;
  const llmGateway: LlmGatewayPort = {
    async validateBaseUrl() {},
    async completeChat(req) {
      llmCalls += 1;
      return {
        content: "Mock note draft",
        model: req.model,
        promptTokens: 10,
        completionTokens: 5,
        totalTokens: 15,
        estimatedCostMicros: 100,
      };
    },
  };

  const work = createWorkUseCases({
    uow: db.uow,
    idGenerator: ids,
    clock,
    realtimeHub,
    authzEvaluator,
  });

  const app = createApp({
    clock,
    dbHealth: { driver: targetDb, ping: () => db.ping() },
    uow: db.uow,
    idGenerator: ids,
    auth: createHeaderAuthPort(sessions),
    authzEvaluator,
    realtimeHub,
    llmGateway,
    aiSecretCipher: createAiSecretCipher("hardening-pr1-test-secret-key-32ch"),
    routeRateLimit: false,
  });

  async function reqAs(
    role: "admin" | "member" | "viewer",
    method: string,
    path: string,
    body?: unknown,
  ) {
    const token =
      role === "admin" ? "tok-admin" : role === "member" ? "tok-member" : "tok-viewer";
    return app.request(path, {
      method,
      headers: {
        "x-test-session": token,
        "Content-Type": "application/json",
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  }

  return {
    db,
    work,
    app,
    ids,
    workspaceId,
    projectId,
    todoStatusId,
    adminId,
    memberId,
    viewerId,
    reqAs,
    getLlmCalls: () => llmCalls,
  };
}

describe("Hardening PR-1: Contract regressions", () => {
  it("M3: soft-deleting a comment clears body_preview on matching inbox_items", async () => {
    const h = await setupHarness();
    const taskRes = await h.work.createTask(humanActor(h.adminId), h.projectId, {
      title: "Secret Preview Task",
      statusId: h.todoStatusId,
    });
    expect(taskRes.ok).toBe(true);
    if (!taskRes.ok) return;

    const secretText = "CONFIDENTIAL_TOKEN_ABC_12345";
    const commentRes = await h.work.createTaskComment(
      humanActor(h.adminId),
      taskRes.data.task.id,
      { body: `Hey @member@example.com ${secretText}` },
    );
    expect(commentRes.ok).toBe(true);
    if (!commentRes.ok) return;

    const beforeRows = await h.db.kysely
      .selectFrom("inbox_items")
      .select(["id", "body_preview", "comment_id"])
      .where("comment_id", "=", commentRes.data.comment.id)
      .execute();
    expect(beforeRows.length).toBeGreaterThan(0);
    expect(beforeRows.some((r) => r.body_preview.includes(secretText))).toBe(true);

    // L-2: editing the comment to remove the secret scrubs existing inbox previews too.
    const editRes = await h.work.updateTaskComment(
      humanActor(h.adminId),
      taskRes.data.task.id,
      commentRes.data.comment.id,
      {
        body: "Hey @member@example.com redacted safely",
        expectedVersion: commentRes.data.comment.version,
      },
    );
    expect(editRes.ok).toBe(true);
    const editedRows = await h.db.kysely
      .selectFrom("inbox_items")
      .select(["id", "body_preview", "comment_id"])
      .where("comment_id", "=", commentRes.data.comment.id)
      .execute();
    expect(editedRows.length).toBe(beforeRows.length);
    for (const row of editedRows) {
      expect(row.body_preview).not.toContain(secretText);
      expect(row.body_preview).toContain("redacted safely");
    }

    if (!editRes.ok) throw new Error(editRes.code);
    const delRes = await h.work.deleteTaskComment(
      humanActor(h.adminId),
      taskRes.data.task.id,
      commentRes.data.comment.id,
      { expectedVersion: editRes.data.comment.version },
    );
    expect(delRes.ok).toBe(true);

    const afterRows = await h.db.kysely
      .selectFrom("inbox_items")
      .select(["id", "body_preview", "comment_id"])
      .where("comment_id", "=", commentRes.data.comment.id)
      .execute();
    expect(afterRows.length).toBe(beforeRows.length);
    for (const row of afterRows) {
      expect(row.body_preview).toBe("");
    }
  });

  it("Phase 27: closes 2-step API key origin bypass, logs safe audit metadata, and requires expectedUpdatedAt for existing settings", async () => {
    const h = await setupHarness();
    const secret = "sk-hardening-secret-9988";

    // Initial save with baseUrl + apiKey
    const initialRes = await h.reqAs(
      "admin",
      "PATCH",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      {
        enabled: true,
        providerKind: "openai_compatible",
        baseUrl: "https://origin-a.example.test/v1",
        apiKey: secret,
        models: { note_draft: "gpt-4o-mini" },
      },
    );
    expect(initialRes.status).toBe(200);
    const initialJson = (await initialRes.json()) as WorkspaceAiSettingsResponse;
    expect(initialJson.settings?.hasApiKey).toBe(true);
    const v1UpdatedAt = initialJson.settings?.updatedAt;
    expect(v1UpdatedAt).toBeTruthy();

    // Direct origin swap without re-entering API key -> 400
    const directSwap = await h.reqAs(
      "admin",
      "PATCH",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      { baseUrl: "https://origin-b.example.test/v1" },
    );
    expect(directSwap.status).toBe(400);

    // Passing apiKey with baseUrl: null -> 400
    const keyWithoutUrl = await h.reqAs(
      "admin",
      "PATCH",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      { enabled: false, baseUrl: null, apiKey: "sk-new-key-1111" },
    );
    expect(keyWithoutUrl.status).toBe(400);

    // Existing settings require the last observed timestamp.
    const verifyAiSettings = await guardRejectedWrite(h.db, ["workspace_ai_settings"]);
    expect((await h.reqAs("admin", "PATCH", `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      { enabled: false })).status).toBe(400);
    await verifyAiSettings();
    const stalePatch = await h.reqAs(
      "admin",
      "PATCH",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      { enabled: false, expectedUpdatedAt: "2020-01-01T00:00:00.000Z" },
    );
    expect(stalePatch.status).toBe(409);
    await verifyAiSettings();

    // Matching expectedUpdatedAt clearing baseUrl MUST clear stored apiKey
    const clearUrlRes = await h.reqAs(
      "admin",
      "PATCH",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      {
        enabled: false,
        baseUrl: null,
        expectedUpdatedAt: v1UpdatedAt,
      },
    );
    expect(clearUrlRes.status).toBe(200);
    const clearedJson = (await clearUrlRes.json()) as WorkspaceAiSettingsResponse;
    expect(clearedJson.settings?.baseUrl).toBeNull();
    expect(clearedJson.settings?.hasApiKey).toBe(false);
    expect(clearedJson.settings?.apiKeyLast4).toBeNull();

    // Step 2 of bypass: setting a new origin without apiKey succeeds with NO key stored
    const newOriginRes = await h.reqAs(
      "admin",
      "PATCH",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      {
        baseUrl: "https://origin-b.example.test/v1",
        expectedUpdatedAt: clearedJson.settings?.updatedAt,
      },
    );
    expect(newOriginRes.status).toBe(200);
    const newOriginJson = (await newOriginRes.json()) as WorkspaceAiSettingsResponse;
    expect(newOriginJson.settings?.hasApiKey).toBe(false);

    // Verify outbox audit payloads include safe metadata and never leak the secret
    const outboxRows = await h.db.kysely
      .selectFrom("outbox_events")
      .select(["payload_json"])
      .where("event_type", "=", "ai.settings.updated")
      .orderBy("created_at", "asc")
      .execute();
    expect(outboxRows.length).toBe(3);
    for (const row of outboxRows) {
      expect(row.payload_json).not.toContain(secret);
    }
    const firstAudit = JSON.parse(outboxRows[0]!.payload_json) as Record<string, unknown>;
    expect(firstAudit.apiKeyChanged).toBe(true);
    expect(firstAudit).not.toHaveProperty("baseUrlOrigin");
    expect(Array.isArray(firstAudit.changedFields)).toBe(true);
    expect((firstAudit.changedFields as string[])).toContain("apiKey");

    const clearAudit = JSON.parse(outboxRows[1]!.payload_json) as Record<string, unknown>;
    expect(clearAudit.apiKeyChanged).toBe(true);
    expect(clearAudit).not.toHaveProperty("baseUrlOrigin");
    expect((clearAudit.changedFields as string[])).toContain("baseUrl");
    expect((clearAudit.changedFields as string[])).toContain("apiKey");
  });

  it("Phase 27: viewer cannot call note_draft even with saveAsNewNote: false", async () => {
    const h = await setupHarness();
    const enableRes = await h.reqAs(
      "admin",
      "PATCH",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      {
        enabled: true,
        providerKind: "openai_compatible",
        baseUrl: "https://ai.example.test/v1",
        models: { note_draft: "gpt-4o-mini" },
      },
    );
    expect(enableRes.status).toBe(200);

    const viewerDraftProject = await h.reqAs(
      "viewer",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/note-draft`,
      {
        projectId: h.projectId,
        prompt: "Draft a note",
        saveAsNewNote: false,
      },
    );
    expect(viewerDraftProject.status).toBe(403);
    expect(h.getLlmCalls()).toBe(0);

    const viewerDraftWorkspace = await h.reqAs(
      "viewer",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/note-draft`,
      {
        prompt: "Draft a workspace note",
        saveAsNewNote: false,
      },
    );
    expect(viewerDraftWorkspace.status).toBe(403);
    expect(h.getLlmCalls()).toBe(0);

    // Member is allowed to preview note_draft.
    const memberDraft = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/note-draft`,
      {
        projectId: h.projectId,
        prompt: "Draft a note",
        saveAsNewNote: false,
      },
    );
    expect(memberDraft.status).toBe(201);
    expect(h.getLlmCalls()).toBe(1);
  });

  it("L6: comment create passes task context to authz evaluator during mention resolution", async () => {
    const h = await setupHarness();
    const baseEvaluator = createProodAccessKitEvaluator({ mode: "dual" });
    const seenTaskTargets: Array<{ userId: string | null; resourceType: string; resourceId: string }> = [];
    const trackingWork = createWorkUseCases({
      uow: h.db.uow,
      idGenerator: h.ids,
      clock: { now: () => new Date("2026-12-23T01:00:00.000Z") },
      authzEvaluator: {
        getMode: () => baseEvaluator.getMode(),
        getStatus: () => baseEvaluator.getStatus(),
        evaluate(req) {
          if (req.resourceType === "task" && req.action === "read") {
            seenTaskTargets.push({
              userId: req.actorUserId,
              resourceType: req.resourceType,
              resourceId: req.resourceId,
            });
          }
          return baseEvaluator.evaluate(req);
        },
      },
    });

    const createdTask = await trackingWork.createTask(humanActor(h.adminId), h.projectId, {
      title: "Mention Authz Task",
      statusId: h.todoStatusId,
    });
    expect(createdTask.ok).toBe(true);
    if (!createdTask.ok) return;

    seenTaskTargets.length = 0;
    const commentRes = await trackingWork.createTaskComment(
      humanActor(h.adminId),
      createdTask.data.task.id,
      { body: "Please check @member@example.com" },
    );
    expect(commentRes.ok).toBe(true);
    expect(
      seenTaskTargets.some(
        (t) =>
          t.userId === h.memberId &&
          t.resourceType === "task" &&
          t.resourceId === createdTask.data.task.id,
      ),
    ).toBe(true);

    // Ensure TaskResponse/TaskCommentResponse types stay aligned
    const _typeCheck: { t?: TaskResponse; c?: TaskCommentResponse } = {};
    expect(_typeCheck).toBeDefined();
  });
});
