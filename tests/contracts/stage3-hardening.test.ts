import { guardRejectedWrite, noteTargets } from "./rejected-write.js";
import { grantTestClient } from "../grant-mcp.js";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  createAttachmentUseCases,
  createSystemIdGenerator,
  createWorkUseCases,
  type UnitOfWork,
} from "@prood/application";
import {
  CONTRACT_VERSION,
  MCP_READ_SCOPE,
  MCP_WRITE_SCOPE,
  type DbDriverKind,
  type DeleteNoteResponse,
  type ListAttachmentsResponse,
  type ListNoteRevisionsResponse,
  type ListNotesResponse,
  type MeResponse,
  type NoteResponse,
  type WorkspaceSearchResponse,
} from "@prood/contracts";
import type {
  AuditActorContext,
  ProjectId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { createKnowledgeUseCases } from "@prood/feature-knowledge/server";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createProodMcpServer } from "@prood/integration-mcp-sdk";
import { createLocalFsAttachmentStorage } from "@prood/integration-storage";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp, createNodeAppListener } from "@prood/server";
import { enableExampleDomainSignups } from "./v12-helpers.js";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const AUTH_SECRET = "prood-stage3-hardening-secret-at-least-32-chars!";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

class CookieJar {
  private readonly cookies = new Map<string, string>();

  updateFrom(res: Response): void {
    for (const header of res.headers.getSetCookie()) {
      const first = header.split(";")[0];
      if (!first) continue;
      const eq = first.indexOf("=");
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const val = first.slice(eq + 1).trim();
      if (!val) this.cookies.delete(name);
      else this.cookies.set(name, val);
    }
  }

  toHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
}

