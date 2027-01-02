import { readPurgePreflight } from "@prood/persistence-common";
import { fixtureWrite } from "../fixture-submission.js";
import { raceOneEvent } from "./state-race.js";
import { approvalTargets, fieldTargets, guardRejectedWrite, taskTargets } from "./rejected-write.js";
import { expectMcpPreconditions } from "./mcp-preconditions.js";
import { taskReorderPreconditions } from "@prood/domain";
import { tablesWithMarker } from "../tables-with-marker.js";
import { grantTestClient } from "../grant-mcp.js";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAttachmentGcUseCase,
  createRealtimeHub,
  createRealtimeUseCases,
  createSystemIdGenerator,
  createWorkUseCases,
} from "@prood/application";
import type {
  ApiErrorResponse,
  CreateWorkspaceResponse,
  DbDriverKind,
  HomeSummaryResponse,
  InboxItemResponse,
  InboxListResponse,
  InboxUnreadCountResponse,
  MarkAllInboxReadResponse,
  MarkInboxReadResponse,
  MyTasksResponse,
  ProjectMemberListResponse,
  UpdateProjectLeadResponse,
  WorkspaceCustomFieldResponse,
  TaskFollowerMutationResponse,
  TaskReactionMutationResponse,
  NoteResponse,
  ProjectResponse,
  TaskApprovalListResponse,
  TaskApprovalResponse,
  TaskCommentListResponse,
  TaskCommentResponse,
  TaskResponse,
  TrashListResponse,
} from "@prood/contracts";
import type { AuditActorContext, UserId, WorkspaceId, ProjectId, TaskPublicId } from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createProodMcpServer } from "@prood/integration-mcp-sdk";
import { createLocalFsAttachmentStorage } from "@prood/integration-storage";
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

const AUTH_SECRET = "prood-stage3-20-collaboration-secret-at-least-32";

function targetDriver(): DbDriverKind {
  const value = process.env.PROOD_TEST_DB;
  if (value !== "sqlite" && value !== "postgres") {
    throw new Error(
      `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(value)})`,
    );
  }
  return value;
}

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

interface Harness {
  schemaName: string | null;
  driver: DbDriverKind;
  db: KyselyBackedDatabaseClient;
  app: ReturnType<typeof createApp>;
  workUseCases: ReturnType<typeof createWorkUseCases>;
  realtimeHub: ReturnType<typeof createRealtimeHub>;
  clock: { now: () => Date; set: (iso: string) => void; advance: (ms: number) => void };
  close(): Promise<void>;
}

const activeHarnesses: Harness[] = [];
const extraTempDirs: string[] = [];
const extraSchemas: string[] = [];
const activeSseClients: SseClientHandle[] = [];

afterEach(async () => {
  for (const client of activeSseClients.splice(0)) {
    client.close();
  }
  while (activeHarnesses.length > 0) {
    await activeHarnesses.pop()!.close();
  }
  while (extraTempDirs.length > 0) {
    rmSync(extraTempDirs.pop()!, { recursive: true, force: true });
  }
  if (targetDriver() === "postgres" && process.env.DATABASE_URL) {
    while (extraSchemas.length > 0) {
      await dropPostgresSchema(process.env.DATABASE_URL, extraSchemas.pop()!);
    }
  }
});

async function createHarness(): Promise<Harness> {
  const driver = targetDriver();
  let currentNow = new Date("2026-12-02T09:00:00.000Z");
  const clock = {
    now: () => new Date(currentNow.getTime()),
    set: (iso: string) => {
      currentNow = new Date(iso);
    },
    advance: (ms: number) => {
      currentNow = new Date(currentNow.getTime() + ms);
    },
  };

  let db: KyselyBackedDatabaseClient;
  let tempDir: string | null = null;
  let schemaName: string | null = null;

  if (driver === "sqlite") {
    tempDir = mkdtempSync(join(tmpdir(), "prood-20-sqlite-"));
    db = createSqliteDatabase({ filePath: join(tempDir, "prood.sqlite") });
  } else {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required for PROOD_TEST_DB=postgres");
    }
    schemaName = `prood_20_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    await createPostgresSchema(databaseUrl, schemaName);
    db = createPostgresDatabase({ connectionString: databaseUrl, schema: schemaName });
  }

  await db.migrate();
  await db.uow.run(async (repos) => {
    await repos.instanceSettings.update({
      signupMode: "allowed_domains",
      allowedDomains: ["example.com"],
      updatedAt: clock.now().toISOString(),
    });
  });

  const idGenerator = createSystemIdGenerator();
  const auth = createBetterAuthAdapter({
    db,
    baseURL: "http://prood.test",
    secret: AUTH_SECRET,
    trustedOrigins: ["http://prood.test"],
  });
  const realtimeHub = createRealtimeHub();
  const workUseCases = createWorkUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
  });
  const app = createApp({
    clock,
    dbHealth: { driver, ping: () => db.ping() },
    uow: db.uow,
    idGenerator,
    auth,
    trustedOrigins: ["http://prood.test"],
    realtimeHub,
    realtime: { pollIntervalMs: 40, heartbeatIntervalMs: 15_000 },
  });

  const harness: Harness = {
    schemaName,
    driver,
    db,
    app,
    workUseCases,
    realtimeHub,
    clock,
    async close() {
      await db.close();
      if (tempDir) rmSync(tempDir, { recursive: true, force: true });
      if (schemaName && process.env.DATABASE_URL) {
        await dropPostgresSchema(process.env.DATABASE_URL, schemaName);
      }
    },
  };
  activeHarnesses.push(harness);
  return harness;
}

async function signUpUser(
  app: ReturnType<typeof createApp>,
  email: string,
  name: string,
): Promise<{ jar: CookieJar; userId: UserId }> {
  const jar = new CookieJar();
  const res = await app.request("http://prood.test/api/auth/sign-up/email", {
    method: "POST",
    headers: { origin: "http://prood.test", "content-type": "application/json" },
    body: JSON.stringify({ email, password: "Password123!", name }),
  });
  expect(res.status).toBe(200);
  jar.updateFrom(res);
  const me = await app.request("http://prood.test/api/v1/me", {
    headers: { cookie: jar.toHeader() },
  });
  expect(me.status).toBe(200);
  const body = (await me.json()) as { user: { id: UserId } };
  return { jar, userId: body.user.id };
}

interface ApiCallResult<T> {
  status: number;
  data: T;
  raw: string;
}

async function api<T>(
  h: Harness,
  jar: CookieJar | null,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<ApiCallResult<T>> {
  const hasJson = body !== undefined;
  const res = await h.app.request(`http://prood.test${path}`, fixtureWrite(path, {
    method,
    headers: {
      origin: "http://prood.test",
      ...(jar ? { cookie: jar.toHeader() } : {}),
      ...(hasJson ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(hasJson ? { body: JSON.stringify(body) } : {}),
  }));
  const raw = await res.text();
  return {
    status: res.status,
    raw,
    data: (raw ? JSON.parse(raw) : null) as T,
  };
}

async function createWorkspace(
  h: Harness,
  jar: CookieJar,
  name: string,
  timezone = "UTC",
): Promise<WorkspaceId> {
  const res = await api<CreateWorkspaceResponse>(h, jar, "POST", "/api/v1/workspaces", {
    name,
    timezone,
  });
  expect(res.status).toBe(201);
  return res.data.workspace.id;
}

async function createProject(
  h: Harness,
  jar: CookieJar,
  workspaceId: string,
  name: string,
  visibility: "workspace" | "private" = "workspace",
): Promise<string> {
  const res = await api<ProjectResponse>(
    h,
    jar,
    "POST",
    `/api/v1/workspaces/${workspaceId}/projects`,
    { name, visibility, kind: "general" },
  );
  expect(res.status).toBe(201);
  return res.data.project.id;
}

async function addWorkspaceMember(
  h: Harness,
  workspaceId: string,
  userId: UserId,
  role: "admin" | "member" | "viewer" = "member",
): Promise<void> {
  await h.db.uow.run(async (repos) => {
    await repos.memberships.create({
      id: createSystemIdGenerator().next("mbr"),
      workspaceId: workspaceId as never,
      userId,
      role,
      createdAt: h.clock.now().toISOString(),
    });
  });
}

async function addProjectMember(
  h: Harness,
  projectId: string,
  userId: UserId,
  role: "admin" | "member" | "viewer" = "member",
): Promise<void> {
  await h.db.uow.run(async (repos) => {
    await repos.projects.upsertMembership({
      id: createSystemIdGenerator().next("mbr"),
      projectId: projectId as never,
      userId,
      role,
      createdAt: h.clock.now().toISOString(),
    });
  });
}

async function createTask(
  h: Harness,
  jar: CookieJar,
  projectId: string,
  body: Record<string, unknown>,
): Promise<TaskResponse["task"]> {
  const res = await api<TaskResponse>(
    h,
    jar,
    "POST",
    `/api/v1/projects/${projectId}/tasks`,
    body,
  );
  expect(res.status).toBe(201);
  return res.data.task;
}

async function createNote(
  h: Harness,
  jar: CookieJar,
  workspaceId: string,
  body: Record<string, unknown> = {},
): Promise<NoteResponse["note"]> {
  const res = await api<NoteResponse>(
    h,
    jar,
    "POST",
    `/api/v1/workspaces/${workspaceId}/notes`,
    body,
  );
  expect(res.status).toBe(201);
  return res.data.note;
}

const commentTargets = [...taskTargets, "task_comments", "task_comment_reactions"] as const;

async function deleteTask(h: Harness, jar: CookieJar, taskId: string): Promise<void> {
  const current = await api<TaskResponse>(h, jar, "GET", `/api/v1/tasks/${taskId}`);
  expect(current.status).toBe(200);
  const res = await api(h, jar, "DELETE", `/api/v1/tasks/${taskId}?expectedVersion=${current.data.task.version}`);
  expect(res.status).toBe(200);
}

async function deleteNote(h: Harness, jar: CookieJar, noteId: string): Promise<void> {
  const path = `/api/v1/notes/${noteId}`;
  const read = await api<{ note: { version: number } }>(h, jar, "GET", path);
  const res = await api(h, jar, "DELETE", path, { expectedVersion: read.data.note.version });
  expect(res.status).toBe(200);
}

interface ParsedSseFrame {
  id: string | null;
  event: string;
  data: unknown;
}

interface SseClientHandle {
  frames: ParsedSseFrame[];
  waitForFrame(
    predicate: (frame: ParsedSseFrame) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<ParsedSseFrame>;
  close(): void;
}

async function connectSse(
  h: Harness,
  jar: CookieJar,
  workspaceId: string,
): Promise<SseClientHandle> {
  const controller = new AbortController();
  const res = await h.app.request(
    `http://prood.test/api/v1/workspaces/${workspaceId}/events`,
    {
      method: "GET",
      headers: {
        accept: "text/event-stream",
        cookie: jar.toHeader(),
      },
      signal: controller.signal,
    },
  );
  expect(res.status).toBe(200);
  expect(res.body).toBeTruthy();

  const frames: ParsedSseFrame[] = [];
  let closed = false;
  const waiters: Array<() => void> = [];
  const notify = () => {
    for (const waiter of waiters.splice(0)) waiter();
  };
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  void (async () => {
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index: number;
        while ((index = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          if (!block.trim() || block.startsWith(":")) continue;
          let id: string | null = null;
          let event = "message";
          const dataLines: string[] = [];
          for (const line of block.split("\n")) {
            if (line.startsWith(":")) continue;
            const colon = line.indexOf(":");
            const field = colon === -1 ? line : line.slice(0, colon);
            const rawValue = colon === -1 ? "" : line.slice(colon + 1);
            const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
            if (field === "id") id = value;
            else if (field === "event") event = value;
            else if (field === "data") dataLines.push(value);
          }
          if (dataLines.length > 0) {
            const rawData = dataLines.join("\n");
            let parsed: unknown = rawData;
            try {
              parsed = JSON.parse(rawData);
            } catch {
              // Keep raw non-JSON frames.
            }
            frames.push({ id, event, data: parsed });
            notify();
          }
        }
      }
    } catch {
      // Expected when the subscription is aborted.
    } finally {
      closed = true;
      notify();
    }
  })();

  const handle: SseClientHandle = {
    frames,
    async waitForFrame(predicate, label, timeoutMs = 8000) {
      const existing = frames.find(predicate);
      if (existing) return existing;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = frames.find(predicate);
        if (hit) return hit;
        if (closed) throw new Error(`SSE closed before frame: ${label}`);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 40);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      throw new Error(`Timed out waiting for SSE frame: ${label}`);
    },
    close() {
      controller.abort();
      closed = true;
      notify();
    },
  };
  activeSseClients.push(handle);
  return handle;
}

function expectNoForbiddenBudgetFields(raw: string): void {
  expect(raw).not.toMatch(/portfolio/i);
  expect(raw).not.toMatch(/investment/i);
  expect(raw).not.toMatch(/budget/i);
}

describe(`Stage 3 PR 20 Collaboration Workbench contracts (${process.env.PROOD_TEST_DB ?? "unset"})`, () => {
  it("requires the displayed lead revision and library field version for project administration", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "lead143@example.com", "Admin");
    await h.db.uow.run(repos => repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString()));
    const ws = await createWorkspace(h, admin.jar, "Lead WS");
    const project = await createProject(h, admin.jar, ws, "Lead project");
    const base = "/api/v1/projects/" + project;
    const members = async () => (await api<ProjectMemberListResponse>(h, admin.jar, "GET", base + "/members")).data;
    const original = await members();
    const leadId = original.leadId === admin.userId ? null : admin.userId;
    const setLead = (expectedRevision?: number, next = leadId) => api<UpdateProjectLeadResponse>(
      h, admin.jar, "PATCH", base + "/lead", { leadId: next, expectedRevision });
    const verifyMissingLead = await guardRejectedWrite(h.db, ["project_planning", "projects", "project_memberships"]);
    expect((await setLead()).status).toBe(400);
    await verifyMissingLead();
    const changed = await setLead(original.leadRevision);
    expect(changed.status).toBe(200);
    expect(changed.data).toMatchObject({ leadId, leadRevision: original.leadRevision! + 1 });
    const verifyStaleLead = await guardRejectedWrite(h.db, ["project_planning", "projects", "project_memberships"]);
    expect((await setLead(original.leadRevision, original.leadId ?? null)).status).toBe(409);
    await verifyStaleLead();
    expect(await members()).toMatchObject({ leadId, leadRevision: changed.data.leadRevision });

    const fields = `/api/v1/workspaces/${ws}/custom-fields`;
    const created = await api<WorkspaceCustomFieldResponse>(h, admin.jar, "POST", fields,
      { name: "Cost", fieldType: "number" });
    expect(created.status).toBe(201);
    const field = created.data.field;
    const path = fields + "/" + field.id;
    const rename = (expectedVersion?: number) => api<ApiErrorResponse>(h, admin.jar, "PATCH", path,
      { name: "Rejected", expectedVersion });
    const verifyMissingField = await guardRejectedWrite(h.db, fieldTargets);
    expect((await rename()).status).toBe(400);
    await verifyMissingField();
    const edited = await api<WorkspaceCustomFieldResponse>(h, admin.jar, "PATCH", path,
      { name: "Budget", expectedVersion: field.version });
    expect(edited.status).toBe(200);
    const verifyWorkspaceField = await guardRejectedWrite(h.db, fieldTargets);
    const staleEdit = await rename(field.version);
    expect(staleEdit.status).toBe(409);
    await verifyWorkspaceField();
    expect(staleEdit.data.error).toMatchObject({ code: "VERSION_CONFLICT", currentVersion: edited.data.field.version });
    const remove = (query: string) => api<WorkspaceCustomFieldResponse>(h, admin.jar, "DELETE", path + query);
    expect((await remove("")).status).toBe(400);
    await verifyWorkspaceField();
    expect((await remove("?expectedVersion=" + field.version)).status).toBe(409);
    await verifyWorkspaceField();
    const removed = await remove("?expectedVersion=" + edited.data.field.version);
    expect(removed.status).toBe(200);
    expect(removed.data.field).toMatchObject({ id: field.id, name: "Budget", deletedAt: expect.any(String) });
  });

  it("keeps task follower and reaction removals scoped to the target user", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "follow143@example.com", "Admin");
    const member = await signUpUser(h.app, "member143@example.com", "Member");
    await h.db.uow.run(repos => repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString()));
    const ws = await createWorkspace(h, admin.jar, "Followers WS");
    await addWorkspaceMember(h, ws, member.userId, "member");
    const project = await createProject(h, admin.jar, ws, "Followers project");
    const task = await createTask(h, admin.jar, project, { title: "Follow" });
    const base = "/api/v1/tasks/" + task.id;
    const followers = base + "/followers";
    const self = (following: boolean) => api<TaskFollowerMutationResponse>(
      h, member.jar, "PUT", followers + "/me", { following });
    for (const following of [true, false]) {
      const pair = await raceOneEvent(h.db, "task.followers.updated", () => self(following));
      for (const result of pair) expect(result).toMatchObject({ status: 200, data: { isFollowing: following } });
    }
    const [added, repeated] = await raceOneEvent(h.db, "task.followers.updated", () =>
      api<TaskFollowerMutationResponse>(h, admin.jar, "POST", followers, { userId: member.userId }));
    expect([added.status, repeated.status]).toEqual([200, 200]);
    expect(added.data.followers.filter(f => f.userId === member.userId)).toHaveLength(1);
    const listed = await api<{ followers: { userId: string }[] }>(h, admin.jar, "GET", followers);
    expect(listed.status).toBe(200);
    expect(listed.data.followers.filter(f => f.userId === member.userId)).toHaveLength(1);
    const [removed, duplicate] = await raceOneEvent(h.db, "task.followers.updated", () =>
      api<TaskFollowerMutationResponse>(h, admin.jar, "DELETE", followers + "/" + member.userId));
    expect([removed.status, duplicate.status]).toEqual([200, 200]);
    expect(removed.data.followers.map(f => f.userId).sort()).toEqual(
      added.data.followers.filter(f => f.userId !== member.userId).map(f => f.userId).sort());
    for (const jar of [admin.jar, member.jar]) {
      const reactions = await raceOneEvent(h.db, "task.reaction.updated", () =>
        api<TaskReactionMutationResponse>(h, jar, "POST", base + "/reactions", { emoji: "rocket" }));
      for (const result of reactions) expect(result).toMatchObject({ status: 200, data: { reacted: true } });
    }
    const [undo, again] = await raceOneEvent(h.db, "task.reaction.updated", () =>
      api<TaskReactionMutationResponse>(h, member.jar, "DELETE", base + "/reactions/rocket"));
    expect([undo.status, again.status]).toEqual([200, 200]);
    const actions = (await h.db.uow.run(r => r.outbox.listAll())).filter(e => e.targetId === task.id);
    for (const [actorUserId, reactionCount] of [[admin.userId, 1], [member.userId, 2]] as const) {
      const byActor = actions.filter(e => e.actorUserId === actorUserId && e.outcome === "succeeded");
      expect(byActor.filter(e => e.eventType === "task.followers.updated")).toHaveLength(2);
      expect(byActor.filter(e => e.eventType === "task.reaction.updated")).toHaveLength(reactionCount);
    }
    expect(undo.data).toMatchObject({ reacted: false, reactions: [{ emoji: "rocket", count: 1, reactedByMe: false }] });
  });

  it("handles comment CRUD/idempotency/versioning/RBAC and mention inbox scoping", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "admin20@example.com", "Admin 20");
    const member = await signUpUser(h.app, "member20@example.com", "Member 20");
    const viewer = await signUpUser(h.app, "viewer20@example.com", "Viewer 20");
    const outsider = await signUpUser(h.app, "outsider20@example.com", "Outsider 20");
    const pmember = await signUpUser(h.app, "pmember20@example.com", "Private Member 20");
    const stranger = await signUpUser(h.app, "stranger20@example.com", "Stranger 20");
    await h.db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString());
    });

    const ws1 = await createWorkspace(h, admin.jar, "Collab WS 1", "Asia/Tokyo");
    const ws2 = await createWorkspace(h, admin.jar, "Collab WS 2", "UTC");
    await addWorkspaceMember(h, ws1, member.userId, "member");
    await addWorkspaceMember(h, ws1, viewer.userId, "viewer");
    await addWorkspaceMember(h, ws1, outsider.userId, "member");
    await addWorkspaceMember(h, ws1, pmember.userId, "member");

    const publicProject = await createProject(h, admin.jar, ws1, "Public Project");
    const privateProject = await createProject(h, admin.jar, ws1, "Private Project", "private");
    await addProjectMember(h, privateProject, pmember.userId, "member");
    const ws2Project = await createProject(h, admin.jar, ws2, "Foreign Project");

    const publicTask = await createTask(h, admin.jar, publicProject, { title: "Public Task" });
    const privateTask = await createTask(h, admin.jar, privateProject, {
      title: "CLASSIFIED_COLLAB_TASK",
    });
    const foreignTask = await createTask(h, admin.jar, ws2Project, { title: "Foreign Task" });

    // Create + list comments, with mention resolution limited to project readers.
    const createRes = await api<TaskCommentResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${publicTask.id}/comments`,
      {
        body: "Hello @member20@example.com and @viewer20@example.com, plus @outsider20 and @pmember20@example.com.",
      },
    );
    expect(createRes.status).toBe(201);
    const comment = createRes.data.comment;
    expect(comment.body).toContain("@member20@example.com");
    expect(new Set(comment.mentionedUserIds)).toEqual(
      new Set([member.userId, viewer.userId, outsider.userId, pmember.userId]),
    );
    expect(comment.version).toBe(1);

    const listRes = await api<TaskCommentListResponse>(
      h,
      viewer.jar,
      "GET",
      `/api/v1/tasks/${publicTask.id}/comments`,
    );
    expect(listRes.status).toBe(200);
    expect(listRes.data.comments).toHaveLength(1);
    expect(listRes.data.comments[0]!.id).toBe(comment.id);

    // Viewer can read but never write comments.
    const verifyCommentCreate = await guardRejectedWrite(h.db, [...taskTargets, "task_comments", "task_comment_reactions"], {
      workspace_id: ws1, event_type: "task.comment.create.denied", channel: "web",
      actor_user_id: viewer.userId, target_id: publicTask.id, reason_code: "FORBIDDEN",
    });
    const viewerCreate = await api<ApiErrorResponse>(
      h,
      viewer.jar,
      "POST",
      `/api/v1/tasks/${publicTask.id}/comments`,
      { body: "viewer comment" },
    );
    expect(viewerCreate.status).toBe(403);
    await verifyCommentCreate();
    expect(viewerCreate.data.error.code).toBe("FORBIDDEN");

    // Non-members and foreign-workspace task refs are indistinguishable from missing.
    const outsiderCreate = await api<ApiErrorResponse>(
      h,
      stranger.jar,
      "POST",
      `/api/v1/tasks/${publicTask.id}/comments`,
      { body: "stranger comment" },
    );
    expect(outsiderCreate.status).toBe(404);
    const crossWorkspaceRead = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/tasks/${foreignTask.id}/comments?workspaceId=${ws1}`,
    );
    expect(crossWorkspaceRead.status).toBe(404);

    // A workspace member without private project access gets 404 on the private task.
    const memberPrivateRead = await api<ApiErrorResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/tasks/${privateTask.id}/comments`,
    );
    expect(memberPrivateRead.status).toBe(404);
    for (const route of ["activity", "timeline", "approvals"]) {
      expect((await api(h, member.jar, "GET", `/api/v1/tasks/${privateTask.id}/${route}`)).status).toBe(404);
    }
    expect(memberPrivateRead.raw).not.toContain("CLASSIFIED_COLLAB_TASK");

    // Private mentions only resolve for explicit private-project members.
    const privateCommentRes = await api<TaskCommentResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${privateTask.id}/comments`,
      {
        body: "Secret review for @pmember20@example.com, @member20@example.com and @viewer20@example.com",
      },
    );
    expect(privateCommentRes.status).toBe(201);
    expect(privateCommentRes.data.comment.mentionedUserIds).toEqual([pmember.userId]);

    const pmemberInbox = await api<InboxListResponse>(
      h,
      pmember.jar,
      "GET",
      `/api/v1/workspaces/${ws1}/inbox`,
    );
    expect(pmemberInbox.status).toBe(200);
    expect(pmemberInbox.data.items.map((item) => item.taskId)).toContain(privateTask.id);

    for (const jar of [member.jar, viewer.jar, outsider.jar]) {
      const inbox = await api<InboxListResponse>(
        h,
        jar,
        "GET",
        `/api/v1/workspaces/${ws1}/inbox`,
      );
      expect(inbox.status).toBe(200);
      expect(inbox.raw).not.toContain("CLASSIFIED_COLLAB_TASK");
      expect(
        inbox.data.items.filter((item) => item.taskId === privateTask.id),
      ).toHaveLength(0);
    }

    // Idempotent replay -> 200 idempotentReplay true; same key/different payload -> 409.
    const idemBody = { body: "Idempotent comment body" };
    const idem1 = await api<TaskCommentResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${publicTask.id}/comments`,
      idemBody,
      { "Idempotency-Key": "comment-idem-1" },
    );
    expect(idem1.status).toBe(201);
    expect(idem1.data.idempotentReplay).toBe(false);
    const idem2 = await api<TaskCommentResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${publicTask.id}/comments`,
      idemBody,
      { "Idempotency-Key": "comment-idem-1" },
    );
    expect(idem2.status).toBe(200);
    expect(idem2.data.idempotentReplay).toBe(true);
    expect(idem2.data.comment.id).toBe(idem1.data.comment.id);
    const idemConflict = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${publicTask.id}/comments`,
      { body: "Different body" },
      { "Idempotency-Key": "comment-idem-1" },
    );
    expect(idemConflict.status).toBe(409);
    expect(idemConflict.data.error.code).toBe("CONFLICT");

    // Optimistic edit: stale expectedVersion -> 409 VERSION_CONFLICT.
    const edit = await api<TaskCommentResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/tasks/${publicTask.id}/comments/${comment.id}`,
      { body: "Edited body @member20@example.com", expectedVersion: 1 },
    );
    expect(edit.status).toBe(200);
    expect(edit.data.comment.version).toBe(2);
    expect(edit.data.comment.body).toBe("Edited body @member20@example.com");
    const verifyComment = await guardRejectedWrite(h.db, commentTargets);
    const missingEdit = await api<ApiErrorResponse>(h, admin.jar, "PATCH",
      `/api/v1/tasks/${publicTask.id}/comments/${comment.id}`, { body: "Missing version" });
    expect(missingEdit.status).toBe(400);
    await verifyComment();
    const staleEdit = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/tasks/${publicTask.id}/comments/${comment.id}`,
      { body: "Stale body", expectedVersion: 1 },
    );
    expect(staleEdit.status).toBe(409);
    expect(staleEdit.data.error.code).toBe("VERSION_CONFLICT");
    await verifyComment();

    // Non-author non-admin cannot edit/delete another user's comment.
    const memberComment = await api<TaskCommentResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/tasks/${publicTask.id}/comments`,
      { body: "Member comment" },
    );
    expect(memberComment.status).toBe(201);
    const memberCommentId = memberComment.data.comment.id;
    const verifyCommentUpdate = await guardRejectedWrite(h.db, [...taskTargets, "task_comments", "task_comment_reactions"], {
      workspace_id: ws1, event_type: "task.comment.update.denied", channel: "web",
      actor_user_id: outsider.userId, target_id: publicTask.id, reason_code: "FORBIDDEN",
    });
    const outsideEdit = await api<ApiErrorResponse>(
      h,
      outsider.jar,
      "PATCH",
      `/api/v1/tasks/${publicTask.id}/comments/${memberCommentId}`,
      { body: "Hijacked", expectedVersion: 1 },
    );
    expect(outsideEdit.status).toBe(403);
    await verifyCommentUpdate();
    const verifyCommentDelete = await guardRejectedWrite(h.db, [...taskTargets, "task_comments", "task_comment_reactions"], {
      workspace_id: ws1, event_type: "task.comment.delete.denied", channel: "web",
      actor_user_id: outsider.userId, target_id: publicTask.id, reason_code: "FORBIDDEN",
    });
    const outsideDelete = await api<ApiErrorResponse>(
      h,
      outsider.jar,
      "DELETE",
      `/api/v1/tasks/${publicTask.id}/comments/${memberCommentId}`,
    );
    expect(outsideDelete.status).toBe(403);
    await verifyCommentDelete();
    expect((await api(h, member.jar, "GET",
      `/api/v1/tasks/${privateTask.id}/timeline/submissions/sub_never_seen`)).status).toBe(404);
    const verifyPriority = await guardRejectedWrite(h.db, [...taskTargets, "user_task_priorities"], {
      workspace_id: ws1, event_type: "task.priority.denied", channel: "web",
      actor_user_id: member.userId, target_id: privateTask.id, reason_code: "FORBIDDEN",
    });
    expect((await api(h, member.jar, "PUT",
      `/api/v1/workspaces/${ws1}/my-tasks/${privateTask.id}/priority`,
      { priority: "high", expectedPriority: null })).status).toBe(404);
    await verifyPriority();
    const auditRows = await h.db.uow.run(repos => repos.outbox.listByWorkspace(ws1));
    for (const [eventType, actorUserId, targetId] of [
      ["task.comment.create.denied", viewer.userId, publicTask.id],
      ["task.comment.read.denied", member.userId, privateTask.id],
      ["task.activity.read.denied", member.userId, privateTask.id],
      ["task.approval.read.denied", member.userId, privateTask.id],
      ["task.timeline.read.denied", member.userId, privateTask.id],
      ["task.comment.update.denied", outsider.userId, publicTask.id],
      ["task.comment.delete.denied", outsider.userId, publicTask.id],
      ["task.timeline.submission.read.denied", member.userId, privateTask.id],
      ["task.priority.denied", member.userId, privateTask.id],
    ] as const) {
      expect(auditRows.filter(e => e.eventType === eventType && e.actorUserId === actorUserId &&
        e.targetId === targetId), eventType).toEqual([expect.objectContaining({
          outcome: "denied", reasonCode: "FORBIDDEN",
        })]);
    }

    const deletePath = `/api/v1/tasks/${publicTask.id}/comments/${memberCommentId}`;
    const verifyBeforeDelete = await guardRejectedWrite(h.db, commentTargets);
    const missingDelete = await api<ApiErrorResponse>(h, member.jar, "DELETE", deletePath);
    expect(missingDelete.status).toBe(400);
    expect(missingDelete.data.error.code).toBe("VALIDATION_ERROR");
    await verifyBeforeDelete();
    const staleDelete = await api<ApiErrorResponse>(h, member.jar, "DELETE", deletePath, {
      expectedVersion: memberComment.data.comment.version + 1,
    });
    expect(staleDelete.status).toBe(409);
    expect(staleDelete.data.error.code).toBe("VERSION_CONFLICT");
    await verifyBeforeDelete();

    const del = await api<TaskCommentResponse>(h, member.jar, "DELETE", deletePath, {
      expectedVersion: memberComment.data.comment.version,
    });
    expect(del.status).toBe(200);
    expect(del.data.comment.deletedAt).not.toBeNull();
    const commentEvents = await h.db.uow.run(r => r.outbox.listAll());
    for (const [eventType, targetId, actorUserId] of [
      ["task.comment.created", idem1.data.comment.id, admin.userId],
      ["task.comment.updated", comment.id, admin.userId],
      ["task.comment.deleted", memberCommentId, member.userId],
    ] as const) {
      expect(commentEvents.filter(e => e.eventType === eventType && e.targetId === targetId), eventType)
        .toEqual([expect.objectContaining({ actorUserId, outcome: "succeeded" })]);
    }
    const afterDelete = await api<TaskCommentListResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/tasks/${publicTask.id}/comments`,
    );
    expect(afterDelete.data.comments.map((item) => item.id)).not.toContain(
      memberCommentId,
    );
    const deleteAgain = await api<ApiErrorResponse>(
      h,
      member.jar,
      "DELETE",
      `/api/v1/tasks/${publicTask.id}/comments/${memberCommentId}`,
    );
    expect(deleteAgain.status).toBe(404);

    // Inbox ownership, read management, and cross-user 404 isolation.
    const memberInbox = await api<InboxListResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/workspaces/${ws1}/inbox`,
    );
    expect(memberInbox.status).toBe(200);
    expect(memberInbox.data.unreadCount).toBeGreaterThan(0);
    const mentionItem = memberInbox.data.items.find(
      (item) => item.kind === "mention" && item.taskId === publicTask.id,
    );
    expect(mentionItem).toBeTruthy();

    const detail = await api<InboxItemResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/workspaces/${ws1}/inbox/${mentionItem!.id}`,
    );
    expect(detail.status).toBe(200);
    expect(detail.data.item.recipientUserId).toBe(member.userId);

    const otherDetail = await api<ApiErrorResponse>(
      h,
      outsider.jar,
      "GET",
      `/api/v1/workspaces/${ws1}/inbox/${mentionItem!.id}`,
    );
    expect(otherDetail.status).toBe(404);
    const otherRead = await api<ApiErrorResponse>(
      h,
      outsider.jar,
      "POST",
      `/api/v1/workspaces/${ws1}/inbox/${mentionItem!.id}/read`,
    );
    expect(otherRead.status).toBe(404);

    const read = await api<MarkInboxReadResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/workspaces/${ws1}/inbox/${mentionItem!.id}/read`,
    );
    expect(read.status).toBe(200);
    expect(read.data.item.readAt).not.toBeNull();
    const readAgain = await api<MarkInboxReadResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/workspaces/${ws1}/inbox/${mentionItem!.id}/read`,
    );
    expect(readAgain.status).toBe(200);
    expect(readAgain.data.unreadCount).toBe(read.data.unreadCount);

    const readAll = await api<MarkAllInboxReadResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/workspaces/${ws1}/inbox/read-all`,
    );
    expect(readAll.status).toBe(200);
    expect(readAll.data.unreadCount).toBe(0);

    // SSE: inbox.created/inbox.updated are delivered only to the recipient.
    const memberSse = await connectSse(h, member.jar, ws1);
    const outsiderSse = await connectSse(h, outsider.jar, ws1);
    await memberSse.waitForFrame(
      (frame) => (frame.data as { type?: string }).type === "ready",
      "member ready",
    );
    await outsiderSse.waitForFrame(
      (frame) => (frame.data as { type?: string }).type === "ready",
      "outsider ready",
    );

    const sseComment = await api<TaskCommentResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${publicTask.id}/comments`,
      { body: "SSE ping @member20@example.com" },
    );
    expect(sseComment.status).toBe(201);

    const memberCreated = await memberSse.waitForFrame(
      (frame) => {
        const data = frame.data as { eventType?: string; recipientUserId?: string };
        return (
          data.eventType === "inbox.created" &&
          data.recipientUserId === member.userId
        );
      },
      "member inbox.created",
    );
    expect((memberCreated.data as { eventType: string }).eventType).toBe(
      "inbox.created",
    );

    const newInboxItem = await api<InboxListResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/workspaces/${ws1}/inbox`,
    );
    const unreadItem = newInboxItem.data.items.find((item) => item.readAt === null);
    expect(unreadItem).toBeTruthy();
    const markRead = await api<MarkInboxReadResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/workspaces/${ws1}/inbox/${unreadItem!.id}/read`,
    );
    expect(markRead.status).toBe(200);
    const inboxEvents = await h.db.uow.run(r => r.outbox.listAll());
    for (const eventType of ["inbox.created", "inbox.updated"]) {
      expect(inboxEvents.filter(e => e.eventType === eventType && e.targetId === unreadItem!.id), eventType)
        .toEqual([expect.objectContaining({ outcome: "succeeded" })]);
    }

    const memberUpdated = await memberSse.waitForFrame(
      (frame) => {
        const data = frame.data as { eventType?: string; recipientUserId?: string };
        return (
          data.eventType === "inbox.updated" &&
          data.recipientUserId === member.userId
        );
      },
      "member inbox.updated",
    );
    expect((memberUpdated.data as { eventType: string }).eventType).toBe(
      "inbox.updated",
    );
    const archive = await api<MarkInboxReadResponse>(
      h, member.jar, "POST", `/api/v1/workspaces/${ws1}/inbox/${unreadItem!.id}/archive`,
    );
    expect(archive.status).toBe(200);
    await memberSse.waitForFrame((frame) => {
      const event = frame.data as { eventType?: string; inboxItemId?: string };
      return frame !== memberUpdated && event.eventType === "inbox.updated" &&
        event.inboxItemId === unreadItem!.id;
    }, "recipient receives archive update");

    // Ensure the outsider received no private inbox frames.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const leaked = outsiderSse.frames.filter((frame) => {
      const data = frame.data as { eventType?: string; recipientUserId?: string };
      return (
        (data.eventType === "inbox.created" || data.eventType === "inbox.updated") &&
        (data.recipientUserId === member.userId || data.recipientUserId === pmember.userId)
      );
    });
    expect(leaked).toEqual([]);
  });

  it("requires the displayed task version before deleting a subtree and emits one success", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "delete143@example.com", "Task owner");
    await h.db.uow.run(repos => repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString()));
    const ws = await createWorkspace(h, admin.jar, "Delete WS");
    const project = await createProject(h, admin.jar, ws, "Delete Project");
    const task = await createTask(h, admin.jar, project, { title: "Before" });
    await createTask(h, admin.jar, project, { title: "Child", parentTaskId: task.id });
    const path = `/api/v1/tasks/${task.id}`;
    const edit = await api<TaskResponse>(h, admin.jar, "PATCH", path, {
      title: "After", expectedVersion: task.version,
    });
    expect(edit.status).toBe(200);
    const state = async () => ({
      tasks: await h.db.kysely.selectFrom("tasks").selectAll().orderBy("id").execute(),
      events: await h.db.kysely.selectFrom("outbox_events").select("event_id")
        .where("outcome", "=", "succeeded").orderBy("event_id").execute(),
    });
    const before = await state();
    const verifySubtree = await guardRejectedWrite(h.db, taskTargets);
    const remove = (query: string) => api<ApiErrorResponse>(h, admin.jar, "DELETE", path + query);
    for (const suffix of ["", "?expectedVersion=0", "?expectedVersion=9007199254740992"]) {
      const missing = await remove(suffix);
      expect(missing.status).toBe(400);
      expect(missing.data.error.code).toBe("VALIDATION_ERROR");
      await verifySubtree();
    }
    const stale = await remove("?expectedVersion=" + task.version);
    expect(stale.status).toBe(409);
    expect(stale.data.error.code).toBe("VERSION_CONFLICT");
    expect(await state()).toEqual(before);
    await verifySubtree();
    const query = "?expectedVersion=" + edit.data.task.version;
    const results = await Promise.all([remove(query), remove(query)]);
    expect(results.map(r => r.status).sort()).toEqual([200, 404]);
    const deleted = await h.db.kysely.selectFrom("outbox_events").select("event_id")
      .where("event_type", "=", "task.deleted").where("target_id", "=", task.id).execute();
    expect(deleted).toHaveLength(1);
    expect((await state()).tasks.filter(t => t.deleted_at !== null)).toHaveLength(2);
  });

  it("enforces normal-task approval lifecycle and exactly one winner under concurrent decisions", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "admin20a@example.com", "Admin 20A");
    const member = await signUpUser(h.app, "member20a@example.com", "Member 20A");
    const viewer = await signUpUser(h.app, "viewer20a@example.com", "Viewer 20A");
    const stranger = await signUpUser(h.app, "stranger20a@example.com", "Stranger 20A");
    await h.db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString());
    });
    const ws = await createWorkspace(h, admin.jar, "Approval WS");
    await addWorkspaceMember(h, ws, member.userId, "member");
    await addWorkspaceMember(h, ws, viewer.userId, "viewer");
    const project = await createProject(h, admin.jar, ws, "Approval Project");
    const task = await createTask(h, admin.jar, project, { title: "Needs Approval" });

    const approvalAudit = async (action: string, actor: UserId) =>
      h.db.kysely.selectFrom("outbox_events")
        .select(["target_id", "reason_code", "payload_json", "action"])
        .where("event_type", "=", "task.approval." + action + ".denied")
        .where("actor_user_id", "=", actor).where("outcome", "=", "denied").execute();
    const snapshot = async () => ({
      task: await h.db.kysely.selectFrom("tasks").select(["version", "title"]).where("id", "=", task.id).execute(),
      approvals: await h.db.kysely.selectFrom("task_approvals").select(["id", "version", "status"]).orderBy("id").execute(),
      events: await h.db.kysely.selectFrom("outbox_events").select("event_id")
        .where("outcome", "=", "succeeded").orderBy("event_id").execute(),
    });
    const auditBase = (actorUserId: UserId) => ({
      schemaVersion: 1, actorUserId, workspaceId: ws, taskId: task.id, projectId: project,
    });
    const initial = await snapshot();
    const verifyViewerRequest = await guardRejectedWrite(h.db, approvalTargets, {
      workspace_id: ws, event_type: "task.approval.request.denied", channel: "web",
      actor_user_id: viewer.userId, target_id: task.id, reason_code: "FORBIDDEN",
    });
    const viewerRequest = await api<ApiErrorResponse>(
      h,
      viewer.jar,
      "POST",
      `/api/v1/tasks/${task.id}/approvals`,
      { note: "viewer request", approverUserId: member.userId },
    );
    expect(viewerRequest.status).toBe(403);
    await verifyViewerRequest();

    const strangerRequest = await api<ApiErrorResponse>(
      h,
      stranger.jar,
      "POST",
      `/api/v1/tasks/${task.id}/approvals`,
      { note: "stranger request", approverUserId: member.userId },
    );
    expect(strangerRequest.status).toBe(404);

    for (const user of [viewer, stranger]) {
      const rows = await approvalAudit("request", user.userId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ action: "task.approval.request", target_id: task.id, reason_code: "FORBIDDEN" });
      expect(JSON.parse(rows[0]!.payload_json)).toEqual({
        ...auditBase(user.userId), approverUserId: member.userId,
      });
    }
    const invalidApprover = await api(h, admin.jar, "POST", `/api/v1/tasks/${task.id}/approvals`,
      { approverUserId: stranger.userId, note: "private-note" });
    expect(invalidApprover.status).toBe(400);
    const ineligible = await approvalAudit("request", admin.userId);
    expect(ineligible).toHaveLength(1);
    expect(ineligible[0]!.reason_code).toBe("APPROVER_INELIGIBLE");
    expect(JSON.parse(ineligible[0]!.payload_json)).toEqual({
      ...auditBase(admin.userId), approverUserId: stranger.userId,
    });
    expect(await snapshot()).toEqual(initial);

    const requested = await api<TaskApprovalResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${task.id}/approvals`,
      { note: "Please review" },
      { "Idempotency-Key": "approval-idem-1" },
    );
    expect(requested.status).toBe(201);
    expect(requested.data.approval.status).toBe("pending");
    expect(requested.data.approval.requestNote).toBe("Please review");
    expect(requested.data.idempotentReplay).toBe(false);
    expectNoForbiddenBudgetFields(requested.raw);

    const replay = await api<TaskApprovalResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${task.id}/approvals`,
      { note: "Please review" },
      { "Idempotency-Key": "approval-idem-1" },
    );
    expect(replay.status).toBe(200);
    expect(replay.data.idempotentReplay).toBe(true);
    expect(replay.data.approval.id).toBe(requested.data.approval.id);

    const conflict = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${task.id}/approvals`,
      { note: "Different note" },
      { "Idempotency-Key": "approval-idem-1" },
    );
    expect(conflict.status).toBe(409);

    const listed = await api<TaskApprovalListResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/tasks/${task.id}/approvals`,
    );
    expect(listed.status).toBe(200);
    expect(listed.data.approvals).toHaveLength(1);
    expect(listed.data.approvals[0]!.status).toBe("pending");
    expectNoForbiddenBudgetFields(listed.raw);

    const taskPending = await api<TaskResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/tasks/${task.id}`,
    );
    expect(taskPending.status).toBe(200);
    expect(taskPending.data.task.approvalStatus).toBe("pending");

    const approvalId = requested.data.approval.id;
    expect((await h.db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.eventType === "task.approval.requested" && e.targetId === approvalId))
      .toEqual([expect.objectContaining({ actorUserId: admin.userId, outcome: "succeeded" })]);
    const wrongTask = await createTask(h, admin.jar, project, { title: "Independent task" });
    const pending = await snapshot();
    const decidePath = `/api/v1/tasks/${task.id}/approvals/${approvalId}/decide`;
    const valid = { decision: "approved", expectedVersion: requested.data.approval.version };
    const verifyPending = await guardRejectedWrite(h.db, approvalTargets);
    const mismatch = await api(h, admin.jar, "POST", decidePath, { ...valid, expectedVersion: valid.expectedVersion + 1 });
    expect(mismatch.status).toBe(409);
    expect(mismatch.data).toMatchObject({ error: { code: "VERSION_CONFLICT" } });
    await verifyPending();
    for (const inQuery of [true, false]) {
      const response = await api(h, admin.jar, "POST", decidePath + (inQuery ? "?typo=private-value" : ""),
        inQuery ? valid : { ...valid, typo: "private-value" });
      expect(response.status).toBe(400);
      expect(response.data).toMatchObject({ error: { details: { fields: ["typo"] } } });
      expect(response.raw).not.toContain("private-value");
    }
    for (const action of ["decide", "cancel"]) {
      const path = `/api/v1/tasks/${task.id}/approvals/${approvalId}/${action}`;
      const body = action === "decide" ? valid : { expectedVersion: valid.expectedVersion };
      const verifyStranger = await guardRejectedWrite(h.db, approvalTargets, {
        workspace_id: ws, event_type: `task.approval.${action}.denied`, channel: "web",
        actor_user_id: stranger.userId, target_id: task.id, reason_code: "FORBIDDEN",
      });
      expect((await api(h, stranger.jar, "POST", path, body)).status).toBe(404);
      await verifyStranger();
      const rows = await approvalAudit(action, stranger.userId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ target_id: task.id, reason_code: "FORBIDDEN", action: "task.approval." + action });
      expect(JSON.parse(rows[0]!.payload_json)).toEqual({ ...auditBase(stranger.userId), approvalId });
    }
    for (const action of ["decide", "cancel"]) {
      const body = action === "decide" ? valid : { expectedVersion: valid.expectedVersion };
      const send = (id: string) => api(h, admin.jar, "POST",
        `/api/v1/tasks/${wrongTask.id}/approvals/${id}/${action}`, body);
      const mismatched = await send(approvalId);
      const absent = await send(createSystemIdGenerator().next("apr"));
      expect(mismatched.status).toBe(404);
      expect(absent.status).toBe(404);
      expect(mismatched.data).toEqual(absent.data);
      const rows = await approvalAudit(action, admin.userId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ target_id: wrongTask.id, reason_code: "APPROVAL_TASK_MISMATCH" });
      expect(JSON.parse(rows[0]!.payload_json)).toEqual({ ...auditBase(admin.userId), taskId: wrongTask.id, approvalId });
    }
    const verifyMissingDecision = await guardRejectedWrite(h.db, approvalTargets);
    const missingVersion = await api<ApiErrorResponse>(
      h, admin.jar, "POST", `/api/v1/tasks/${task.id}/approvals/${approvalId}/decide`,
      { decision: "approved" },
    );
    expect(missingVersion.status).toBe(400);
    await verifyMissingDecision();
    expect(await snapshot()).toEqual(pending);
    // Concurrent approve/reject race: exactly one 200 winner, one 409 conflict.
    const [decisionA, decisionB] = await Promise.all([
      api<TaskApprovalResponse | ApiErrorResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/tasks/${task.id}/approvals/${approvalId}/decide`,
        { expectedVersion: requested.data.approval.version, decision: "approved", note: "admin approves" },
      ),
      api<TaskApprovalResponse | ApiErrorResponse>(
        h,
        member.jar,
        "POST",
        `/api/v1/tasks/${task.id}/approvals/${approvalId}/decide`,
        { expectedVersion: requested.data.approval.version, decision: "rejected", note: "member rejects" },
      ),
    ]);
    const statuses = [decisionA.status, decisionB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
    const winner = decisionA.status === 200 ? decisionA : decisionB;
    const loser = decisionA.status === 200 ? decisionB : decisionA;
    expect((loser.data as ApiErrorResponse).error.code).toBe("CONFLICT");
    const winnerStatus = (
      winner.data as TaskApprovalResponse
    ).approval.status;
    const winnerId = decisionA.status === 200 ? admin.userId : member.userId;
    expect(winnerStatus).toBe(decisionA.status === 200 ? "approved" : "rejected");

    const approvalsAfter = await api<TaskApprovalListResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/tasks/${task.id}/approvals`,
    );
    expect(approvalsAfter.data.approvals).toHaveLength(1);
    expect(approvalsAfter.data.approvals[0]!.status).toBe(winnerStatus);
    expect(approvalsAfter.data.approvals[0]!.version).toBe(2);
    expect(approvalsAfter.data.approvals[0]!.decidedBy).toBe(winnerId);
    const decisions = await h.db.kysely.selectFrom("outbox_events").select("actor_user_id")
      .where("target_id", "=", approvalId).where("event_type", "=", "task.approval.decided")
      .where("outcome", "=", "succeeded").execute();
    expect(decisions).toEqual([{ actor_user_id: winnerId }]);

    const taskAfter = await api<TaskResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/tasks/${task.id}`,
    );
    expect(taskAfter.data.task.approvalStatus).toBe(winnerStatus);

    // Viewer cannot decide a pending approval.
    const pendingAgain = await api<TaskApprovalResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/tasks/${task.id}/approvals`,
      { note: "Second round" },
    );
    expect(pendingAgain.status).toBe(201);
    const verifyViewerDecide = await guardRejectedWrite(h.db, approvalTargets, {
      workspace_id: ws, event_type: "task.approval.decide.denied", channel: "web",
      actor_user_id: viewer.userId, target_id: task.id, reason_code: "FORBIDDEN",
    });
    const viewerDecision = await api<ApiErrorResponse>(
      h,
      viewer.jar,
      "POST",
      `/api/v1/tasks/${task.id}/approvals/${pendingAgain.data.approval.id}/decide`,
      { expectedVersion: pendingAgain.data.approval.version, decision: "approved" },
    );
    expect(viewerDecision.status).toBe(403);
    await verifyViewerDecide();
    const viewerDenials = await approvalAudit("decide", viewer.userId);
    expect(viewerDenials).toHaveLength(1);
    expect(JSON.parse(viewerDenials[0]!.payload_json)).toEqual({
      ...auditBase(viewer.userId), approvalId: pendingAgain.data.approval.id,
    });

    const cancelPath = `/api/v1/tasks/${task.id}/approvals/${pendingAgain.data.approval.id}/cancel`;
    const version = pendingAgain.data.approval.version;
    const beforeCancel = await snapshot();
    const verifyCancellation = await guardRejectedWrite(h.db, approvalTargets);
    const missingCancel = await api<ApiErrorResponse>(h, member.jar, "POST", cancelPath);
    expect(missingCancel.status).toBe(400);
    expect(missingCancel.data.error.code).toBe("VALIDATION_ERROR");
    await verifyCancellation();
    const staleCancel = await api<ApiErrorResponse>(h, member.jar, "POST", cancelPath, { expectedVersion: version + 1 });
    expect(staleCancel.status).toBe(409);
    expect(staleCancel.data.error.code).toBe("VERSION_CONFLICT");
    await verifyCancellation();
    expect(await snapshot()).toEqual(beforeCancel);

    const cancel = () => api<TaskApprovalResponse>(h, member.jar, "POST", cancelPath, { expectedVersion: version });
    const cancellations = await Promise.all([cancel(), cancel()]);
    expect(cancellations.map(r => r.status).sort()).toEqual([200, 409]);
    expect(cancellations.find(r => r.status === 200)?.data.approval.status).toBe("cancelled");
    const cancelledEvents = await h.db.kysely.selectFrom("outbox_events").select("event_id")
      .where("event_type", "=", "task.approval.cancelled").where("target_id", "=", pendingAgain.data.approval.id).execute();
    expect(cancelledEvents).toHaveLength(1);
    const decideCancelled = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${task.id}/approvals/${pendingAgain.data.approval.id}/decide`,
      { expectedVersion: pendingAgain.data.approval.version, decision: "approved" },
    );
    expect(decideCancelled.status).toBe(409);

    const race = await api<TaskApprovalResponse>(h, member.jar, "POST",
      `/api/v1/tasks/${task.id}/approvals`, { note: "Decision versus cancellation" });
    expect(race.status).toBe(201);
    const pendingRace = race.data.approval;
    const base = `/api/v1/tasks/${task.id}/approvals/${pendingRace.id}`;
    const precondition = { expectedVersion: pendingRace.version };
    const [decision, cancellation] = await Promise.all([
      api<TaskApprovalResponse>(h, admin.jar, "POST", base + "/decide", { ...precondition, decision: "approved" }),
      api<TaskApprovalResponse>(h, member.jar, "POST", base + "/cancel", precondition),
    ]);
    expect([decision.status, cancellation.status].sort()).toEqual([200, 409]);
    const decided = decision.status === 200;
    const finalStatus = decided ? "approved" : "cancelled";
    const stored = await api<TaskApprovalListResponse>(h, admin.jar, "GET", `/api/v1/tasks/${task.id}/approvals`);
    expect(stored.data.approvals.find(a => a.id === pendingRace.id)).toMatchObject({
      status: finalStatus, version: pendingRace.version + 1,
    });
    const terminal = await h.db.kysely.selectFrom("outbox_events").select(["event_type", "actor_user_id"])
      .where("target_id", "=", pendingRace.id).where("outcome", "=", "succeeded")
      .where("event_type", "in", ["task.approval.decided", "task.approval.cancelled"]).execute();
    expect(terminal).toEqual([{
      event_type: decided ? "task.approval.decided" : "task.approval.cancelled",
      actor_user_id: decided ? admin.userId : member.userId,
    }]);

    // A designated approver receives an approval_requested inbox notification.
    const designated = await api<TaskApprovalResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${task.id}/approvals`,
      { approverUserId: member.userId, note: "Member must review this" },
    );
    expect(designated.status).toBe(201);
    const memberInbox = await api<InboxListResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/workspaces/${ws}/inbox`,
    );
    expect(memberInbox.status).toBe(200);
    const approvalItem = memberInbox.data.items.find(
      (item) =>
        item.kind === "approval_requested" &&
        item.approvalId === designated.data.approval.id,
    );
    expect(approvalItem).toBeTruthy();
    const approvalDetail = await api<InboxItemResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/workspaces/${ws}/inbox/${approvalItem!.id}`,
    );
    expect(approvalDetail.status).toBe(200);
    expect(approvalDetail.data.item.taskId).toBe(task.id);
    const readApproval = await api<MarkInboxReadResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/workspaces/${ws}/inbox/${approvalItem!.id}/read`,
    );
    expect(readApproval.status).toBe(200);
    const readAllInbox = await api<MarkAllInboxReadResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/workspaces/${ws}/inbox/read-all`,
    );
    expect(readAllInbox.status).toBe(200);
    expect(readAllInbox.data.unreadCount).toBe(0);

    // Activity contains comments, task updates, and approval events chronologically.
    h.clock.advance(1000);
    const updatedTask = await api<TaskResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/tasks/${task.id}`,
      { title: "Needs Approval (updated)", expectedVersion: task.version },
    );
    expect(updatedTask.status).toBe(200);
    h.clock.advance(1000);
    const activityComment = await api<TaskCommentResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${task.id}/comments`,
      { body: "Activity comment @member20a@example.com" },
    );
    expect(activityComment.status).toBe(201);

    const activity = await api<{
      contractVersion: string;
      taskId: string;
      items: Array<{
        eventType: string;
        action: string;
        actorUserId: string | null;
        occurredAt: string;
        details: Record<string, unknown>;
      }>;
    }>(h, member.jar, "GET", `/api/v1/tasks/${task.id}/activity`);
    expect(activity.status).toBe(200);
    expect(activity.data.taskId).toBe(task.id);
    const types = activity.data.items.map((item) => item.eventType);
    expect(types).toContain("task.comment.created");
    expect(types).toContain("task.approval.requested");
    expect(types).toContain("task.approval.decided");
    expect(types).toContain("task.updated");
    expect(types.every((type) => !type.endsWith(".denied"))).toBe(true);
    for (let i = 1; i < activity.data.items.length; i += 1) {
      expect(
        activity.data.items[i - 1]!.occurredAt >= activity.data.items[i]!.occurredAt,
      ).toBe(true);
    }
    const commentActivity = activity.data.items.find(
      (item) => item.eventType === "task.comment.created",
    );
    expect(commentActivity?.actorUserId).toBe(admin.userId);
    expect(commentActivity?.details.taskId).toBe(task.id);

    // A task moved to a private project is invisible to non-members on all surfaces.
    const privateProject = await createProject(
      h,
      admin.jar,
      ws,
      "Approval Private",
      "private",
    );
    const privateTask = await createTask(h, admin.jar, privateProject, {
      title: "PRIVATE_APPROVAL_TASK",
    });
    const privateApproval = await api<TaskApprovalResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${privateTask.id}/approvals`,
      { note: "private" },
    );
    expect(privateApproval.status).toBe(201);
    const privateRequest = await api<ApiErrorResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/tasks/${privateTask.id}/approvals`,
      { note: "member should not request" },
    );
    expect(privateRequest.status).toBe(404);
    for (const path of [
      `/api/v1/tasks/${privateTask.id}/approvals`,
      `/api/v1/tasks/${privateTask.id}/activity`,
    ]) {
      const res = await api<ApiErrorResponse>(h, member.jar, "GET", path);
      expect(res.status).toBe(404);
      expect(res.raw).not.toContain("PRIVATE_APPROVAL_TASK");
    }
    expect((await approvalAudit("read", member.userId)).filter(row => row.target_id === privateTask.id))
      .toEqual([expect.objectContaining({ reason_code: "FORBIDDEN" })]);
  });

  it("compares personal priority atomically and rejects missing or stale values without success events", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "priority143@example.com", "Task owner");
    await h.db.uow.run(repos => repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString()));
    const ws = await createWorkspace(h, admin.jar, "Priority WS");
    const project = await createProject(h, admin.jar, ws, "Priority Project");
    const task = await createTask(h, admin.jar, project, { title: "Assigned", assigneeId: admin.userId });
    const path = `/api/v1/workspaces/${ws}/my-tasks`;
    const change = (priority: string, expectedPriority?: string | null) =>
      api<ApiErrorResponse>(h, admin.jar, "PUT", path + "/" + task.id + "/priority", { priority, expectedPriority });
    const state = async () => ({
      priority: (await api<MyTasksResponse>(h, admin.jar, "GET", path)).data.priorities?.[task.id],
      events: await h.db.kysely.selectFrom("outbox_events").select("event_id")
        .where("outcome", "=", "succeeded").orderBy("event_id").execute(),
    });
    const empty = await state();
    expect(empty.priority).toBeUndefined();
    const verifyMissingPriority = await guardRejectedWrite(h.db, ["user_task_priorities", "tasks"]);
    expect((await change("high")).status).toBe(400);
    await verifyMissingPriority();
    expect(await state()).toEqual(empty);
    const writes = await Promise.all([change("low", null), change("medium", null)]);
    expect(writes.map(r => r.status).sort()).toEqual([200, 409]);
    const saved = await state();
    expect(saved.priority).toBe(writes[0]!.status === 200 ? "low" : "medium");
    const verifySavedPriority = await guardRejectedWrite(h.db, ["user_task_priorities", "tasks"]);
    const stale = await change("high", null);
    expect(stale.status).toBe(409);
    await verifySavedPriority();
    expect(stale.data.error.code).toBe("VERSION_CONFLICT");
    expect(await state()).toEqual(saved);
  });

  it("computes Inbox/My tasks/Home in the workspace IANA timezone without private leakage", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "admin20t@example.com", "Admin 20T");
    const member = await signUpUser(h.app, "member20t@example.com", "Member 20T");
    await h.db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString());
    });
    // 15:30 UTC is still 2026-12-02 in Honolulu but already 2026-12-03 in Tokyo.
    h.clock.set("2026-12-02T15:30:00.000Z");

    const setupWorkspace = async (timezone: string, label: string) => {
      const ws = await createWorkspace(h, admin.jar, label, timezone);
      await addWorkspaceMember(h, ws, member.userId, "member");
      const project = await createProject(h, admin.jar, ws, `${label} Public`);
      const secret = await createProject(h, admin.jar, ws, `${label} Secret`, "private");
      const completed = await createTask(h, admin.jar, project, {
        title: `${label} Completed`,
        assigneeId: member.userId,
        dueOn: "2026-12-02",
      });
      const completedRes = await api<TaskResponse>(
        h,
        admin.jar,
        "PATCH",
        `/api/v1/tasks/${completed.id}`,
        {
          completedAt: "2026-12-02T10:00:00.000Z",
          expectedVersion: completed.version,
        },
      );
      expect(completedRes.status).toBe(200);
      expect(completedRes.data.task.completedAt).not.toBeNull();
      const overdue = await createTask(h, admin.jar, project, {
        title: `${label} Overdue`,
        assigneeId: member.userId,
        dueOn: "2026-12-01",
      });
      const today = await createTask(h, admin.jar, project, {
        title: `${label} Today`,
        assigneeId: member.userId,
        dueOn: timezone === "Pacific/Honolulu" ? "2026-12-02" : "2026-12-03",
      });
      const soon = await createTask(h, admin.jar, project, {
        title: `${label} Soon`,
        assigneeId: member.userId,
        dueOn: "2026-12-05",
      });
      const secretTask = await createTask(h, admin.jar, secret, {
        title: "CLASSIFIED_HOME_TASK",
        assigneeId: member.userId,
        dueOn: "2026-12-02",
      });
      return { ws, overdue, today, soon, secretTask, completed };
    };

    const honolulu = await setupWorkspace("Pacific/Honolulu", "Honolulu WS");
    const tokyo = await setupWorkspace("Asia/Tokyo", "Tokyo WS");

    const homeHnl = await api<HomeSummaryResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/workspaces/${honolulu.ws}/home`,
    );
    expect(homeHnl.status).toBe(200);
    expect(homeHnl.data.timezone).toBe("Pacific/Honolulu");
    expect(homeHnl.data.asOfDate).toBe("2026-12-02");
    expect(homeHnl.data.myOverdueTasks.map((task) => task.id)).toEqual([
      honolulu.overdue.id,
    ]);
    expect(homeHnl.data.myTasksDueSoon.map((task) => task.id).sort()).toEqual(
      [honolulu.today.id, honolulu.soon.id].sort(),
    );
    expect(homeHnl.raw).not.toContain("CLASSIFIED_HOME_TASK");
    expect(homeHnl.raw).not.toContain(honolulu.secretTask.id);
    expectNoForbiddenBudgetFields(homeHnl.raw);

    const myHnl = await api<MyTasksResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/workspaces/${honolulu.ws}/my-tasks`,
    );
    expect(myHnl.status).toBe(200);
    expect(myHnl.data.timezone).toBe("Pacific/Honolulu");
    expect(myHnl.data.asOfDate).toBe("2026-12-02");
    expect(myHnl.data.tasks.every((task) => task.id !== honolulu.secretTask.id)).toBe(
      true,
    );
    expect(myHnl.raw).not.toContain("CLASSIFIED_HOME_TASK");

    const homeTky = await api<HomeSummaryResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/workspaces/${tokyo.ws}/home`,
    );
    expect(homeTky.status).toBe(200);
    expect(homeTky.data.timezone).toBe("Asia/Tokyo");
    expect(homeTky.data.asOfDate).toBe("2026-12-03");
    // Honolulu's overdue/today tasks belong to a different workspace and never leak.
    expect(homeTky.data.myOverdueTasks.map((task) => task.id)).toEqual([
      tokyo.overdue.id,
    ]);
    expect(homeTky.raw).not.toContain("Honolulu WS");
    expect(homeTky.raw).not.toContain("CLASSIFIED_HOME_TASK");

    const myTky = await api<MyTasksResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/workspaces/${tokyo.ws}/my-tasks`,
    );
    expect(myTky.data.asOfDate).toBe("2026-12-03");
    expect(myTky.data.tasks.map((task) => task.id).sort()).toEqual(
      [
        tokyo.overdue.id,
        tokyo.today.id,
        tokyo.soon.id,
        tokyo.completed.id,
      ].sort(),
    );

    const explicitDate = await api<MyTasksResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/workspaces/${tokyo.ws}/my-tasks?asOfDate=2026-12-02`,
    );
    expect(explicitDate.status).toBe(200);
    expect(explicitDate.data.asOfDate).toBe("2026-12-02");

    const invalidDate = await api<ApiErrorResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/workspaces/${tokyo.ws}/my-tasks?asOfDate=2026-13-99`,
    );
    expect(invalidDate.status).toBe(400);

    const nonMember = await api<ApiErrorResponse>(
      h,
      (await signUpUser(h.app, "nobody20t@example.com", "Nobody 20T")).jar,
      "GET",
      `/api/v1/workspaces/${tokyo.ws}/my-tasks`,
    );
    expect(nonMember.status).toBe(403);
  });

  it("filters, restores and purges trashed tasks/notes with parent-child batches and RBAC", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "admin20tr@example.com", "Admin 20TR");
    const viewer = await signUpUser(h.app, "viewer20tr@example.com", "Viewer 20TR");
    const member = await signUpUser(h.app, "member20tr@example.com", "Member 20TR");
    await h.db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString());
    });
    const ws = await createWorkspace(h, admin.jar, "Trash WS");
    await addWorkspaceMember(h, ws, viewer.userId, "viewer");
    await addWorkspaceMember(h, ws, member.userId, "member");
    const project = await createProject(h, admin.jar, ws, "Trash Project");
    const privateProject = await createProject(
      h,
      admin.jar,
      ws,
      "Trash Private Project",
      "private",
    );

    const parent = await createTask(h, admin.jar, project, { title: "Trash Parent" });
    const child = await createTask(h, admin.jar, project, {
      title: "Trash Child",
      parentTaskId: parent.id,
      inheritParentProject: true,
    });
    const liveTask = await createTask(h, admin.jar, project, { title: "Live Task" });
    const purgeTask = await createTask(h, admin.jar, project, { title: "Purge Task" });
    const privateTask = await createTask(h, admin.jar, privateProject, {
      title: "PRIVATE_TRASH_TASK",
    });
    const noteDeleted = await createNote(h, admin.jar, ws, {
      title: "Deleted Note",
      projectId: project,
    });
    const noteLive = await createNote(h, admin.jar, ws, {
      title: "Live Note",
      projectId: project,
    });

    h.clock.advance(1000);
    await deleteTask(h, admin.jar, parent.id);
    h.clock.advance(1000);
    await deleteTask(h, admin.jar, privateTask.id);
    h.clock.advance(1000);
    await deleteNote(h, admin.jar, noteDeleted.id);

    const adminTrash = await api<TrashListResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/workspaces/${ws}/trash`,
    );
    expect(adminTrash.status).toBe(200);
    const adminTrashIds = adminTrash.data.items.map((item) => item.id);
    expect(adminTrashIds).toContain(parent.id);
    expect(adminTrashIds).toContain(child.id);
    expect(adminTrashIds).toContain(noteDeleted.id);
    expect(adminTrashIds).toContain(privateTask.id);
    expect(adminTrashIds).not.toContain(liveTask.id);
    expect(adminTrashIds).not.toContain(noteLive.id);
    expect(
      adminTrash.data.items.find((item) => item.id === child.id)?.projectId,
    ).toBe(project);

    const viewerTrash = await api<TrashListResponse>(
      h,
      viewer.jar,
      "GET",
      `/api/v1/workspaces/${ws}/trash`,
    );
    expect(viewerTrash.status).toBe(200);
    expect(viewerTrash.raw).not.toContain("PRIVATE_TRASH_TASK");
    expect(viewerTrash.data.items.every((item) => item.id !== privateTask.id)).toBe(true);
    const viewerTaskItem = viewerTrash.data.items.find((item) => item.id === parent.id);
    expect(viewerTaskItem?.canRestore).toBe(false);
    expect(viewerTaskItem?.canPurge).toBe(false);
    const viewerNoteItem = viewerTrash.data.items.find(
      (item) => item.id === noteDeleted.id,
    );
    expect(viewerNoteItem?.canRestore).toBe(false);
    expect(viewerNoteItem?.canPurge).toBe(false);

    const memberTrash = await api<TrashListResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/workspaces/${ws}/trash`,
    );
    expect(memberTrash.status).toBe(200);
    expect(memberTrash.raw).not.toContain("PRIVATE_TRASH_TASK");
    expect(memberTrash.data.items.every((item) => item.id !== privateTask.id)).toBe(true);

    const verifyDeniedRestorePost = await guardRejectedWrite(h.db, [...taskTargets, "task_comments", "attachments", "task_source_links"], {
      workspace_id: ws, event_type: "task.restore.denied", channel: "web",
      actor_user_id: viewer.userId, target_id: parent.id, reason_code: "FORBIDDEN",
    }, "task.restore");
    const viewerRestore = await api<ApiErrorResponse>(
      h,
      viewer.jar,
      "POST",
      `/api/v1/workspaces/${ws}/trash/task/${parent.id}/restore`,
    );
    expect(viewerRestore.status).toBe(403);
    await verifyDeniedRestorePost();
    const verifyViewerPurge = await guardRejectedWrite(h.db, [...taskTargets, "task_comments", "attachments", "task_source_links"], {
      workspace_id: ws, event_type: "task.purge.denied", channel: "web",
      actor_user_id: viewer.userId, target_id: parent.id, reason_code: "FORBIDDEN",
    });
    const viewerPurge = await api<ApiErrorResponse>(
      h,
      viewer.jar,
      "DELETE",
      `/api/v1/workspaces/${ws}/trash/task/${parent.id}`,
    );
    expect(viewerPurge.status).toBe(403);
    await verifyViewerPurge();

    const memberPrivateRestore = await api<ApiErrorResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/workspaces/${ws}/trash/task/${privateTask.id}/restore`,
    );
    expect(memberPrivateRestore.status).toBe(404);
    const memberPrivatePurge = await api<ApiErrorResponse>(
      h,
      member.jar,
      "DELETE",
      `/api/v1/workspaces/${ws}/trash/task/${privateTask.id}`,
    );
    expect(memberPrivatePurge.status).toBe(404);

    // Active items cannot be purged.
    const purgeLiveTask = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "DELETE",
      `/api/v1/workspaces/${ws}/trash/task/${liveTask.id}`,
    );
    expect(purgeLiveTask.status).toBe(409);
    const purgeLiveNote = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "DELETE",
      `/api/v1/workspaces/${ws}/trash/note/${noteLive.id}`,
    );
    expect(purgeLiveNote.status).toBe(409);

    // Restoring the parent restores the whole same-batch subtree.
    const restoreParent = await api(
      h,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${ws}/trash/task/${parent.id}/restore`,
    );
    expect(restoreParent.status).toBe(200);
    expect((await h.db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.eventType === "task.restored" && e.targetId === parent.id))
      .toEqual([expect.objectContaining({ actorUserId: admin.userId, outcome: "succeeded" })]);
    const afterRestore = await api<TrashListResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/workspaces/${ws}/trash`,
    );
    expect(afterRestore.data.items.map((item) => item.id)).not.toContain(parent.id);
    expect(afterRestore.data.items.map((item) => item.id)).not.toContain(child.id);
    const projectTasks = await api<{ tasks: Array<{ id: string }> }>(
      h,
      admin.jar,
      "GET",
      `/api/v1/projects/${project}/tasks`,
    );
    expect(projectTasks.status).toBe(200);
    expect(projectTasks.data.tasks.map((t) => t.id)).toEqual(
      expect.arrayContaining([parent.id, child.id]),
    );

    // Note restore -> normal list; delete and purge -> restore 404.
    const restoreNote = await api(
      h,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${ws}/trash/note/${noteDeleted.id}/restore`,
    );
    expect(restoreNote.status).toBe(200);
    const notesAfterRestore = await api<{ notes: Array<{ id: string }> }>(
      h,
      admin.jar,
      "GET",
      `/api/v1/workspaces/${ws}/notes`,
    );
    expect(notesAfterRestore.data.notes.map((note) => note.id)).toContain(
      noteDeleted.id,
    );
    h.clock.advance(1000);
    await deleteNote(h, admin.jar, noteDeleted.id);
    const snapshots = (id: string) => h.db.kysely.selectFrom("business_event_data")
      .select("event_id").where("subject_id", "=", id).orderBy("event_id").execute();
    expect((await snapshots(noteDeleted.id)).length).toBeGreaterThan(0);
    const purgeNote = await api(
      h,
      admin.jar,
      "DELETE",
      `/api/v1/workspaces/${ws}/trash/note/${noteDeleted.id}`,
    );
    expect(purgeNote.status).toBe(200);
    expect((await h.db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.eventType === "note.purged" && e.targetId === noteDeleted.id))
      .toEqual([expect.objectContaining({ actorUserId: admin.userId, outcome: "succeeded" })]);
    expect(await snapshots(noteDeleted.id)).toEqual([]);
    const restorePurgedNote = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${ws}/trash/note/${noteDeleted.id}/restore`,
    );
    expect(restorePurgedNote.status).toBe(404);
    const getPurgedNote = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/notes/${noteDeleted.id}`,
    );
    expect(getPurgedNote.status).toBe(404);

    // Task purge -> restore and read both 404.
    h.clock.advance(1000);
    const purgeChild = await createTask(h, admin.jar, project, {
      title: "Purge Child", parentTaskId: purgeTask.id, inheritParentProject: true,
    });
    const purgeGrandchild = await createTask(h, admin.jar, project, {
      title: "Purge Grandchild", parentTaskId: purgeChild.id, inheritParentProject: true,
    });
    const subtree = [purgeTask.id, purgeChild.id, purgeGrandchild.id];
    const unrelated = await snapshots(liveTask.id);
    expect(unrelated.length).toBeGreaterThan(0);
    await deleteTask(h, admin.jar, purgeTask.id);
    for (const id of subtree) expect((await snapshots(id)).length).toBeGreaterThan(0);
    const purgeTaskRes = await api(
      h,
      admin.jar,
      "DELETE",
      `/api/v1/workspaces/${ws}/trash/task/${purgeTask.id}`,
    );
    expect(purgeTaskRes.status).toBe(200);
    expect(await h.db.kysely.selectFrom("tasks").select("id").where("id", "in", subtree).execute()).toEqual([]);
    for (const id of subtree) expect(await snapshots(id)).toEqual([]);
    expect(await snapshots(liveTask.id)).toEqual(unrelated);
    expect(await h.db.kysely.selectFrom("outbox_events").select("event_id")
      .where("target_id", "=", purgeTask.id).where("event_type", "=", "task.purged")
      .executeTakeFirst()).toBeDefined();
    const restorePurgedTask = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${ws}/trash/task/${purgeTask.id}/restore`,
    );
    expect(restorePurgedTask.status).toBe(404);
    const getPurgedTask = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/tasks/${purgeTask.id}`,
    );
    expect(getPurgedTask.status).toBe(404);
  });

  it("immediately hides inbox items and returns 404 after target access is revoked", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "admin20r@example.com", "Admin 20R");
    const member = await signUpUser(h.app, "member20r@example.com", "Member 20R");
    await h.db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString());
    });
    const ws = await createWorkspace(h, admin.jar, "Revocation WS");
    await addWorkspaceMember(h, ws, member.userId, "member");
    const publicProject = await createProject(h, admin.jar, ws, "Revocation Public");
    const privateProject = await createProject(
      h,
      admin.jar,
      ws,
      "Revocation Private",
      "private",
    );
    const memberProject = await createProject(
      h,
      admin.jar,
      ws,
      "Member Private",
      "private",
    );
    await addProjectMember(h, memberProject, member.userId, "member");

    const moveTask = await createTask(h, admin.jar, publicProject, {
      title: "Will Move Private",
    });
    const memberTask = await createTask(h, admin.jar, memberProject, {
      title: "Will Lose Membership",
    });

    const moveComment = await api<TaskCommentResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${moveTask.id}/comments`,
      { body: "Ping @member20r@example.com before the move" },
    );
    expect(moveComment.status).toBe(201);
    const memberComment = await api<TaskCommentResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${memberTask.id}/comments`,
      { body: "Ping @member20r@example.com before removal" },
    );
    expect(memberComment.status).toBe(201);

    const before = await api<InboxListResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/workspaces/${ws}/inbox`,
    );
    expect(before.status).toBe(200);
    const moveItem = before.data.items.find((item) => item.taskId === moveTask.id);
    const checkBadge = async (list: InboxListResponse) => {
      const badge = await api<InboxUnreadCountResponse>(
        h, member.jar, "GET", `/api/v1/workspaces/${ws}/inbox/unread-count`,
      );
      expect(badge.status).toBe(200);
      expect(badge.data).toEqual({
        contractVersion: list.contractVersion, workspaceId: ws, unreadCount: list.unreadCount,
      });
    };
    await checkBadge(before.data);
    const memberItem = before.data.items.find(
      (item) => item.taskId === memberTask.id,
    );
    expect(moveItem).toBeTruthy();
    expect(memberItem).toBeTruthy();

    const moveRes = await api<TaskResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/tasks/${moveTask.id}`,
      { projectId: privateProject, expectedVersion: moveTask.version },
    );
    expect(moveRes.status).toBe(200);

    const afterMove = await api<InboxListResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/workspaces/${ws}/inbox`,
    );
    expect(afterMove.data.items.every((item) => item.taskId !== moveTask.id)).toBe(
      true,
    );
    await checkBadge(afterMove.data);
    const moveDetail = await api<ApiErrorResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/workspaces/${ws}/inbox/${moveItem!.id}`,
    );
    expect(moveDetail.status).toBe(404);
    const moveRead = await api<ApiErrorResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/workspaces/${ws}/inbox/${moveItem!.id}/read`,
    );
    // Marking a revoked item read must never mutate or leak it.
    expect(moveRead.status).toBe(404);

    await h.db.uow.run(async (repos) => {
      await repos.projects.deleteMembership(memberProject as never, member.userId);
    });
    const afterRemoval = await api<InboxListResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/workspaces/${ws}/inbox`,
    );
    expect(
      afterRemoval.data.items.every((item) => item.taskId !== memberTask.id),
    ).toBe(true);
    await checkBadge(afterRemoval.data);
    const memberDetail = await api<ApiErrorResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/workspaces/${ws}/inbox/${memberItem!.id}`,
    );
    expect(memberDetail.status).toBe(404);

    // Re-granting access makes the existing notification visible again, proving
    // visibility is computed live rather than by deleting inbox rows.
    await addProjectMember(h, memberProject, member.userId, "member");
    const afterRegrant = await api<InboxListResponse>(
      h,
      member.jar,
      "GET",
      `/api/v1/workspaces/${ws}/inbox`,
    );
    await checkBadge(afterRegrant.data);
    expect(
      afterRegrant.data.items.some((item) => item.taskId === memberTask.id),
    ).toBe(true);
  });

  async function createCollaborationCaller(h: Harness, userId: UserId, email: string, name: string) {
    const identityRow = await h.db.kysely
      .selectFrom("auth_identities")
      .select("auth_subject")
      .where("user_id", "=", userId)
      .executeTakeFirstOrThrow();

    await grantTestClient(h.db.uow, "mcp-collab-test-client");
    const mcp = createProodMcpServer({
      resource: "http://prood.test/mcp",
      trustedOrigins: ["http://prood.test"],
      uow: h.db.uow,
      idGenerator: createSystemIdGenerator(),
      clock: h.clock,
      tokenVerifier: {
        verifyBearerToken: async () => ({
          ok: true as const,
          token: {
            subject: identityRow.auth_subject,
            clientId: "mcp-collab-test-client",
            scopes: ["prood:read", "prood:write", "prood:whoami"],
            audience: "http://prood.test/mcp",
            issuer: "http://prood.test",
            expiresAt: Math.floor(h.clock.now().getTime() / 1000) + 3600,
            email,
            emailVerified: true,
            name,
          },
        }),
        getProtectedResourceMetadata: () => ({}),
        getAuthorizationServerMetadata: async () => ({}),
      },
    });

    const initRes = await mcp.handleRequest(
      new Request("http://prood.test/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer test-token",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "1.0" },
          },
        }),
      }),
    );
    expect(initRes.status).toBe(200);
    const sessionId = initRes.headers.get("mcp-session-id")!;
    expect(sessionId).toBeTruthy();

    let requestId = 2;
    const callTool = async (name: string, args: Record<string, unknown>) => {
      const res = await mcp.handleRequest(
        new Request("http://prood.test/mcp", {
          method: "POST",
          headers: {
            authorization: "Bearer test-token",
            "mcp-session-id": sessionId,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: requestId++,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
      );
      expect(res.status).toBe(200);
      const raw = await res.text();
      const dataLine = raw.split("\n").find((line) => line.startsWith("data: "));
      const rpc = JSON.parse(dataLine ? dataLine.slice(6) : raw) as {
        result?: { isError?: boolean; content: Array<{ text: string }> };
      };
      const text = rpc.result?.content[0]?.text ?? raw;
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(text) as Record<string, unknown>;
      } catch {
        // The SDK reports schema validation failures as plain text before tool dispatch.
        if (!rpc.result?.isError || !text.startsWith("MCP error -32602:")) {
          throw new Error(`MCP tool ${name} returned non-JSON: ${text}`);
        }
        payload = { message: text };
      }
      return { isError: Boolean(rpc.result?.isError), payload };
    };
    return callTool;
  }

  it("exposes symmetric MCP tools for comments, approvals, inbox, trash, members, activity and task mutations", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "mcp20@example.com", "MCP Admin 20");
    await h.db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString());
    });
    const ws = await createWorkspace(h, admin.jar, "MCP WS 20");
    const projectA = await createProject(h, admin.jar, ws, "MCP Project A");
    const projectB = await createProject(h, admin.jar, ws, "MCP Project B");
    const task1 = await createTask(h, admin.jar, projectA, { title: "MCP Task 1" });
    const task2 = await createTask(h, admin.jar, projectA, { title: "MCP Task 2" });
    const note1 = await createNote(h, admin.jar, ws, {
      title: "MCP Note 1",
      projectId: projectA,
    });
    const note2 = await createNote(h, admin.jar, ws, {
      title: "MCP Note 2",
      projectId: projectA,
    });
    const trashTask1 = await createTask(h, admin.jar, projectA, {
      title: "MCP Trash Task 1",
    });
    const trashTask2 = await createTask(h, admin.jar, projectA, {
      title: "MCP Trash Task 2",
    });

    const callTool = await createCollaborationCaller(h, admin.userId, "mcp20@example.com", "MCP Admin 20");

    const emptyComments = await callTool("list_task_comments", { taskRef: task1.id });
    expect(emptyComments.isError).toBe(false);
    expect(emptyComments.payload.comments).toEqual([]);

    const createdComment = await callTool("create_task_comment", {
      taskRef: task1.id,
      body: "MCP comment @mcp20@example.com",
      idempotencyKey: "mcp-comment-1",
    });
    expect(createdComment.isError).toBe(false);
    const mcpComment = createdComment.payload.comment as {
      id: string;
      version: number;
      mentionedUserIds: string[];
    };
    expect(mcpComment.mentionedUserIds).toEqual([admin.userId]);

    const listedComments = await callTool("list_task_comments", {
      taskRef: task1.id,
    });
    expect(
      (
        listedComments.payload.comments as Array<{ id: string }>
      )[0]!.id,
    ).toBe(mcpComment.id);

    const rejectVersion = (name: string, args: Record<string, unknown>, wrongVersion: number) =>
      expectMcpPreconditions(async input => {
        const verify = await guardRejectedWrite(h.db, [...approvalTargets, "task_comments", "task_comment_reactions"]);
        const result = await callTool(name, input);
        await verify();
        return result;
      }, args, wrongVersion);
    await rejectVersion("update_task_comment", {
      taskRef: task1.id, commentId: mcpComment.id, body: "Rejected edit",
    }, 2);
    const updatedComment = await callTool("update_task_comment", {
      taskRef: task1.id,
      commentId: mcpComment.id,
      body: "MCP comment updated",
      expectedVersion: 1,
    });
    expect(updatedComment.isError).toBe(false);
    expect(
      (updatedComment.payload.comment as { version: number }).version,
    ).toBe(2);

    const target = { taskRef: task1.id, commentId: mcpComment.id };
    const verifyBeforeDelete = await guardRejectedWrite(h.db, commentTargets);
    const missingDelete = await callTool("delete_task_comment", target);
    expect(missingDelete.isError).toBe(true);
    expect(missingDelete.payload.message).toContain("expectedVersion");
    await verifyBeforeDelete();
    const staleDelete = await callTool("delete_task_comment", { ...target, expectedVersion: 1 });
    expect(staleDelete.isError).toBe(true);
    expect(JSON.stringify(staleDelete.payload)).toContain("VERSION_CONFLICT");
    await verifyBeforeDelete();
    const deletedComment = await callTool("delete_task_comment", { ...target, expectedVersion: 2 });
    expect(deletedComment.isError).toBe(false);
    expect(
      (deletedComment.payload.comment as { deletedAt: string | null }).deletedAt,
    ).not.toBeNull();

    const emptyApprovals = await callTool("list_task_approvals", {
      taskRef: task1.id,
    });
    expect(emptyApprovals.isError).toBe(false);
    expect(emptyApprovals.payload.approvals).toEqual([]);

    const requestedApproval = await callTool("request_task_approval", {
      taskRef: task1.id,
      approverUserId: admin.userId,
      note: "MCP approval please",
      idempotencyKey: "mcp-approval-1",
    });
    expect(requestedApproval.isError).toBe(false);
    const approval = requestedApproval.payload.approval as {
      id: string;
      status: string;
      version: number;
    };
    expect(approval.status).toBe("pending");

    const listedApprovals = await callTool("list_task_approvals", {
      taskRef: task1.id,
    });
    expect(
      (listedApprovals.payload.approvals as Array<{ id: string }>)[0]!.id,
    ).toBe(approval.id);

    await rejectVersion("decide_task_approval", {
      taskRef: task1.id, approvalId: approval.id, decision: "approved",
    }, approval.version + 1);
    const decided = await callTool("decide_task_approval", {
      taskRef: task1.id,
      approvalId: approval.id,
      expectedVersion: approval.version,
      decision: "approved",
      note: "MCP approved",
    });
    expect(decided.isError).toBe(false);
    expect(
      (decided.payload.approval as { status: string }).status,
    ).toBe("approved");

    await rejectVersion("complete_task", { taskRef: task2.id }, task2.version + 1);
    const completed = await callTool("complete_task", { taskRef: task2.id, expectedVersion: task2.version });
    expect(completed.isError).toBe(false);
    expect(
      (completed.payload.task as { completedAt: string | null }).completedAt,
    ).not.toBeNull();

    await rejectVersion("move_task", { taskRef: task2.id, projectId: projectB }, task2.version);
    const moved = await callTool("move_task", {
      taskRef: task2.id,
      expectedVersion: (completed.payload.task as { version: number }).version,
      projectId: projectB,
    });
    expect(moved.isError).toBe(false);
    expect((moved.payload.task as { projectId: string }).projectId).toBe(
      projectB,
    );

    h.clock.advance(1000);
    await deleteTask(h, admin.jar, trashTask1.id);
    await deleteTask(h, admin.jar, trashTask2.id);
    await deleteNote(h, admin.jar, note1.id);
    await deleteNote(h, admin.jar, note2.id);

    const trash = await callTool("list_trash", { workspaceId: ws });
    expect(trash.isError).toBe(false);
    const trashItems = trash.payload.items as Array<{
      id: string;
      itemType: string;
    }>;
    expect(trashItems.map((item) => item.id).sort()).toEqual(
      [trashTask1.id, trashTask2.id, note1.id, note2.id].sort(),
    );
    expect(trashItems.map((item) => item.itemType).sort()).toEqual([
      "note",
      "note",
      "task",
      "task",
    ]);

    const restoreTaskCall = () => callTool("restore_trash_item", {
      workspaceId: ws,
      itemType: "task",
      itemId: trashTask1.id,
    });
    const restoreTaskPair = await Promise.all([restoreTaskCall(), restoreTaskCall()]);
    expect(restoreTaskPair.map(r => r.isError).sort()).toEqual([false, true]);
    expect(restoreTaskPair.find(r => r.isError)?.payload).toMatchObject({ error: { code: "CONFLICT", status: 409 } });
    const restoreTask = restoreTaskPair.find(r => !r.isError)!;
    expect(restoreTask.isError).toBe(false);
    expect(restoreTask.payload).toMatchObject({
      itemType: "task",
      id: trashTask1.id,
      restored: true,
    });

    const restoreNote = await callTool("restore_trash_item", {
      workspaceId: ws,
      itemType: "note",
      itemId: note1.id,
    });
    expect(restoreNote.isError).toBe(false);
    expect(restoreNote.payload).toMatchObject({
      itemType: "note",
      id: note1.id,
      restored: true,
    });

    // A concurrent loser's 404 does not establish the role contract.
    const viewer = await signUpUser(h.app, "trash-viewer@example.com", "Trash Viewer");
    await addWorkspaceMember(h, ws, viewer.userId, "viewer");
    const asViewer = await createCollaborationCaller(h, viewer.userId, "trash-viewer@example.com", "Trash Viewer");
    const verifyTrash = await guardRejectedWrite(h.db, approvalTargets, {
      workspace_id: ws, actor_user_id: viewer.userId, channel: "mcp",
      event_type: "task.purge.denied", target_id: trashTask2.id, reason_code: "FORBIDDEN",
    });
    const deniedPurge = await asViewer("purge_trash_item", {
      workspaceId: ws, itemType: "task", itemId: trashTask2.id,
    });
    expect(deniedPurge.isError).toBe(true);
    expect(deniedPurge.payload).toMatchObject({ error: { status: 403, code: "FORBIDDEN" } });
    await verifyTrash();
    const purgeTaskCall = () => callTool("purge_trash_item", {
      workspaceId: ws,
      itemType: "task",
      itemId: trashTask2.id,
    });
    const purgeTaskPair = await Promise.all([purgeTaskCall(), purgeTaskCall()]);
    expect(purgeTaskPair.map(r => r.isError).sort()).toEqual([false, true]);
    // Already gone at lookup (404), or lost the conditional delete (409).
    expect(purgeTaskPair.find(r => r.isError)?.payload).toMatchObject({
      error: expect.toBeOneOf([
        expect.objectContaining({ code: "NOT_FOUND", status: 404 }),
        expect.objectContaining({ code: "CONFLICT", status: 409 }),
      ]),
    });
    const purgeTask = purgeTaskPair.find(r => !r.isError)!;
    expect(purgeTask.isError).toBe(false);
    expect(purgeTask.payload).toMatchObject({
      itemType: "task",
      id: trashTask2.id,
      purged: true,
    });

    const purgeNote = await callTool("purge_trash_item", {
      workspaceId: ws,
      itemType: "note",
      itemId: note2.id,
    });
    expect(purgeNote.isError).toBe(false);
    expect(purgeNote.payload).toMatchObject({
      itemType: "note",
      id: note2.id,
      purged: true,
    });

    const trashAfter = await callTool("list_trash", { workspaceId: ws });
    expect(trashAfter.payload.items).toEqual([]);

    const workspaceMembers = await callTool("list_workspace_members", {
      workspaceId: ws,
    });
    expect(workspaceMembers.isError).toBe(false);
    expect(
      (
        workspaceMembers.payload.members as Array<{ userId: string }>
      ).some((member) => member.userId === admin.userId),
    ).toBe(true);

    const projectMembers = await callTool("list_project_members", {
      projectId: projectA,
    });
    expect(projectMembers.isError).toBe(false);
    expect(
      (
        projectMembers.payload.members as Array<{ userId?: string; id?: string }>
      ).some(
        (member) =>
          member.userId === admin.userId || member.id === admin.userId,
      ),
    ).toBe(true);

    const inbox = await callTool("list_inbox", { workspaceId: ws });
    expect(inbox.isError).toBe(false);
    const inboxItems = inbox.payload.items as Array<{
      id: string;
      readAt: string | null;
    }>;
    expect(inboxItems.length).toBeGreaterThan(0);
    const unreadInbox = inboxItems.find((item) => item.readAt === null);
    expect(unreadInbox).toBeTruthy();
    const reads = await raceOneEvent(h.db, "inbox.updated", () => callTool("mark_inbox_read", {
      workspaceId: ws, inboxItemId: unreadInbox!.id,
    }));
    for (const markedRead of reads) {
      expect(markedRead.isError).toBe(false);
      expect((markedRead.payload.item as { readAt: string | null }).readAt).toBeTruthy();
    }

    const activity = await callTool("list_task_activity", { taskRef: task1.id });
    expect(activity.isError).toBe(false);
    const activityTypes = (
      activity.payload.items as Array<{ eventType: string }>
    ).map((item) => item.eventType);
    expect(activityTypes).toContain("task.comment.created");
    expect(activityTypes).toContain("task.comment.updated");
    expect(activityTypes).toContain("task.comment.deleted");
    expect(activityTypes).toContain("task.approval.requested");
    expect(activityTypes).toContain("task.approval.decided");
  });

  it("migrates v17 to v19 and preserves collaboration tables across encrypted backup/restore", async () => {
    const driver = targetDriver();
    const keyMaterial = parseBackupKeyMaterial(randomBytes(32).toString("hex"));
    const idGen = createSystemIdGenerator();
    const wsId = idGen.next("wks");
    const prjId = idGen.next("prj");
    const usrId = idGen.next("usr");
    const tskId = idGen.next("tsk");
    const cmtId = idGen.next("cmt");
    const aprId = idGen.next("apr");
    const ibxId = idGen.next("ibx");
    const nowIso = "2026-12-02T09:00:00.000Z";

    const seed = async (db: KyselyBackedDatabaseClient) => {
      await db.uow.run(async (repos) => {
        await repos.users.create({
          id: usrId,
          email: "mig20@example.com",
          displayName: "Migration User 20",
          createdAt: nowIso,
        });
        await repos.workspaces.create({
          id: wsId,
          slug: "mig-20",
          name: "Migration 20",
          createdAt: nowIso,
        });
        await repos.projects.create({
          id: prjId,
          workspaceId: wsId,
          kind: "general",
          visibility: "workspace",
          name: "Collab Migration",
          description: "",
          createdAt: nowIso,
        });
        await repos.tasks.create({
          id: tskId,
          workspaceId: wsId,
          projectId: prjId,
          parentTaskId: null,
          statusId: null,
          title: "Migrated Collab Task",
          description: "",
          assigneeId: usrId,
          createdBy: usrId,
          startOn: null,
          dueOn: "2026-12-05",
          position: 0,
          sortOrder: "a0",
          createdAt: nowIso,
        });
        await repos.taskComments.create({
          id: cmtId,
          workspaceId: wsId,
          taskId: tskId,
          authorUserId: usrId,
          body: "Migrated @mig20@example.com comment",
          mentionedUserIds: [usrId],
          createdAt: nowIso,
        });
        await repos.taskApprovals.create({
          id: aprId,
          workspaceId: wsId,
          taskId: tskId,
          requestedBy: usrId,
          approverUserId: usrId,
          requestNote: "Migrated approval",
          createdAt: nowIso,
        });
        await repos.inboxItems.create({
          id: ibxId,
          workspaceId: wsId,
          recipientUserId: usrId,
          kind: "mention",
          actorUserId: usrId,
          projectId: prjId,
          taskId: tskId,
          commentId: cmtId,
          approvalId: aprId,
          title: "Migrated inbox",
          bodyPreview: "Migrated preview",
          createdAt: nowIso,
        });
      });
    };

    const verify = async (db: KyselyBackedDatabaseClient) => {
      await db.uow.run(async (repos) => {
        const comment = await repos.taskComments.findById(cmtId);
        expect(comment?.body).toBe("Migrated @mig20@example.com comment");
        expect(comment?.mentionedUserIds).toEqual([usrId]);
        const approval = await repos.taskApprovals.findById(aprId);
        expect(approval?.status).toBe("pending");
        expect(approval?.requestNote).toBe("Migrated approval");
        const inbox = await repos.inboxItems.findById(ibxId);
        expect(inbox?.recipientUserId).toBe(usrId);
        expect(inbox?.taskId).toBe(tskId);
        expect(inbox?.commentId).toBe(cmtId);
        expect(inbox?.approvalId).toBe(aprId);
        const task = await repos.tasks.findById(tskId);
        expect(task?.title).toBe("Migrated Collab Task");
      });
    };

    if (driver === "sqlite") {
      const dir = mkdtempSync(join(tmpdir(), "prood-20-mig-sqlite-"));
      extraTempDirs.push(dir);
      const srcPath = join(dir, "src.sqlite");
      const dstPath = join(dir, "dst.sqlite");
      const bakPath = join(dir, "backup.proodbak");

      const srcDb = createSqliteDatabase({ filePath: srcPath });
      await srcDb.migrate({ targetVersion: 17 });
      const upgraded = await srcDb.migrate();
      expect(upgraded).toEqual({ appliedVersions: [18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });
      await seed(srcDb);

      const backup = await backupSqliteDatabase({
        sourcePath: srcPath,
        outputPath: bakPath,
        encryptionKey: keyMaterial,
        nextEpoch: idGen.next("epc"),
      });
      expect(backup.encrypted).toBe(true);
      await srcDb.close();

      const restored = await restoreSqliteDatabase({
        inputPath: bakPath,
        targetPath: dstPath,
        decryptionKey: keyMaterial,
        overwrite: true,
      });
      expect(restored.encrypted).toBe(true);
      const dstDb = createSqliteDatabase({ filePath: dstPath });
      try {
        await verify(dstDb);
      } finally {
        await dstDb.close();
      }
    } else {
      const databaseUrl = process.env.DATABASE_URL!;
      const srcSchema = `prood_20_src_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
      const dstSchema = `prood_20_dst_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
      extraSchemas.push(srcSchema, dstSchema);
      await createPostgresSchema(databaseUrl, srcSchema);
      await createPostgresSchema(databaseUrl, dstSchema);

      const srcDb = createPostgresDatabase({
        connectionString: databaseUrl,
        schema: srcSchema,
      });
      await srcDb.migrate({ targetVersion: 17 });
      const upgraded = await srcDb.migrate();
      expect(upgraded).toEqual({ appliedVersions: [18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });
      await seed(srcDb);

      const pgTmpDir = mkdtempSync(join(tmpdir(), "prood-20-pg-bak-"));
      extraTempDirs.push(pgTmpDir);
      const bakPath = join(pgTmpDir, "backup-pg.enc");
      const exported = await exportPostgresSchemaSnapshot({
        connectionString: databaseUrl,
        schema: srcSchema,
        outputPath: bakPath,
        encryptionKey: keyMaterial,
      });
      expect(exported.encrypted).toBe(true);
      await srcDb.close();

      const imported = await importPostgresSchemaSnapshot({
        connectionString: databaseUrl,
        schema: dstSchema,
        inputPath: bakPath,
        decryptionKey: keyMaterial,
      });
      expect(imported.encrypted).toBe(true);
      const dstDb = createPostgresDatabase({
        connectionString: databaseUrl,
        schema: dstSchema,
      });
      try {
        await verify(dstDb);
      } finally {
        await dstDb.close();
      }
    }
  });

  it("retains task activity after audit expiration and erases it on permanent deletion", async () => {
    const h = await createHarness();
    const owner = await signUpUser(h.app, "activity-retention@example.com", "Owner");
    await h.db.uow.run(async repos => {
      await repos.users.setInstanceAdmin(owner.userId, true, h.clock.now().toISOString());
    });
    const ws = await createWorkspace(h, owner.jar, "Activity retention") as WorkspaceId;
    const project = await createProject(h, owner.jar, ws, "Project");
    const task = await createTask(h, owner.jar, project, { title: "Original" });
    const marker = "activity" + randomBytes(10).toString("hex");
    const kept = await createTask(h, owner.jar, project, { title: "Surviving task" });
    const ids = createSystemIdGenerator();
    const eventId = ids.next("evt");
    await h.db.uow.run(repos => repos.outbox.append({
      id: ids.next("out"), eventId, schemaVersion: 1, workspaceId: ws, projectId: project as ProjectId,
      eventType: "task.updated", action: "task.update", outcome: "succeeded",
      actorUserId: owner.userId, actorType: "user", channel: "api",
      targetType: "project", targetId: project, reasonCode: null,
      payload: { taskIds: [task.id, kept.id], changes: { title: marker } },
      occurredAt: h.clock.now().toISOString(),
    }));
    const path = `/api/v1/tasks/${task.id}`;
    expect((await api(h, owner.jar, "PATCH", path, { title: marker, expectedVersion: task.version })).status).toBe(200);
    const history = async () => {
      const activity = await api<{ items: unknown[] }>(h, owner.jar, "GET", path + "/activity");
      const timeline = await api<{ page: { entries: unknown[] } }>(h, owner.jar, "GET", path + "/timeline?workspaceId=" + ws);
      expect(activity.status).toBe(200);
      expect(timeline.status).toBe(200);
      return [activity.data.items, timeline.data.page.entries];
    };
    const before = await history();
    for (const items of before) expect(JSON.stringify(items)).toContain("task.updated");
    const snapshots = () => h.db.kysely.selectFrom("task_activity_events").selectAll()
      .where("target_id", "=", task.id).orderBy("event_id").execute();
    const saved = await snapshots();
    expect(JSON.stringify(saved)).toContain(marker);
    await h.db.kysely.updateTable("outbox_events")
      .set({ delivery_status: "delivered", delivered_at: "2020-01-01T00:00:00.000Z" })
      .where(eb => eb.or([eb("target_id", "=", task.id), eb("event_id", "=", eventId)])).execute();
    expect(await h.db.uow.run(repos => repos.outbox.purgeDeliveredBefore!("2020-02-02T00:00:00.000Z")))
      .toBeGreaterThan(0);
    expect(await h.db.kysely.selectFrom("outbox_events").select("event_id")
      .where("target_id", "=", task.id).execute()).toEqual([]);
    expect(await snapshots()).toEqual(saved);
    expect(await history()).toEqual(before);
    await deleteTask(h, owner.jar, task.id);
    expect((await api(h, owner.jar, "DELETE", `/api/v1/workspaces/${ws}/trash/task/${task.id}`)).status).toBe(200);
    expect(await snapshots()).toEqual([]);
    expect(await tablesWithMarker(h, marker)).toEqual([]);
    const surviving = await api<{ items: { eventId: string }[] }>(h, owner.jar, "GET",
      `/api/v1/tasks/${kept.id}/activity`);
    expect(surviving.data.items.map(item => item.eventId)).toContain(eventId);
    const shared = await h.db.kysely.selectFrom("task_activity_events")
      .select("payload_json").where("event_id", "=", eventId).executeTakeFirstOrThrow();
    expect(JSON.parse(shared.payload_json)).toEqual({ taskIds: [kept.id] });
    expect(await h.db.uow.run(repos => repos.tasks.deleteById(kept.id as TaskPublicId))).toBe(true);
    expect(await h.db.kysely.selectFrom("task_activity_events").select("event_id")
      .where("workspace_id", "=", ws).execute()).toEqual([]);
    expect(await h.db.kysely.selectFrom("timeline_task_events").select("event_id")
      .where("workspace_id", "=", ws).execute()).toEqual([]);
  });

  it("scrubs bulk responses containing a purged task but keeps unrelated batches replayable", async () => {
    const h = await createHarness();
    const owner = await signUpUser(h.app, "bulk-purge@example.com", "Owner");
    await h.db.uow.run(async repos => {
      await repos.users.setInstanceAdmin(owner.userId, true, h.clock.now().toISOString());
    });
    const ws = await createWorkspace(h, owner.jar, "Bulk purge");
    const project = await createProject(h, owner.jar, ws, "Project");
    const marker = "purge" + randomBytes(10).toString("hex");
    const removed = await createTask(h, owner.jar, project, { title: marker, description: marker + " body" });
    const kept = await createTask(h, owner.jar, project, { title: "Keep" });
    const other = await createTask(h, owner.jar, project, { title: "Other" });
    const bulk = (taskIds: string[], idempotencyKey: string) =>
      api<{ idempotentReplay: boolean }>(h, owner.jar, "POST", `/api/v1/projects/${project}/tasks/bulk`,
        { action: "complete", taskIds, expectedVersions: Object.fromEntries(taskIds.map(id => [id, 1])), idempotencyKey });
    const mixed = () => bulk([kept.id, removed.id], "mixed");
    const unrelated = () => bulk([other.id], "unrelated");
    expect((await mixed()).status).toBe(200);
    expect((await unrelated()).status).toBe(200);
    const saved = () => h.db.kysely.selectFrom("idempotency_records")
      .select(["response_json", "request_fingerprint"]).where("target_type", "=", "bulk_task_operation")
      .where("idempotency_key", "=", "mixed").executeTakeFirstOrThrow();
    await deleteTask(h, owner.jar, removed.id);
    expect((await saved()).response_json).toContain(marker);
    expect((await api(h, owner.jar, "DELETE",
      `/api/v1/workspaces/${ws}/trash/task/${removed.id}`)).status).toBe(200);
    expect(await tablesWithMarker(h, marker)).toEqual([]);
    expect(await saved()).toEqual({ request_fingerprint: "purged", response_json: "{}" });
    const retry = await mixed();
    expect([404, 409]).toContain(retry.status);
    expect(retry.raw).not.toContain(marker);
    expect((await unrelated()).data.idempotentReplay).toBe(true);
  });

  it("revokes inherited project CSVs on child purge and leaves unrelated exports intact", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "purge-csv@example.com", "Owner");
    await h.db.uow.run(async repos => {
      await repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString());
    });
    const ws = await createWorkspace(h, admin.jar, "CSV");
    const project = await createProject(h, admin.jar, ws, "Shared");
    const other = await createProject(h, admin.jar, ws, "Other");
    const parent = await createTask(h, admin.jar, project, { title: "Parent" });
    const child = await createTask(h, admin.jar, project, {
      title: "Child", parentTaskId: parent.id, inheritParentProject: true,
    });
    const created = h.clock.now().toISOString();
    for (const id of [project, other]) {
      await h.db.kysely.insertInto("csv_export_jobs").values({
        id, workspace_id: ws, project_id: id, requested_by_user_id: admin.userId, token_hash: id,
        status: "ready", format: "csv", row_count: 1, byte_count: 5, csv_payload: "Child",
        expires_at: new Date(Date.parse(created)+300000).toISOString(),
        generated_at: created, downloaded_at: null, created_at: created,
      }).execute();
    }
    expect((await api(h, admin.jar, "DELETE", `/api/v1/tasks/${child.id}?expectedVersion=${child.version}`)).status).toBe(200);
    expect((await api(h, admin.jar, "DELETE",
      `/api/v1/workspaces/${ws}/trash/task/${child.id}`)).status).toBe(200);
    expect(await h.db.kysely.selectFrom("csv_export_jobs").select("id").execute()).toEqual([{ id: other }]);
    expect((await api(h, admin.jar, "GET", `/api/v1/tasks/${parent.id}`)).status).toBe(200);
  });

  it("schedules owned attachments (including cascaded task descendants and notes) for GC on permanent purge", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "purge-att-admin@example.com", "Purge Admin");
    await h.db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString());
    });
    const workspaceId = await createWorkspace(h, admin.jar, "Purge Attachments WS") as WorkspaceId;
    const projectId = await createProject(h, admin.jar, workspaceId, "Purge Project") as ProjectId;

    const marker = "erase" + randomBytes(10).toString("hex");
    const body = { title: marker + " parent", description: marker + " description" };
    const headers = { "Idempotency-Key": "purged-parent" };
    const parentRes = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${projectId}/tasks`,
      body, headers,
    );
    expect(parentRes.status).toBe(201);
    const parentTaskId = parentRes.data.task.id;

    const childRes = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${projectId}/tasks`,
      { title: marker + " child", parentTaskId },
    );
    expect(childRes.status).toBe(201);
    const childTaskId = childRes.data.task.id;

    const noteRes = await api<NoteResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${workspaceId}/notes`,
      { projectId, title: marker + " note" },
    );
    expect(noteRes.status).toBe(201);
    const noteId = noteRes.data.note.id;

    const edited = await api<NoteResponse>(h, admin.jar, "PATCH", `/api/v1/notes/${noteId}`, {
      title: marker + " note", expectedVersion: noteRes.data.note.version,
      docJson: JSON.stringify({ version: 1, id: noteId, title: marker + " note",
        blocks: [{ id: "b1", type: "paragraph", text: [{ text: marker + " content" }], props: {}, children: [] }] }),
    });
    expect(edited.status).toBe(200);
    expect((await api(h, admin.jar, "POST", `/api/v1/tasks/${childTaskId}/comments`,
      { body: marker + " comment" }, { "Idempotency-Key": "purged-comment" })).status).toBe(201);
    const storageDir = mkdtempSync(join(tmpdir(), "prood-20-purge-att-"));
    extraTempDirs.push(storageDir);
    const storage = createLocalFsAttachmentStorage({ rootDir: storageDir });
    const idGen = createSystemIdGenerator();

    const seedReadyAttachment = async (
      ownerType: "task" | "note",
      ownerId: string,
      filename: string,
    ) => {
      const attId = idGen.next("att");
      const storageKey = `${workspaceId}/${ownerType}/${ownerId}/${attId}.txt`;
      const bytes = new TextEncoder().encode(`payload:${filename}`);
      await storage.put(storageKey, bytes, { contentType: "text/plain" });
      const createdAt = h.clock.now().toISOString();
      await h.db.uow.run(async (repos) => {
        await repos.attachments.createUploading({
          id: attId,
          workspaceId: workspaceId as never,
          projectId: projectId as never,
          ownerType,
          ownerId,
          storageKey,
          filename,
          declaredMime: "text/plain",
          verifiedMime: "text/plain",
          isInlineImage: false,
          sizeBytes: bytes.byteLength,
          sha256: "0".repeat(64),
          uploadedBy: admin.userId,
          idempotencyActorId: null,
          idempotencyKey: null,
          createdAt,
        });
        await repos.attachments.markReadyFromUploading(attId, createdAt);
      });
      return { attId, storageKey };
    };

    const parentAtt = await seedReadyAttachment("task", parentTaskId, "parent.txt");
    const childAtt = await seedReadyAttachment("task", childTaskId, marker + ".txt");
    const noteAtt = await seedReadyAttachment("note", noteId, "note.txt");

    const created = h.clock.now().toISOString();
    const batchId = idGen.next("evt");
    const batchPayload = { taskIds: [parentTaskId, childTaskId], description: marker };
    await h.db.uow.run(async repos => {
      await repos.outbox.append({
        id: idGen.next("out"), eventId: batchId, schemaVersion: 1, workspaceId, projectId,
        eventType: "task.updated", action: "task.update", outcome: "succeeded",
        actorUserId: admin.userId, actorType: "user", channel: "api",
        targetType: "project", targetId: projectId, reasonCode: null,
        payload: batchPayload, occurredAt: created,
      });
      await repos.realtimeEvents.append({
        eventId: batchId, workspaceId, projectId, eventType: "task.updated",
        targetType: "project", targetId: projectId, payload: batchPayload,
        occurredAt: created, createdAt: created,
      });
    });
    await h.db.kysely.insertInto("idempotency_records").values({
      workspace_id: workspaceId, project_id: projectId, actor_user_id: admin.userId,
      operation: "convert", idempotency_key: "converted-message", target_type: "project_message",
      target_id: "message", response_json: JSON.stringify({ task: { id: childTaskId, title: marker } }),
      request_fingerprint: JSON.stringify({ title: marker }), created_at: created,
    }).execute();
    await h.db.kysely.insertInto("ai_proposals").values({
      id: "ai-test", workspace_id: workspaceId, project_id: projectId,
      actor_user_id: admin.userId, purpose: "task_summary", source_type: "task",
      source_id: childTaskId, title: marker, content_json: JSON.stringify({ text: marker }),
      status: "pending", saved_note_id: null, created_at: created, updated_at: created,
    }).execute();
    await h.db.kysely.insertInto("ai_proposals").values({
      id: "citation-test", workspace_id: workspaceId, project_id: projectId,
      actor_user_id: admin.userId, purpose: "search_assist", source_type: "workspace",
      source_id: workspaceId, title: marker,
      content_json: JSON.stringify({ citations: [{ entityType: "note", id: noteId, title: marker }] }),
      status: "pending", saved_note_id: null, created_at: created, updated_at: created,
    }).execute();
    await h.db.kysely.insertInto("csv_export_jobs").values({
      id: "csv-test", workspace_id: workspaceId, project_id: projectId,
      requested_by_user_id: admin.userId, token_hash: "csv-token", status: "ready",
      format: "csv", row_count: 1, byte_count: marker.length, csv_payload: marker,
      expires_at: new Date(Date.parse(created)+300000).toISOString(),
      generated_at: created, downloaded_at: null, created_at: created,
    }).execute();
    await h.db.kysely.insertInto("email_notifications").values({
      id: "email-test", workspace_id: workspaceId, project_id: projectId,
      recipient_user_id: admin.userId, kind: "comment", source_event_id: batchId,
      dedupe_key: "purge-mail", task_id: childTaskId, comment_id: null, approval_id: null,
      payload_json: JSON.stringify({ title: marker }), delivery_status: "pending",
      suppression_reason: null, attempts: 0, lease_owner: null, lease_token: null,
      lease_expires_at: null, next_attempt_at: created, sent_at: null, message_id: null,
      last_error: null, created_at: created, updated_at: created,
    }).execute();

    // Soft-delete parent task (cascades soft-delete to subtask) and note.
    const delTask = await api(h, admin.jar, "DELETE", `/api/v1/tasks/${parentTaskId}?expectedVersion=1`);
    expect(delTask.status).toBe(200);
    const delNote = await api(
      h,
      admin.jar,
      "DELETE",
      `/api/v1/notes/${noteId}`,
      { expectedVersion: edited.data.note.version },
    );
    expect(delNote.status).toBe(200);

    expect(await tablesWithMarker(h, marker)).toEqual(expect.arrayContaining([
      "tasks", "notes", "task_comments", "attachments", "idempotency_records",
      "ai_proposals", "business_event_data", "realtime_events", "csv_export_jobs", "email_notifications",
    ]));
    const sse = await connectSse(h, admin.jar, workspaceId);
    await sse.waitForFrame(ev => ev.event === "ready", "purge subscription");
    // Permanently purge parent task and note from Trash.
    const purgeTaskCall = () => api(
      h,
      admin.jar,
      "DELETE",
      `/api/v1/workspaces/${workspaceId}/trash/task/${parentTaskId}`,
    );
    const purgeTaskPair = await Promise.all([purgeTaskCall(), purgeTaskCall()]);
    expect(purgeTaskPair.map(r => r.status).sort()).toEqual([200, expect.toBeOneOf([404, 409])]);
    const purgeNote = await api(
      h,
      admin.jar,
      "DELETE",
      `/api/v1/workspaces/${workspaceId}/trash/note/${noteId}`,
    );
    expect(purgeNote.status).toBe(200);

    expect(await tablesWithMarker(h, marker)).toEqual([]);
    expect(await h.db.kysely.selectFrom("email_notifications").select("delivery_status")
      .where("id", "=", "email-test").executeTakeFirst()).toEqual({ delivery_status: "suppressed" });
    const audit = await h.db.kysely.selectFrom("outbox_events")
      .select(["payload_json", "delivery_status"]).where("event_id", "=", batchId).executeTakeFirstOrThrow();
    expect(audit.delivery_status).toBe("pending");
    expect(JSON.parse(audit.payload_json)).toMatchObject({ taskIds: [parentTaskId, childTaskId] });
    const replay = await api(h, admin.jar, "POST", `/api/v1/projects/${projectId}/tasks`, body, headers);
    expect([404, 409]).toContain(replay.status);
    expect(replay.raw).not.toContain(marker);
    for (const eventType of ["task.purged", "note.purged"]) {
      const frame = await sse.waitForFrame(ev =>
        (ev.data as { eventType?: string } | null)?.eventType === eventType, eventType);
      expect(JSON.stringify(frame.data)).not.toContain(marker);
    }
    expect(await tablesWithMarker(h, marker)).toEqual([]);
    expect(await readPurgePreflight(h.db)).toMatchObject({
      task: { residual: 0, noDirectHit: 1 }, note: { residual: 0, noDirectHit: 1 },
    });
    // All three attachments must now be in `deleting` status with `deletedAt` set.
    await h.db.uow.run(async (repos) => {
      for (const id of [parentAtt.attId, childAtt.attId, noteAtt.attId]) {
        const rec = await repos.attachments.findById(id);
        expect(rec?.uploadStatus).toBe("deleting");
        expect(rec?.deletedAt).not.toBeNull();
      }
    });

    // Running GC immediately reclaims all three rows and deletes their physical blobs.
    const gc = createAttachmentGcUseCase({
      uow: h.db.uow,
      storage,
      clock: h.clock,
    });
    const gcResult = await gc.runOnce({ sweepUnregistered: false });
    expect(gcResult.deletingPurged).toBe(3);

    await h.db.uow.run(async (repos) => {
      for (const id of [parentAtt.attId, childAtt.attId, noteAtt.attId]) {
        expect(await repos.attachments.findById(id)).toBeNull();
      }
    });
    for (const key of [parentAtt.storageKey, childAtt.storageKey, noteAtt.storageKey]) {
      expect(await storage.get(key)).toBeNull();
    }
  });

  it("returns caller's older pending approval on Home even when >200 newer approvals exist for other users", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "home-limit-admin@example.com", "Home Admin");
    await h.db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString());
    });
    const alice = await signUpUser(h.app, "home-limit-alice@example.com", "Alice");
    const bob = await signUpUser(h.app, "home-limit-bob@example.com", "Bob");

    const workspaceId = await createWorkspace(h, admin.jar, "Approval Scale WS");
    await addWorkspaceMember(h, workspaceId, alice.userId, "member");
    await addWorkspaceMember(h, workspaceId, bob.userId, "member");
    const publicProjectId = await createProject(h, admin.jar, workspaceId, "Public Project", "workspace");
    const privateProjectId = await createProject(h, admin.jar, workspaceId, "Private Project", "private");

    const aliceTaskRes = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${publicProjectId}/tasks`,
      { title: "Older Task For Alice" },
    );
    expect(aliceTaskRes.status).toBe(201);
    const bobTaskRes = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${privateProjectId}/tasks`,
      { title: "Private Task For Bob" },
    );
    expect(bobTaskRes.status).toBe(201);

    const idGen = createSystemIdGenerator();
    const aliceApprovalId = idGen.next("apr");
    await h.db.uow.run(async (repos) => {
      // Older approval assigned to Alice.
      await repos.taskApprovals.create({
        id: aliceApprovalId,
        workspaceId: workspaceId as never,
        taskId: aliceTaskRes.data.task.id,
        requestedBy: admin.userId,
        approverUserId: alice.userId,
        requestNote: "Older approval for Alice",
        createdAt: "2026-12-01T00:00:00.000Z",
      });
      // 210 newer approvals assigned to Bob in a private project Alice cannot read.
      for (let i = 0; i < 210; i += 1) {
        const ts = new Date(Date.parse("2026-12-02T00:00:00.000Z") + i * 1000).toISOString();
        await repos.taskApprovals.create({
          id: idGen.next("apr"),
          workspaceId: workspaceId as never,
          taskId: bobTaskRes.data.task.id,
          requestedBy: admin.userId,
          approverUserId: bob.userId,
          requestNote: `Newer approval ${i}`,
          createdAt: ts,
        });
      }
    });

    const homeRes = await api<HomeSummaryResponse>(
      h,
      alice.jar,
      "GET",
      `/api/v1/workspaces/${workspaceId}/home`,
    );
    expect(homeRes.status).toBe(200);
    expect(
      homeRes.data.pendingApprovalsForMe.some((a) => a.id === aliceApprovalId),
    ).toBe(true);
  });

  it("preserves approvalStatus on task mutation responses and SSE change snapshots", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "apr-snap-admin@example.com", "Snap Admin");
    await h.db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString());
    });
    const workspaceId = await createWorkspace(h, admin.jar, "Approval Snapshot WS");
    const projectId = await createProject(h, admin.jar, workspaceId, "Snapshot Project");

    const task1Res = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${projectId}/tasks`,
      { title: "Approved Task 1" },
    );
    expect(task1Res.status).toBe(201);
    const task1 = task1Res.data.task;

    const task2Res = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${projectId}/tasks`,
      { title: "Sibling Task 2" },
    );
    expect(task2Res.status).toBe(201);
    const task2 = task2Res.data.task;

    const reqApr = await api<TaskApprovalResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${task1.id}/approvals`,
      { approverUserId: admin.userId, note: "Sign off" },
    );
    expect(reqApr.status).toBe(201);

    const sse = await connectSse(h, admin.jar, workspaceId);
    await sse.waitForFrame((ev) => ev.event === "ready", "sse ready");

    // PATCH task title must retain approvalStatus = "pending" in both HTTP response and SSE payload.
    const patchRes = await api<TaskResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/tasks/${task1.id}`,
      { title: "Approved Task 1 Renamed", expectedVersion: task1.version },
    );
    expect(patchRes.status).toBe(200);
    expect(patchRes.data.task.approvalStatus).toBe("pending");

    const sseUpdated = await sse.waitForFrame(
      (ev) =>
        ev.event === "change" &&
        (ev.data as { eventType?: string; taskId?: string } | null)?.eventType === "task.updated" &&
        (ev.data as { taskId?: string } | null)?.taskId === task1.id,
      "sse task.updated",
    );
    expect(
      (sseUpdated.data as { task?: { approvalStatus?: string } } | null)?.task?.approvalStatus,
    ).toBe("pending");

    // Reordering task must also retain approvalStatus = "pending".
    const reorderRes = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${task1.id}/reorder`,
      {
        afterTaskId: task2.id,
        ...taskReorderPreconditions(patchRes.data.task, null, task2),
      },
    );
    expect(reorderRes.status).toBe(200);
    expect(reorderRes.data.task.approvalStatus).toBe("pending");
  });

  it("keeps comment #201 reachable after 200 existing comments on a task", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "cmt-201-admin@example.com", "Comment Admin");
    await h.db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString());
    });
    const workspaceId = await createWorkspace(h, admin.jar, "Comments Scale WS");
    const projectId = await createProject(h, admin.jar, workspaceId, "Comments Project");
    const taskRes = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${projectId}/tasks`,
      { title: "High Volume Discussion Task" },
    );
    expect(taskRes.status).toBe(201);
    const taskId = taskRes.data.task.id;

    const idGen = createSystemIdGenerator();
    await h.db.uow.run(async (repos) => {
      for (let i = 0; i < 200; i += 1) {
        const ts = new Date(Date.parse("2026-12-01T00:00:00.000Z") + i * 1000).toISOString();
        await repos.taskComments.create({
          id: idGen.next("cmt"),
          workspaceId: workspaceId as never,
          taskId,
          authorUserId: admin.userId,
          body: `Seeded comment #${i + 1}`,
          mentionedUserIds: [],
          createdAt: ts,
        });
      }
    });

    const post201 = await api<TaskCommentResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${taskId}/comments`,
      { body: "Brand new comment #201" },
    );
    expect(post201.status).toBe(201);

    const listRes = await api<TaskCommentListResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/tasks/${taskId}/comments`,
    );
    expect(listRes.status).toBe(200);
    expect(listRes.data.comments.length).toBe(201);
    expect(listRes.data.comments[200]?.id).toBe(post201.data.comment.id);
    expect(listRes.data.comments[200]?.body).toBe("Brand new comment #201");
  });

  it("allocates missing issue keys when restoring trashed tasks into a newly enabled dev project", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "dev-restore-admin@example.com", "Dev Restore Admin");
    await h.db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString());
    });
    const workspaceId = await createWorkspace(h, admin.jar, "Dev Restore WS");
    const wsSettings = await api(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/workspaces/${workspaceId}/settings`,
      {
        expectedUpdatedAt: (await api<{settings: {updatedAt: string}}>(h, admin.jar, "GET", `/api/v1/workspaces/${workspaceId}/settings`)).data.settings.updatedAt,
        devProjectsEnabled: true,
      },
    );
    expect(wsSettings.status).toBe(200);

    const projectId = await createProject(h, admin.jar, workspaceId, "Future Dev Project");
    const parentRes = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${projectId}/tasks`,
      { title: "Pre-Dev Parent Task" },
    );
    expect(parentRes.status).toBe(201);
    const parentId = parentRes.data.task.id;

    const childRes = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${projectId}/tasks`,
      { title: "Pre-Dev Child Task", parentTaskId: parentId },
    );
    expect(childRes.status).toBe(201);
    const childId = childRes.data.task.id;

    // Soft-delete while project is still general (no issue keys exist).
    const delRes = await api(h, admin.jar, "DELETE", `/api/v1/tasks/${parentId}?expectedVersion=1`);
    expect(delRes.status).toBe(200);

    // Enable dev mode on the project while the tasks are in Trash.
    const enableDev = await api(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${projectId}/dev-settings/enable`,
      { prefix: "RST" },
    );
    expect(enableDev.status).toBe(200);

    // Restore parent task (and same-batch child subtask) from Trash.
    const restoreResCall = () => api(
      h,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${workspaceId}/trash/task/${parentId}/restore`,
    );
    const restoreResPair = await Promise.all([restoreResCall(), restoreResCall()]);
    expect(restoreResPair.map(r => r.status).sort()).toEqual([200, 409]);

    // Both restored tasks must now have sequential RST-* issue keys and branch names.
    const getParent = await api<TaskResponse>(h, admin.jar, "GET", `/api/v1/tasks/${parentId}`);
    const getChild = await api<TaskResponse>(h, admin.jar, "GET", `/api/v1/tasks/${childId}`);
    expect(getParent.status).toBe(200);
    expect(getChild.status).toBe(200);
    expect(getParent.data.task.issueKey).toMatch(/^RST-\d+$/);
    expect(getParent.data.task.branchName).toMatch(/^rst-\d+$/);
    expect(getChild.data.task.issueKey).toMatch(/^RST-\d+$/);
    expect(getChild.data.task.branchName).toMatch(/^rst-\d+$/);
    expect(getParent.data.task.issueKey).not.toBe(getChild.data.task.issueKey);
  });

  it("keeps inbox archiving independent from read state and limits updates and counts to visible items", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "archive-owner@example.com", "Owner");
    const viewer = await signUpUser(h.app, "archive-viewer@example.com", "Viewer");
    await h.db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString());
    });
    const ws = await createWorkspace(h, admin.jar, "Inbox");
    const other = await createWorkspace(h, admin.jar, "Other");
    await addWorkspaceMember(h, ws, viewer.userId, "viewer");
    await addWorkspaceMember(h, other, viewer.userId, "viewer");
    const projectId = await createProject(h, admin.jar, ws, "Inbox project");
    const task = (await api<TaskResponse>(
      h, admin.jar, "POST", `/api/v1/projects/${projectId}/tasks`, { title: "Inbox task" },
    )).data.task;
    const idGen = createSystemIdGenerator();
    const first = idGen.next("ibx");
    const second = idGen.next("ibx");
    await h.db.uow.run(async (repos) => {
      for (const id of [first, second]) {
        await repos.inboxItems.create({
          id, workspaceId: task.workspaceId, recipientUserId: viewer.userId, kind: "mention",
          actorUserId: admin.userId, projectId: task.projectId, taskId: task.id,
          commentId: null, approvalId: null, title: "Mention", bodyPreview: "Private inbox",
          createdAt: h.clock.now().toISOString(),
        });
      }
    });
    const base = `/api/v1/workspaces/${ws}/inbox`;
    const list = async (query = "") => (await api<InboxListResponse>(h, viewer.jar, "GET", base + query)).data;
    const update = (action: string) => api<MarkInboxReadResponse>(
      h, viewer.jar, "POST", `${base}/${first}/${action}`,
    );
    const homeCount = async () => (await api<HomeSummaryResponse>(
      h, viewer.jar, "GET", `/api/v1/workspaces/${ws}/home`,
    )).data.unreadInboxCount;
    const detail = () => api<InboxItemResponse>(h, viewer.jar, "GET", `${base}/${first}`);

    expect((await list()).unreadCount).toBe(2);
    expect((await api(h, viewer.jar, "GET", base + "?archived=invalid")).status).toBe(400);
    expect((await api(h, admin.jar, "POST", `${base}/${first}/archive`)).status).toBe(404);
    expect((await api(h, viewer.jar, "POST", `/api/v1/workspaces/${other}/inbox/${first}/archive`)).status).toBe(404);
    const [one, two] = await Promise.all([update("archive"), update("archive")]);
    expect(one.data.item.archivedAt).toBeTruthy();
    expect(one.data).toEqual(two.data);
    expect(one.data.unreadCount).toBe(1);
    expect(await homeCount()).toBe(1);
    expect((await api<InboxUnreadCountResponse>(h, viewer.jar, "GET", base + "/unread-count")).data.unreadCount).toBe(1);
    expect((await api<InboxUnreadCountResponse>(h, admin.jar, "GET", base + "/unread-count")).data.unreadCount).toBe(0);
    expect((await list("?archived=false")).items.map(i => i.id)).toEqual([second]);
    const archived = await list("?archived=true");
    expect(archived.items).toEqual([one.data.item]);
    expect(archived.unreadCount).toBe(1);
    expect(await h.db.kysely.selectFrom("outbox_events").select("event_id")
      .where("action", "=", "inbox.archive").where("target_id", "=", first).execute()).toHaveLength(1);

    const all = await raceOneEvent(h.db, "inbox.updated", () =>
      api<MarkAllInboxReadResponse>(h, viewer.jar, "POST", base + "/read-all"));
    expect(all.map(r => r.data.updatedCount).sort()).toEqual([0, 1]);
    for (const result of all) expect(result).toMatchObject({ status: 200, data: { unreadCount: 0 } });
    expect((await detail()).data.item.readAt).toBeNull();
    expect((await list("?archived=true")).unreadCount).toBe(0);
    expect(await homeCount()).toBe(0);
    for (const [action, unreadCount] of [["unarchive", 1], ["read", 0], ["unread", 1]] as const) {
      const results = await raceOneEvent(h.db, "inbox.updated", () => update(action));
      for (const result of results) expect(result).toMatchObject({ status: 200, data: { unreadCount } });
    }
    expect((await update("unread")).data.item.readAt).toBeNull();
    await Promise.all([update("archive"), update("read")]);
    const archivedRead = (await detail()).data.item;
    expect(archivedRead.readAt).toBeTruthy();
    expect(archivedRead.archivedAt).toBeTruthy();
    expect((await update("unread")).data.unreadCount).toBe(0);
    await h.db.uow.run(async repos => {
      expect(await repos.inboxItems.countUnread(task.workspaceId, viewer.userId)).toBe(0);
      expect(await repos.inboxItems.markAllRead({
        workspaceId: task.workspaceId, recipientUserId: viewer.userId, readAt: h.clock.now().toISOString(),
      })).toBe(0);
    });

    await api(h, admin.jar, "PATCH", `/api/v1/projects/${projectId}`, { expectedVersion: 1, visibility: "private" });
    expect((await list("?archived=true")).items).toEqual([]);
    expect((await detail()).status).toBe(404);
    for (const action of ["read", "unread", "archive", "unarchive"]) {
      const verifyInboxAction = await guardRejectedWrite(h.db, ["inbox_items"], null);
      expect((await update(action)).status).toBe(404);
      await verifyInboxAction();
    }
    await api(h, admin.jar, "PATCH", `/api/v1/projects/${projectId}`, { expectedVersion: 2, visibility: "workspace" });
    expect((await update("unarchive")).data).toMatchObject({
      item: { archivedAt: null, readAt: null }, unreadCount: 1,
    });

    // A recipient resuming an SSE stream cannot replay inbox metadata about
    // a task moved to a private project after their last cursor.
    const realtime = createRealtimeUseCases({ uow: h.db.uow, clock: h.clock, idGenerator: idGen });
    const actor: AuditActorContext = { userId: viewer.userId, actorType: "user", channel: "web" };
    const sub = await realtime.openSubscription(actor, task.workspaceId);
    if (!sub.ok) throw new Error("Failed to open viewer subscription");
    expect((await update("archive")).status).toBe(200);
    const privateProject = await createProject(h, admin.jar, ws, "Private project", "private");
    const moved = await api<TaskResponse>(h, admin.jar, "POST", `/api/v1/tasks/${task.id}/move`, {
      projectId: privateProject, expectedVersion: task.version,
    });
    expect(moved.status).toBe(200);
    const replay = await realtime.pollSubscription(actor, task.workspaceId, sub.parsedCursor);
    if (replay.status !== "ok") throw new Error("Failed to replay viewer subscription");
    expect(replay.items.filter(e =>
      e.type === "change" && e.eventType === "inbox.updated" &&
      (e.inboxItemId === first || e.inboxItemId === second || e.taskId === task.id),
    )).toEqual([]);
  });

  it("paginates inbox beyond 500 notifications so older unread items and totals remain accurate", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "ibx-501-admin@example.com", "Inbox Scale Admin");
    const alice = await signUpUser(h.app, "ibx-501-alice@example.com", "Inbox Scale Alice");
    await h.db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString());
    });
    const workspaceId = await createWorkspace(h, admin.jar, "Inbox Scale WS");
    await addWorkspaceMember(h, workspaceId, alice.userId, "member");
    const projectId = await createProject(h, admin.jar, workspaceId, "Inbox Scale Project");
    const taskRes = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${projectId}/tasks`,
      { title: "Inbox Scale Task" },
    );
    expect(taskRes.status).toBe(201);
    const taskId = taskRes.data.task.id;

    const idGen = createSystemIdGenerator();
    const olderUnreadId = idGen.next("ibx");
    await h.db.uow.run(async (repos) => {
      // 1 older UNREAD mention.
      await repos.inboxItems.create({
        id: olderUnreadId,
        workspaceId: workspaceId as never,
        recipientUserId: alice.userId,
        kind: "mention",
        actorUserId: admin.userId,
        projectId: projectId as never,
        taskId,
        commentId: null,
        approvalId: null,
        title: "Older unread mention",
        bodyPreview: "Must stay visible past 500 newer items",
        createdAt: "2026-12-01T00:00:00.000Z",
      });
      // 510 newer READ notifications.
      for (let i = 0; i < 510; i += 1) {
        const ts = new Date(Date.parse("2026-12-02T00:00:00.000Z") + i * 1000).toISOString();
        const item = await repos.inboxItems.create({
          id: idGen.next("ibx"),
          workspaceId: workspaceId as never,
          recipientUserId: alice.userId,
          kind: "mention",
          actorUserId: admin.userId,
          projectId: projectId as never,
          taskId,
          commentId: null,
          approvalId: null,
          title: `Newer read notification #${i}`,
          bodyPreview: "Already read",
          createdAt: ts,
        });
        await repos.inboxItems.updateState({
          id: item.id,
          workspaceId: item.workspaceId,
          recipientUserId: alice.userId,
          change: { readAt: ts },
        });
      }
    });

    const inboxRes = await api<InboxListResponse>(
      h,
      alice.jar,
      "GET",
      `/api/v1/workspaces/${workspaceId}/inbox`,
    );
    expect(inboxRes.status).toBe(200);
    expect(inboxRes.data.items.length).toBe(100);
    expect(inboxRes.data.unreadCount).toBe(1);
    const seen = new Set(inboxRes.data.items.map(item => item.id));
    let firstAfterCursor: InboxListResponse["items"][number] | undefined;
    let page = inboxRes.data;
    for (let i = 0; i < 5; i++) {
      expect(page.hasMore).toBe(true);
      expect(page.nextCursor).toBeTruthy();
      const next = await api<InboxListResponse>(h, alice.jar, "GET",
        `/api/v1/workspaces/${workspaceId}/inbox?limit=200&cursor=${encodeURIComponent(page.nextCursor!)}`);
      expect(next.status).toBe(200);
      page = next.data;
      if (i === 0) firstAfterCursor = page.items[0];
      expect(page.items.length).toBe(i < 4 ? 100 : 11);
      for (const item of page.items) seen.add(item.id);
    }
    expect(page.hasMore).toBe(false);
    expect(seen.size).toBe(511);
    expect(seen.has(olderUnreadId)).toBe(true);

    const callTool = await createCollaborationCaller(h, alice.userId, "ibx-501-alice@example.com", "Inbox Scale Alice");
    const first = await callTool("list_inbox", { workspaceId });
    expect(first.isError).toBe(false);
    expect(first.payload.items).toEqual(inboxRes.data.items);
    expect(first.payload.nextCursor).toBe(inboxRes.data.nextCursor);
    const second = await callTool("list_inbox", { workspaceId, cursor: first.payload.nextCursor, limit: 1 });
    expect(second.isError).toBe(false);
    expect(second.payload.items).toHaveLength(1);
    expect(second.payload.items).toEqual([firstAfterCursor]);
    expect(second.payload.hasMore).toBe(true);
    expect(second.payload.unreadCount).toBe(1);

    const homeRes = await api<HomeSummaryResponse>(
      h,
      alice.jar,
      "GET",
      `/api/v1/workspaces/${workspaceId}/home`,
    );
    expect(homeRes.status).toBe(200);
    expect(homeRes.data.unreadInboxCount).toBe(1);
  });

  it("keeps tasks in Done without timestamps in Home overdue and due-soon lists", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "home-done-admin@example.com", "Home Done Admin");
    await h.db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString());
    });
    const workspaceId = await createWorkspace(h, admin.jar, "Home Done Status WS", "UTC");
    const projectId = await createProject(h, admin.jar, workspaceId, "Done Status Project");

    const statuses = await h.db.uow.run((repos) =>
      repos.statuses.listByProject(projectId as never),
    );
    const doneStatus = statuses.find((s) => s.category === "done");
    expect(doneStatus).toBeDefined();

    // Create an overdue task and a due-soon task assigned to admin.
    const overdueDoneRes = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${projectId}/tasks`,
      {
        title: "Overdue Done By Status Only",
        assigneeId: admin.userId,
        dueOn: "2026-12-01",
      },
    );
    expect(overdueDoneRes.status).toBe(201);

    const dueSoonDoneRes = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${projectId}/tasks`,
      {
        title: "Due Soon Done By Status Only",
        assigneeId: admin.userId,
        dueOn: "2026-12-03",
      },
    );
    expect(dueSoonDoneRes.status).toBe(201);

    const openDueSoonRes = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${projectId}/tasks`,
      {
        title: "Still Open Due Soon",
        assigneeId: admin.userId,
        dueOn: "2026-12-03",
      },
    );
    expect(openDueSoonRes.status).toBe(201);

    // Move first two tasks to done status WITHOUT setting completedAt.
    for (const t of [overdueDoneRes.data.task, dueSoonDoneRes.data.task]) {
      const patch = await api<TaskResponse>(
        h,
        admin.jar,
        "PATCH",
        `/api/v1/tasks/${t.id}`,
        { statusId: doneStatus!.id, expectedVersion: t.version },
      );
      expect(patch.status).toBe(200);
      expect(patch.data.task.completedAt).toBeNull();
    }

    const homeRes = await api<HomeSummaryResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/workspaces/${workspaceId}/home?asOfDate=2026-12-02`,
    );
    expect(homeRes.status).toBe(200);
    expect(homeRes.data.myOverdueTasks.map((t) => t.id)).toEqual([overdueDoneRes.data.task.id]);
    expect(homeRes.data.myTasksDueSoon.map((t) => t.id).sort()).toEqual([
      dueSoonDoneRes.data.task.id, openDueSoonRes.data.task.id,
    ].sort());
  });

  it("rejects restoring a child task when a grandparent was deleted in a separate batch (G -> P -> C)", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "gpc-restore-admin@example.com", "GPC Admin");
    await h.db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString());
    });
    const workspaceId = await createWorkspace(h, admin.jar, "GPC Restore WS");
    const projectId = await createProject(h, admin.jar, workspaceId, "GPC Project");

    const gRes = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${projectId}/tasks`,
      { title: "Grandparent G" },
    );
    expect(gRes.status).toBe(201);
    const gId = gRes.data.task.id;

    const pRes = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${projectId}/tasks`,
      { title: "Parent P", parentTaskId: gId },
    );
    expect(pRes.status).toBe(201);
    const pId = pRes.data.task.id;

    const cRes = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${projectId}/tasks`,
      { title: "Child C", parentTaskId: pId },
    );
    expect(cRes.status).toBe(201);
    const cId = cRes.data.task.id;

    // Batch 1: delete P (deletes P and C together).
    expect((await api(h, admin.jar, "DELETE", `/api/v1/tasks/${pId}?expectedVersion=1`)).status).toBe(200);
    // Batch 2: delete G separately.
    expect((await api(h, admin.jar, "DELETE", `/api/v1/tasks/${gId}?expectedVersion=1`)).status).toBe(200);

    // Restoring P must fail with 409 because G is deleted in another batch.
    const restoreP = await api(
      h,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${workspaceId}/trash/task/${pId}/restore`,
    );
    expect(restoreP.status).toBe(409);

    // Restoring C must ALSO fail with 409 (must walk past same-batch P to check G).
    const restoreC = await api(
      h,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${workspaceId}/trash/task/${cId}/restore`,
    );
    expect(restoreC.status).toBe(409);

    // Restoring G first succeeds, and then restoring C (and its batch partner P) succeeds.
    const restoreG = await api(
      h,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${workspaceId}/trash/task/${gId}/restore`,
    );
    expect(restoreG.status).toBe(200);
    const restoreCAfterG = await api(
      h,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${workspaceId}/trash/task/${cId}/restore`,
    );
    expect(restoreCAfterG.status).toBe(200);
  });

  it("serializes concurrent parent deletion and child restoration without leaving an active child under a deleted parent", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "race-restore-admin@example.com", "Race Admin");
    await h.db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString());
    });
    const workspaceId = await createWorkspace(h, admin.jar, "Race Restore WS");
    const projectId = await createProject(h, admin.jar, workspaceId, "Race Project");

    for (let round = 0; round < 5; round += 1) {
      const parentRes = await api<TaskResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/projects/${projectId}/tasks`,
        { title: `Race Parent ${round}` },
      );
      expect(parentRes.status).toBe(201);
      const parentId = parentRes.data.task.id;

      const childRes = await api<TaskResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/projects/${projectId}/tasks`,
        { title: `Race Child ${round}`, parentTaskId: parentId },
      );
      expect(childRes.status).toBe(201);
      const childId = childRes.data.task.id;

      // Soft-delete only the child first.
      expect((await api(h, admin.jar, "DELETE", `/api/v1/tasks/${childId}?expectedVersion=1`)).status).toBe(200);

      // Concurrently delete the active parent and restore the deleted child.
      const [delParent, restoreChild] = await Promise.all([
        api(h, admin.jar, "DELETE", `/api/v1/tasks/${parentId}?expectedVersion=1`),
        api(
          h,
          admin.jar,
          "POST",
          `/api/v1/workspaces/${workspaceId}/trash/task/${childId}/restore`,
        ),
      ]);
      expect(delParent.status).toBe(200);
      expect([200, 409]).toContain(restoreChild.status);

      // Post-condition invariant: parent is deleted, so child MUST also be deleted (never orphaned active under deleted parent).
      await h.db.uow.run(async (repos) => {
        const parentRow = await repos.tasks.findByIdIncludingDeleted(parentId);
        const childRow = await repos.tasks.findByIdIncludingDeleted(childId);
        expect(parentRow?.deletedAt).not.toBeNull();
        expect(childRow?.deletedAt).not.toBeNull();
      });
    }
  });
});