async function createIsolatedDb(): Promise<KyselyBackedDatabaseClient> {
  if (targetDb === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-s3-harden-sqlite-"));
    const db = createSqliteDatabase({ filePath: join(dir, "prood.sqlite") });
    await db.migrate();
    cleanups.push(async () => {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    return db;
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL must be set for postgres");
  }
  const schema = `prood_s3h_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  await createPostgresSchema(connectionString, schema);
  const db = createPostgresDatabase({ connectionString, schema });
  await db.migrate();
  cleanups.push(async () => {
    await db.close();
    await dropPostgresSchema(connectionString, schema);
  });
  return db;
}

function createClock(startIso = "2026-12-03T01:00:00.000Z") {
  let tick = Date.parse(startIso);
  return {
    now: () => {
      tick += 1_000;
      return new Date(tick);
    },
  };
}

function readToolText(result: unknown): string {
  const record =
    result && typeof result === "object"
      ? (result as { content?: unknown })
      : {};
  const items = Array.isArray(record.content)
    ? (record.content as Array<{ type: string; text?: string }>)
    : [];
  const textItem = items.find((item) => item.type === "text");
  expect(textItem?.text).toBeTruthy();
  return textItem!.text!;
}

function parseToolSuccess<T>(result: unknown): T {
  const record =
    result && typeof result === "object"
      ? (result as { isError?: unknown })
      : {};
  expect(record.isError).not.toBe(true);
  return JSON.parse(readToolText(result)) as T;
}

describe(`Stage 3 Independent Review Hardening (${targetDb})`, () => {
  it("keeps markAllInboxRead scoped to visible notifications and leaves revoked private items untouched", async () => {
    const db = await createIsolatedDb();
    const ids = createSystemIdGenerator();
    const clock = createClock();
    const work = createWorkUseCases({ uow: db.uow, idGenerator: ids, clock });

    const wsId = ids.next("wks");
    const adminId = ids.next("usr");
    const memberId = ids.next("usr");
    const now = clock.now().toISOString();

    await db.uow.run(async (repos) => {
      await repos.users.create({
        id: adminId,
        email: "admin-inbox@example.com",
        displayName: "Admin Inbox",
        createdAt: now,
        isInstanceAdmin: true,
      });
      await repos.users.create({
        id: memberId,
        email: "member-inbox@example.com",
        displayName: "Member Inbox",
        createdAt: now,
      });
      await repos.workspaces.create({
        id: wsId,
        slug: "inbox-hardening-ws",
        name: "Inbox Hardening WS",
        createdAt: now,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wsId,
        userId: adminId,
        role: "admin",
        createdAt: now,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wsId,
        userId: memberId,
        role: "member",
        createdAt: now,
      });
    });

    const adminActor: AuditActorContext = {
      userId: adminId,
      actorType: "user",
      channel: "web",
    };
    const memberActor: AuditActorContext = {
      userId: memberId,
      actorType: "user",
      channel: "web",
    };

    const pubProjRes = await work.createProject(adminActor, wsId, {
      name: "Public Project",
      kind: "general",
      visibility: "workspace",
    });
    expect(pubProjRes.ok).toBe(true);
    if (!pubProjRes.ok) throw new Error("expected ok");

    const privProjRes = await work.createProject(adminActor, wsId, {
      name: "Private Project",
      kind: "general",
      visibility: "private",
    });
    expect(privProjRes.ok).toBe(true);
    if (!privProjRes.ok) throw new Error("expected ok");

    // Temporarily grant member access to private project, then create tasks + mentions in both projects.
    await db.uow.run((repos) =>
      repos.projects.upsertMembership({
        id: ids.next("mbr"),
        projectId: privProjRes.data.project.id,
        userId: memberId,
        role: "member",
        createdAt: clock.now().toISOString(),
      }),
    );

    const pubTask = await work.createTask(adminActor, pubProjRes.data.project.id, {
      title: "Public Task",
      assigneeId: memberId,
    });
    const privTask = await work.createTask(adminActor, privProjRes.data.project.id, {
      title: "Private Secret Task",
      assigneeId: memberId,
    });
    expect(pubTask.ok && privTask.ok).toBe(true);
    if (!pubTask.ok || !privTask.ok) throw new Error("expected tasks");

    const pubAppr = await work.requestTaskApproval(adminActor, pubTask.data.task.id, {
      approverUserId: memberId,
      note: "Please review public task",
    });
    const privAppr = await work.requestTaskApproval(adminActor, privTask.data.task.id, {
      approverUserId: memberId,
      note: "Please review private task",
    });
    expect(pubAppr.ok && privAppr.ok).toBe(true);

    // Revoke member from the private project before markAllInboxRead.
    await db.uow.run((repos) =>
      repos.projects.deleteMembership(privProjRes.data.project.id, memberId),
    );

    const before = await work.listInbox(memberActor, wsId);
    expect(before.ok).toBe(true);
    if (!before.ok) throw new Error("expected inbox");
    // Public task emits task_assigned (on create) + approval_requested (on requestTaskApproval).
    expect(before.data.items).toHaveLength(2);
    expect(before.data.unreadCount).toBe(2);

    const markedAll = await work.markAllInboxRead(memberActor, wsId);
    expect(markedAll.ok).toBe(true);
    if (!markedAll.ok) throw new Error("expected markAllInboxRead");
    // Only the 2 visible public items are marked read and counted; the revoked private items are neither mutated nor leaked.
    expect(markedAll.data.updatedCount).toBe(2);
    expect(markedAll.data.unreadCount).toBe(0);

    const rawRows = await db.kysely
      .selectFrom("inbox_items")
      .select(["task_id", "read_at"])
      .where("recipient_user_id", "=", memberId)
      .execute();
    expect(rawRows).toHaveLength(4);
    const pubRows = rawRows.filter((r) => r.task_id === pubTask.data.task.id);
    const privRows = rawRows.filter((r) => r.task_id === privTask.data.task.id);
    expect(pubRows).toHaveLength(2);
    expect(privRows).toHaveLength(2);
    expect(pubRows.every((r) => r.read_at !== null)).toBe(true);
    expect(privRows.every((r) => r.read_at === null)).toBe(true);
  });

  it("uses runReadOnly (zero write transactions) across all PR 20 and PR 21 read use cases and hides issueKey in Trash after general-project move", async () => {
    const db = await createIsolatedDb();
    const ids = createSystemIdGenerator();
    const clock = createClock();

    let writeTxCount = 0;
    let readOnlyTxCount = 0;
    const spyUow: UnitOfWork = {
      async run(fn) {
        writeTxCount += 1;
        return db.uow.run(fn);
      },
      async runReadOnly(fn) {
        readOnlyTxCount += 1;
        return db.uow.runReadOnly ? db.uow.runReadOnly(fn) : db.uow.run(fn);
      },
    };
    const work = createWorkUseCases({ uow: spyUow, idGenerator: ids, clock });

    const wsId = ids.next("wks");
    const adminId = ids.next("usr");
    const now = clock.now().toISOString();

    await db.uow.run(async (repos) => {
      await repos.users.create({
        id: adminId,
        email: "ro-admin@example.com",
        displayName: "RO Admin",
        createdAt: now,
        isInstanceAdmin: true,
      });
      await repos.workspaces.create({
        id: wsId,
        slug: "ro-hardening-ws",
        name: "RO Hardening WS",
        createdAt: now,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wsId,
        userId: adminId,
        role: "admin",
        createdAt: now,
      });
    });

    const actor: AuditActorContext = {
      userId: adminId,
      actorType: "user",
      channel: "web",
    };

    const displayedWorkspace = await work.getWorkspaceSettings(actor, wsId);
    if (!displayedWorkspace.ok) throw new Error(displayedWorkspace.code);
    const wsUpdate = await work.updateWorkspaceSettings(actor, wsId, {
      expectedUpdatedAt: displayedWorkspace.data.settings.updatedAt,
      devProjectsEnabled: true,
    });
    expect(wsUpdate.ok).toBe(true);

    const devProj = await work.createProject(actor, wsId, {
      name: "Dev Project",
      kind: "general",
      visibility: "workspace",
    });
    const genProj = await work.createProject(actor, wsId, {
      name: "General Project",
      kind: "general",
      visibility: "workspace",
    });
    expect(devProj.ok && genProj.ok).toBe(true);
    if (!devProj.ok || !genProj.ok) throw new Error("expected projects");
    const enabledDev = await work.enableDevProject(
      actor,
      devProj.data.project.id,
      { prefix: "HRD" },
    );
    expect(enabledDev.ok).toBe(true);

    const activeTask = await work.createTask(actor, devProj.data.project.id, {
      title: "Active Task",
      assigneeId: adminId,
    });
    const movedTask = await work.createTask(actor, devProj.data.project.id, {
      title: "Moved To General Then Deleted",
    });
    const devDeletedTask = await work.createTask(actor, devProj.data.project.id, {
      title: "Deleted While In Dev",
    });
    expect(activeTask.ok && movedTask.ok && devDeletedTask.ok).toBe(true);
    if (!activeTask.ok || !movedTask.ok || !devDeletedTask.ok) {
      throw new Error("expected tasks");
    }
    expect(movedTask.data.task.issueKey).toMatch(/^HRD-\d+$/);
    expect(devDeletedTask.data.task.issueKey).toMatch(/^HRD-\d+$/);

    const movedRes = await work.moveTask(actor, movedTask.data.task.id, {
      projectId: genProj.data.project.id,
    });
    if (!movedRes.ok) throw new Error(movedRes.code);
    expect(
      (await work.deleteTask(actor, movedTask.data.task.id, { expectedVersion: movedRes.data.task.version })).ok,
    ).toBe(true);
    expect(
      (await work.deleteTask(actor, devDeletedTask.data.task.id, { expectedVersion: devDeletedTask.data.task.version })).ok,
    ).toBe(true);

    // Create one inbox item so getInboxItemDetail can also be tested.
    const inboxId = ids.next("ibx");
    await db.uow.run((repos) =>
      repos.inboxItems.create({
        id: inboxId,
        workspaceId: wsId,
        recipientUserId: adminId,
        kind: "task_assigned",
        actorUserId: adminId,
        projectId: devProj.data.project.id,
        taskId: activeTask.data.task.id,
        commentId: null,
        approvalId: null,
        title: "Assigned",
        bodyPreview: "Assigned to you",
        createdAt: clock.now().toISOString(),
      }),
    );

    // Reset counters and execute all 10 PR 20 / PR 21 read use cases.
    writeTxCount = 0;
    readOnlyTxCount = 0;

    const r1 = await work.listTaskComments(actor, activeTask.data.task.id);
    const r2 = await work.listTaskApprovals(actor, activeTask.data.task.id);
    const r3 = await work.listTaskActivity(actor, activeTask.data.task.id);
    const r4 = await work.listInbox(actor, wsId);
    const r5 = await work.getInboxItemDetail(actor, wsId, inboxId);
    const r6 = await work.listMyTasks(actor, wsId);
    const r7 = await work.getHomeSummary(actor, wsId);
    const r8 = await work.listTrash(actor, wsId);
    const r9 = await work.getUserUiPreferences(actor);
    const r10 = await work.listProjectViewTabs(actor, devProj.data.project.id);

    expect(
      [r1, r2, r3, r4, r5, r6, r7, r8, r9, r10].every((r) => r.ok),
    ).toBe(true);
    expect(writeTxCount).toBe(0);
    expect(readOnlyTxCount).toBe(10);

    // Verify Trash hides issueKey for the task moved to a general project before deletion,
    // while keeping issueKey for the task still belonging to the dev project.
    if (!r8.ok) throw new Error("expected trash");
    const movedTrash = r8.data.items.find(
      (item) => item.id === movedTask.data.task.id,
    );
    const devTrash = r8.data.items.find(
      (item) => item.id === devDeletedTask.data.task.id,
    );
    expect(movedTrash?.issueKey).toBeNull();
    expect(devTrash?.issueKey).toBe(devDeletedTask.data.task.issueKey);
  });

  it("supports REST /search projectId=null|workspace scoping and integer limit validation on /search and /tasks/search", async () => {
    const db = await createIsolatedDb();
    await enableExampleDomainSignups(db);
    const ids = createSystemIdGenerator();
    const clock = createClock();
    const auth = createBetterAuthAdapter({
      db,
      secret: AUTH_SECRET,
      baseURL: "http://prood.test",
      trustedOrigins: ["http://prood.test"],
      mcpResource: "http://prood.test/mcp",
    });
    const app = createApp({
      clock,
      dbHealth: db,
      auth,
      uow: db.uow,
      idGenerator: ids,
      mcpAuth: auth,
    });
    const work = createWorkUseCases({ uow: db.uow, idGenerator: ids, clock });
    const knowledge = createKnowledgeUseCases({
      uow: db.uow,
      idGenerator: ids,
      clock,
    });

    const jar = new CookieJar();
    const signUp = await app.request(
      new Request("http://prood.test/api/auth/sign-up/email", {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          email: "search-harden@example.com",
          password: "prood-test-password-123",
          name: "Search Harden",
        }),
      }),
    );
    expect(signUp.status).toBe(200);
    jar.updateFrom(signUp);

    const meRes = await app.request(
      new Request("http://prood.test/api/v1/me", {
        headers: { cookie: jar.toHeader() },
      }),
    );
    const me = (await meRes.json()) as MeResponse;
    const userId = me.user.id as UserId;
    const wsId = ids.next("wks");
    const now = clock.now().toISOString();

    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wsId,
        slug: "search-harden-ws",
        name: "Search Harden WS",
        createdAt: now,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wsId,
        userId,
        role: "admin",
        createdAt: now,
      });
    });

    const actor: AuditActorContext = {
      userId,
      actorType: "user",
      channel: "web",
    };
    const proj = await work.createProject(actor, wsId, {
      name: "Scoped Project",
      kind: "general",
      visibility: "workspace",
    });
    if (!proj.ok) throw new Error("expected project");

    await work.createTask(actor, proj.data.project.id, {
      title: "RootScopeToken Project Task",
    });
    await knowledge.createNote(actor, wsId, {
      projectId: proj.data.project.id,
      title: "RootScopeToken Project Note",
    });
    const rootNote = await knowledge.createNote(actor, wsId, {
      projectId: null,
      title: "RootScopeToken Workspace Note",
    });
    expect(rootNote.ok).toBe(true);
    if (!rootNote.ok) throw new Error("expected root note");

    for (const scopeVal of ["null", "workspace"]) {
      const res = await app.request(
        new Request(
          `http://prood.test/api/v1/workspaces/${wsId}/search?q=RootScopeToken&projectId=${scopeVal}`,
          { headers: { cookie: jar.toHeader() } },
        ),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as WorkspaceSearchResponse;
      expect(body.items.map((i) => i.id)).toEqual([rootNote.data.note.id]);
    }

    for (const badPath of [
      `/api/v1/workspaces/${wsId}/search?q=RootScopeToken&limit=1.5`,
      `/api/v1/workspaces/${wsId}/search?q=RootScopeToken&limit=0`,
      `/api/v1/workspaces/${wsId}/tasks/search?q=RootScopeToken&limit=1.5`,
      `/api/v1/workspaces/${wsId}/tasks/search?q=RootScopeToken&limit=0`,
    ]) {
      const badRes = await app.request(
        new Request(`http://prood.test${badPath}`, {
          headers: { cookie: jar.toHeader() },
        }),
      );
      expect(badRes.status).toBe(400);
    }
  });

  it("exposes symmetric MCP tools for notes CRUD/revisions and attachment listings with OAuth scope and visibility checks", async () => {
    const db = await createIsolatedDb();
    await enableExampleDomainSignups(db);
    const ids = createSystemIdGenerator();
    const clock = createClock();
    const storageDir = mkdtempSync(join(tmpdir(), "prood-s3h-att-"));
    cleanups.push(async () => rmSync(storageDir, { recursive: true, force: true }));
    const storage = createLocalFsAttachmentStorage({ rootDir: storageDir });

    let baseURL = "";
    const httpServer: HttpServer = createServer();
    await new Promise<void>((resolveListen) => {
      httpServer.listen(0, "127.0.0.1", () => resolveListen());
    });
    const addr = httpServer.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected TCP server address");
    }
    baseURL = `http://127.0.0.1:${addr.port}`;
    const mcpResource = `${baseURL}/mcp`;
    cleanups.push(
      () =>
        new Promise<void>((resolveClose, rejectClose) => {
          httpServer.close((err) => (err ? rejectClose(err) : resolveClose()));
        }),
    );

    const auth = createBetterAuthAdapter({
      db,
      secret: AUTH_SECRET,
      baseURL,
      trustedOrigins: [baseURL],
      mcpResource,
    });
    const knowledgeUseCases = createKnowledgeUseCases({
      uow: db.uow,
      idGenerator: ids,
      clock,
    });
    const attachmentUseCases = createAttachmentUseCases({
      uow: db.uow,
      idGenerator: ids,
      clock,
      storage,
    });
    const mcpHandler = createProodMcpServer({
      resource: mcpResource,
      tokenVerifier: auth,
      uow: db.uow,
      idGenerator: ids,
      clock,
      knowledgeUseCases,
      attachmentUseCases,
      trustedOrigins: [baseURL],
    });
    cleanups.push(async () => {
      await mcpHandler.close?.();
    });

    const app = createApp({
      clock,
      dbHealth: db,
      auth,
      uow: db.uow,
      idGenerator: ids,
      mcpAuth: auth,
      mcpHandler,
      attachmentStorage: storage,
      trustedOrigins: [baseURL],
    });
    httpServer.on("request", createNodeAppListener(app));

    // Sign up admin and seed workspace + project + task + attachment.
    const adminJar = new CookieJar();
    const signUpRes = await fetch(`${baseURL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: {
        origin: baseURL,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        email: "mcp-notes-admin@example.com",
        password: "prood-test-password-123",
        name: "MCP Notes Admin",
      }),
    });
    expect(signUpRes.status).toBe(200);
    adminJar.updateFrom(signUpRes);
    const me = (await (
      await fetch(`${baseURL}/api/v1/me`, {
        headers: { cookie: adminJar.toHeader() },
      })
    ).json()) as MeResponse;
    const adminUserId = me.user.id as UserId;

    const wsId = ids.next("wks");
    const now = clock.now().toISOString();
    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wsId,
        slug: "mcp-notes-ws",
        name: "MCP Notes WS",
        createdAt: now,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wsId,
        userId: adminUserId,
        role: "admin",
        createdAt: now,
      });
    });

    const work = createWorkUseCases({ uow: db.uow, idGenerator: ids, clock });
    const adminActor: AuditActorContext = {
      userId: adminUserId,
      actorType: "user",
      channel: "web",
    };
    const proj = await work.createProject(adminActor, wsId, {
      name: "Knowledge MCP Project",
      kind: "general",
      visibility: "workspace",
    });
    if (!proj.ok) throw new Error("expected project");
    const task = await work.createTask(adminActor, proj.data.project.id, {
      title: "Task With Attachment",
    });
    if (!task.ok) throw new Error("expected task");

    const uploadRes = await attachmentUseCases.uploadAttachment(adminActor, {
      workspaceId: wsId,
      ownerType: "task",
      ownerId: task.data.task.id,
      filename: "spec.txt",
      declaredMime: "text/plain",
      bytes: new TextEncoder().encode("hello attachment"),
    });
    expect(uploadRes.ok).toBe(true);
    if (!uploadRes.ok) throw new Error("expected attachment");

    async function acquireMcpToken(scope: string): Promise<string> {
      const asMeta = (await (
        await fetch(`${baseURL}/.well-known/oauth-authorization-server`)
      ).json()) as {
        authorization_endpoint: string;
        token_endpoint: string;
        registration_endpoint: string;
      };
      const redirectUri = "http://127.0.0.1:49999/cb";
      const clientReg = (await (
        await fetch(asMeta.registration_endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            client_name: "stage3-hardening-mcp",
            redirect_uris: [redirectUri],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
            scope,
          }),
        })
      ).json()) as { client_id: string };
      await grantTestClient(db.uow, clientReg.client_id);
      const verifier = randomBytes(32).toString("base64url");
      const challenge = createHash("sha256")
        .update(verifier)
        .digest("base64url");
      const authUrl = new URL(asMeta.authorization_endpoint);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("client_id", clientReg.client_id);
      authUrl.searchParams.set("redirect_uri", redirectUri);
      authUrl.searchParams.set("scope", scope);
      authUrl.searchParams.set("state", "st-harden");
      authUrl.searchParams.set("code_challenge", challenge);
      authUrl.searchParams.set("code_challenge_method", "S256");
      authUrl.searchParams.set("resource", mcpResource);

      const authRes = await fetch(authUrl.toString(), {
        method: "GET",
        headers: { accept: "text/html", cookie: adminJar.toHeader() },
        redirect: "manual",
      });
      adminJar.updateFrom(authRes);
      let loc1 = authRes.headers.get("location");
      if (authRes.status === 200) {
        const json = (await authRes.json()) as { url?: string };
        loc1 = json.url ?? null;
      }
      expect(loc1).toBeTruthy();
      const redirectTarget = new URL(loc1!, baseURL);
      let code = redirectTarget.searchParams.get("code");
      if (!code) {
        const consentRes = await fetch(`${baseURL}/api/auth/oauth2/consent`, {
          method: "POST",
          headers: {
            origin: baseURL,
            cookie: adminJar.toHeader(),
            "content-type": "application/json",
          },
          body: JSON.stringify({
            accept: true,
            oauth_query: redirectTarget.search.replace(/^\?/, ""),
          }),
        });
        expect(consentRes.status).toBe(200);
        adminJar.updateFrom(consentRes);
        const consentJson = (await consentRes.json()) as { url: string };
        code = new URL(consentJson.url).searchParams.get("code");
      }
      expect(code).toBeTruthy();
      const tokenRes = await fetch(asMeta.token_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code!,
          redirect_uri: redirectUri,
          client_id: clientReg.client_id,
          code_verifier: verifier,
          resource: mcpResource,
        }).toString(),
      });
      expect(tokenRes.status).toBe(200);
      const tokenJson = (await tokenRes.json()) as { access_token: string };
      return tokenJson.access_token;
    }

    const writeToken = await acquireMcpToken(
      `${MCP_READ_SCOPE} ${MCP_WRITE_SCOPE}`,
    );
    const client = new Client({ name: "prood-s3h", version: "1.0.0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(mcpResource), {
        requestInit: { headers: { authorization: `Bearer ${writeToken}` } },
      }),
    );
    cleanups.push(() => client.close());

    const listedTools = await client.listTools();
    const names = listedTools.tools.map((t) => t.name);
    for (const expectedTool of [
      "list_notes",
      "get_note",
      "create_note",
      "update_note",
      "delete_note",
      "list_note_revisions",
      "restore_note_revision",
      "list_attachments",
    ]) {
      expect(names).toContain(expectedTool);
    }

    // Create note (with idempotency replay), read, list, update, conflict, revisions, restore, delete.
    const created = parseToolSuccess<NoteResponse>(
      await client.callTool({
        name: "create_note",
        arguments: {
          workspaceId: wsId,
          projectId: proj.data.project.id,
          title: "MCP Note v1",
          idempotencyKey: "mcp-note-create-1",
        },
      }),
    );
    expect(created.contractVersion).toBe(CONTRACT_VERSION);
    expect(created.note.version).toBe(1);
    const replayed = parseToolSuccess<NoteResponse>(
      await client.callTool({
        name: "create_note",
        arguments: {
          workspaceId: wsId,
          projectId: proj.data.project.id,
          title: "MCP Note v1",
          idempotencyKey: "mcp-note-create-1",
        },
      }),
    );
    expect(replayed.note.id).toBe(created.note.id);

    const listedNotes = parseToolSuccess<ListNotesResponse>(
      await client.callTool({
        name: "list_notes",
        arguments: { workspaceId: wsId, projectId: proj.data.project.id },
      }),
    );
    expect(listedNotes.notes.map((n) => n.id)).toContain(created.note.id);

    const fetched = parseToolSuccess<NoteResponse>(
      await client.callTool({
        name: "get_note",
        arguments: { noteId: created.note.id },
      }),
    );
    expect(fetched.note.title).toBe("MCP Note v1");

    const rejectNoteVersion = async (name: string, fields: Record<string, unknown>, version: number) => {
      const verifyNote = await guardRejectedWrite(db, noteTargets);
      const args = { noteId: created.note.id, ...fields };
      const missing = await client.callTool({ name, arguments: args });
      expect(missing.isError, name).toBe(true);
      expect(readToolText(missing)).toContain("expectedVersion");
      await verifyNote();
      const stale = await client.callTool({ name, arguments: { ...args, expectedVersion: version } });
      expect(stale.isError, name).toBe(true);
      expect(JSON.parse(readToolText(stale)).error).toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
      await verifyNote();
    };
    await rejectNoteVersion("update_note", { title: "Rejected" }, fetched.note.version + 1);
    const updated = parseToolSuccess<NoteResponse>(
      await client.callTool({
        name: "update_note",
        arguments: {
          noteId: created.note.id,
          expectedVersion: 1,
          title: "MCP Note v2",
        },
      }),
    );
    expect(updated.note.version).toBe(2);

    const conflict = await client.callTool({
      name: "update_note",
      arguments: {
        noteId: created.note.id,
        expectedVersion: 1,
        title: "Stale MCP Edit",
      },
    });
    expect((conflict as { isError?: boolean }).isError).toBe(true);
    expect(readToolText(conflict)).toContain("CONFLICT");

    const revs = parseToolSuccess<ListNoteRevisionsResponse>(
      await client.callTool({
        name: "list_note_revisions",
        arguments: { noteId: created.note.id },
      }),
    );
    const rev1 = revs.revisions.find((r) => r.version === 1);
    expect(rev1).toBeTruthy();

    await rejectNoteVersion("restore_note_revision", { revisionId: rev1!.id }, fetched.note.version);
    const restored = parseToolSuccess<NoteResponse>(
      await client.callTool({
        name: "restore_note_revision",
        arguments: {
          noteId: created.note.id,
          revisionId: rev1!.id,
          expectedVersion: 2,
        },
      }),
    );
    expect(restored.note.version).toBe(3);
    expect(restored.note.title).toBe("MCP Note v1");

    const atts = parseToolSuccess<ListAttachmentsResponse>(
      await client.callTool({
        name: "list_attachments",
        arguments: { ownerType: "task", ownerId: task.data.task.id },
      }),
    );
    expect(atts.attachments).toHaveLength(1);
    expect(atts.attachments[0]?.id).toBe(uploadRes.data.attachment.id);
    expect(atts.attachments[0]?.url).toBe(
      `/api/v1/attachments/${uploadRes.data.attachment.id}`,
    );

    await rejectNoteVersion("delete_note", {}, updated.note.version);
    const deleted = parseToolSuccess<DeleteNoteResponse>(
      await client.callTool({
        name: "delete_note",
        arguments: { noteId: created.note.id, expectedVersion: 3 },
      }),
    );
    expect(typeof deleted.deletedAt).toBe("string");

    // Read-only token can call read tools (list_attachments, list_notes) but is rejected with 403 insufficient_scope on create_note.
    const readToken = await acquireMcpToken(MCP_READ_SCOPE);
    const readClient = new Client({ name: "prood-s3h-ro", version: "1.0.0" });
    await readClient.connect(
      new StreamableHTTPClientTransport(new URL(mcpResource), {
        requestInit: { headers: { authorization: `Bearer ${readToken}` } },
      }),
    );
    cleanups.push(() => readClient.close());
    const roAtts = parseToolSuccess<ListAttachmentsResponse>(
      await readClient.callTool({
        name: "list_attachments",
        arguments: { ownerType: "task", ownerId: task.data.task.id },
      }),
    );
    expect(roAtts.attachments).toHaveLength(1);

    await expect(
      readClient.callTool({
        name: "create_note",
        arguments: { idempotencyKey: "test-retry-0", workspaceId: wsId, title: "Should Fail Without Write Scope" },
      }),
    ).rejects.toThrow(/403|insufficient_scope/i);
  });
});
