import { fixtureWrite } from "../fixture-submission.js";
import { guardRejectedWrite, taskTargets } from "./rejected-write.js";
import { grantTestClient } from "../grant-mcp.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createRealtimeUseCases,
  createSystemIdGenerator,
  createWorkUseCases,
} from "@prood/application";
import type {
  ApiErrorResponse,
  BulkTaskEditResponse,
  CreateWorkspaceResponse,
  DbDriverKind,
  ProjectResponse,
  ProjectSectionResponse,
  TaskListResponse,
  TaskResponse,
  TaskTimelineListResponse,
  TrashListResponse,
} from "@prood/contracts";
import type {
  AuditActorContext,
  ProjectId,
  StatusId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createProodMcpServer } from "@prood/integration-mcp-sdk";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";

const AUTH_SECRET = "prood-stage45-29b-bulk-task-secret-32";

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

interface Harness {
  driver: DbDriverKind;
  db: KyselyBackedDatabaseClient;
  app: ReturnType<typeof createApp>;
  realtimeHub: ReturnType<typeof createRealtimeHub>;
  work: ReturnType<typeof createWorkUseCases>;
  clock: {
    now: () => Date;
    set: (iso: string) => void;
  };
  close(): Promise<void>;
}

const activeHarnesses: Harness[] = [];
const activeSseClients: SseClientHandle[] = [];

afterEach(async () => {
  for (const client of activeSseClients.splice(0)) client.close();
  while (activeHarnesses.length > 0) {
    await activeHarnesses.pop()!.close();
  }
});

async function createHarness(options?: {
  maxBufferedBytes?: number;
}): Promise<Harness> {
  const driver = targetDriver();
  let currentNow = new Date("2026-12-06T15:00:00.000Z");
  const clock = {
    now: () => new Date(currentNow.getTime()),
    set: (iso: string) => {
      currentNow = new Date(iso);
    },
  };

  let db: KyselyBackedDatabaseClient;
  let tempDir: string | null = null;
  let schemaName: string | null = null;

  if (driver === "sqlite") {
    tempDir = mkdtempSync(join(tmpdir(), "prood-29b-sqlite-"));
    db = createSqliteDatabase({ filePath: join(tempDir, "prood.sqlite") });
  } else {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required for PROOD_TEST_DB=postgres");
    }
    schemaName = `prood_29b_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
    await createPostgresSchema(databaseUrl, schemaName);
    db = createPostgresDatabase({
      connectionString: databaseUrl,
      schema: schemaName,
    });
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
  const app = createApp({
    clock,
    dbHealth: { driver, ping: () => db.ping() },
    uow: db.uow,
    idGenerator,
    auth,
    trustedOrigins: ["http://prood.test"],
    realtimeHub,
    realtime: {
      pollIntervalMs: 30,
      heartbeatIntervalMs: 15_000,
      ...(options?.maxBufferedBytes !== undefined
        ? { maxBufferedBytes: options.maxBufferedBytes }
        : {}),
    },
  });
  const work = createWorkUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
  });

  const harness: Harness = {
    driver,
    db,
    app,
    realtimeHub,
    work,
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
    headers: {
      origin: "http://prood.test",
      "content-type": "application/json",
    },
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
    data: (raw ? JSON.parse(raw) : null) as T,
  };
}

async function createWorkspace(
  h: Harness,
  actor: { jar: CookieJar; userId: UserId },
  name: string,
): Promise<WorkspaceId> {
  await h.db.uow.run(async (repos) => {
    await repos.users.setInstanceAdmin(
      actor.userId,
      true,
      h.clock.now().toISOString(),
    );
  });
  const res = await api<CreateWorkspaceResponse>(
    h,
    actor.jar,
    "POST",
    "/api/v1/workspaces",
    { name, timezone: "Asia/Tokyo" },
  );
  expect(res.status).toBe(201);
  return res.data.workspace.id;
}

async function createProject(
  h: Harness,
  jar: CookieJar,
  workspaceId: WorkspaceId,
  name: string,
  visibility: "workspace" | "private" = "workspace",
) {
  const res = await api<ProjectResponse>(
    h,
    jar,
    "POST",
    `/api/v1/workspaces/${workspaceId}/projects`,
    { name, visibility, kind: "general" },
  );
  expect(res.status).toBe(201);
  return res.data.project;
}

async function addWorkspaceMember(
  h: Harness,
  workspaceId: WorkspaceId,
  userId: UserId,
  role: "admin" | "member" | "viewer" = "member",
): Promise<void> {
  await h.db.uow.run(async (repos) => {
    await repos.memberships.create({
      id: createSystemIdGenerator().next("mbr"),
      workspaceId,
      userId,
      role,
      createdAt: h.clock.now().toISOString(),
    });
  });
}

async function setWorkspaceRole(
  h: Harness,
  workspaceId: WorkspaceId,
  userId: UserId,
  role: "admin" | "member" | "viewer",
): Promise<void> {
  await h.db.kysely
    .updateTable("workspace_memberships")
    .set({ role })
    .where("workspace_id", "=", workspaceId)
    .where("user_id", "=", userId)
    .execute();
}

async function setProjectMembership(
  h: Harness,
  projectId: ProjectId,
  userId: UserId,
  role: "admin" | "member" | "viewer",
): Promise<void> {
  await h.db.uow.run(async (repos) => {
    await repos.projects.upsertMembership({
      id: createSystemIdGenerator().next("mbr"),
      projectId,
      userId,
      role,
      createdAt: h.clock.now().toISOString(),
    });
  });
}

async function connectSse(
  h: Harness,
  jar: CookieJar,
  workspaceId: WorkspaceId,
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
            const value = rawValue.startsWith(" ")
              ? rawValue.slice(1)
              : rawValue;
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
              // keep raw string
            }
            frames.push({ id, event, data: parsed });
            notify();
          }
        }
      }
    } catch {
      // stream aborted
    } finally {
      closed = true;
      notify();
    }
  })();

  const handle: SseClientHandle = {
    frames,
    async waitForFrame(predicate, label, timeoutMs = 4000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const match = frames.find(predicate);
        if (match) return match;
        if (closed) break;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            const idx = waiters.indexOf(onNotify);
            if (idx >= 0) waiters.splice(idx, 1);
            resolve();
          }, 50);
          const onNotify = () => {
            clearTimeout(timer);
            resolve();
          };
          waiters.push(onNotify);
        });
      }
      throw new Error(
        `Timed out waiting for SSE frame (${label}). Seen: ${JSON.stringify(frames)}`,
      );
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

describe(`Stage 4.5 PR 29b Bulk Task Edit API contracts (${process.env.PROOD_TEST_DB ?? "unset"})`, () => {
  it("supports all 6 bulk actions, descendant deletion, reopen status preservation, notifications, aggregate audit, and per-task SSE", async () => {
    const h = await createHarness();
    const owner = await signUpUser(h.app, "owner-29b@example.com", "Owner 29b");
    const member = await signUpUser(h.app, "member-29b@example.com", "Member 29b");
    const outsider = await signUpUser(h.app, "outsider-29b@example.com", "Outsider 29b");
    const wsId = await createWorkspace(h, owner, "Bulk Edit WS");
    await addWorkspaceMember(h, wsId, member.userId, "member");
    await addWorkspaceMember(h, wsId, outsider.userId, "viewer");

    const project = await createProject(h, owner.jar, wsId, "Bulk Public Project");
    const prjId = project.id;
    const doneStatus = project.statuses.find((s) => s.category === "done")!;
    const firstOpenStatus = [...project.statuses]
      .sort((a, b) => a.position - b.position)
      .find((s) => s.category !== "done")!;

    const privateProject = await createProject(
      h,
      owner.jar,
      wsId,
      "Bulk Private Project",
      "private",
    );

    const secA = (
      await api<ProjectSectionResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjId}/sections`,
        { name: "Sprint A" },
      )
    ).data.section.id;

    const t1 = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjId}/tasks`, {
        title: "Bulk Task 1",
      })
    ).data.task;
    const t2 = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjId}/tasks`, {
        title: "Bulk Task 2",
      })
    ).data.task;
    const sub2 = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjId}/tasks`, {
        title: "Bulk Subtask 2",
        parentTaskId: t2.id,
      })
    ).data.task;

    const memberSse = await connectSse(h, member.jar, wsId);
    const outsiderSse = await connectSse(h, outsider.jar, wsId);
    await memberSse.waitForFrame(
      (f) => (f.data as { type?: string }).type === "ready",
      "member ready",
    );
    await outsiderSse.waitForFrame(
      (f) => (f.data as { type?: string }).type === "ready",
      "outsider ready",
    );

    // 1. setSection (with subtask + parent) -> emits 1 outbox row & per-task SSE task.updated
    const setSecRes = await api<BulkTaskEditResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${prjId}/tasks/bulk`,
      { action: "setSection", taskIds: [t1.id, t2.id], expectedVersions: { [t1.id]: t1.version, [t2.id]: t2.version }, sectionId: secA },
    );
    expect(setSecRes.status).toBe(200);
    expect(setSecRes.data.affectedCount).toBe(2);
    expect(setSecRes.data.tasks?.map((t) => t.sectionId)).toEqual([secA, secA]);

    for (const id of [t1.id, t2.id]) {
      await memberSse.waitForFrame((f) => {
        const data = f.data as {
          eventType?: string;
          taskId?: string;
          task?: { sectionId?: string | null };
        };
        return (
          data.eventType === "task.updated" &&
          data.taskId === id &&
          data.task?.sectionId === secA
        );
      }, `sse setSection ${id}`);
    }

    // Verify 1 aggregate outbox event (not N per-task events).
    const secOutboxRows = await h.db.kysely
      .selectFrom("outbox_events")
      .selectAll()
      .where("project_id", "=", prjId)
      .where("event_type", "=", "task.bulk_updated")
      .execute();
    expect(secOutboxRows).toHaveLength(1);
    expect(secOutboxRows[0]?.action).toBe("task.bulk_update");

    // 2. Completion and reopening are independent of the workflow.
    const setStatusRes = await api<BulkTaskEditResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${prjId}/tasks/bulk`,
      { action: "setStatus", taskIds: [t1.id, t2.id], expectedVersions: Object.fromEntries(setSecRes.data.tasks!.map(t => [t.id, t.version])), statusId: doneStatus.id },
    );
    expect(setStatusRes.status).toBe(200);
    expect(setStatusRes.data.tasks?.map((t) => t.statusId)).toEqual([
      doneStatus.id,
      doneStatus.id,
    ]);
    expect(setStatusRes.data.tasks?.map(t => t.completedAt)).toEqual([null, null]);
    const completeRes = await api<BulkTaskEditResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${prjId}/tasks/bulk`,
      { action: "complete", taskIds: [t1.id, t2.id], expectedVersions: Object.fromEntries(setStatusRes.data.tasks!.map(t => [t.id, t.version])) },
    );
    expect(completeRes.status).toBe(200);
    expect(completeRes.data.tasks?.every((t) => t.completedAt !== null)).toBe(true);

    const reopenRes = await api<BulkTaskEditResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${prjId}/tasks/bulk`,
      { action: "reopen", taskIds: [t1.id, t2.id], expectedVersions: Object.fromEntries(completeRes.data.tasks!.map(t => [t.id, t.version])) },
    );
    expect(reopenRes.status).toBe(200);
    expect(reopenRes.data.tasks?.every((t) => t.completedAt === null)).toBe(true);
    expect(reopenRes.data.tasks?.map((t) => t.statusId)).toEqual([
      doneStatus.id, doneStatus.id,
    ]);

    // 3. setAssignee -> updates assignee and enqueues task_assigned email notifications
    const assignRes = await api<BulkTaskEditResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/projects/${prjId}/tasks/bulk`,
      {
        action: "setAssignee",
        taskIds: [t1.id, t2.id], expectedVersions: Object.fromEntries(reopenRes.data.tasks!.map(t => [t.id, t.version])),
        assigneeId: member.userId,
      },
    );
    expect(assignRes.status).toBe(200);
    expect(assignRes.data.tasks?.map((t) => t.assigneeId)).toEqual([
      member.userId,
      member.userId,
    ]);

    const notifs = await h.db.kysely
      .selectFrom("email_notifications")
      .selectAll()
      .where("recipient_user_id", "=", member.userId)
      .execute();
    expect(notifs.length).toBeGreaterThanOrEqual(2);

    // Clear assignee & section cleanly with null
    const unassignRes = await api<BulkTaskEditResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/projects/${prjId}/tasks/bulk`,
      { action: "setAssignee", taskIds: [t1.id], expectedVersions: { [t1.id]: assignRes.data.tasks!.find(t => t.id === t1.id)!.version }, assigneeId: null },
    );
    expect(unassignRes.status).toBe(200);
    expect(unassignRes.data.tasks?.[0]?.assigneeId).toBeNull();

    // Private project bulk edit must never leak to outsider SSE stream.
    const privTask = (
      await api<TaskResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${privateProject.id}/tasks`,
        { title: "Secret Task" },
      )
    ).data.task;
    const privBulk = await api<BulkTaskEditResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/projects/${privateProject.id}/tasks/bulk`,
      { action: "complete", taskIds: [privTask.id], expectedVersions: { [privTask.id]: privTask.version } },
    );
    expect(privBulk.status).toBe(200);

    // 4. delete action cascades subtree without duplicating requested parent+child IDs
    const delRes = await api<BulkTaskEditResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/projects/${prjId}/tasks/bulk`,
      { action: "delete", taskIds: [t1.id, t2.id], expectedVersions: { [t1.id]: unassignRes.data.tasks![0]!.version, [t2.id]: assignRes.data.tasks!.find(task => task.id === t2.id)!.version } },
    );
    expect(delRes.status).toBe(200);
    expect(delRes.data.affectedCount).toBe(3);
    expect(delRes.data.deletedTaskIds).toEqual([t1.id, t2.id]);
    expect(delRes.data.deletedDescendantIds).toEqual([sub2.id]);
    expect(delRes.data.deletedBatchId).toMatch(/^del_/);

    for (const id of [t1.id, t2.id, sub2.id]) {
      await memberSse.waitForFrame((f) => {
        const data = f.data as { eventType?: string; taskId?: string };
        return data.eventType === "task.deleted" && data.taskId === id;
      }, `sse bulk delete ${id}`);
    }

    const listAfter = await api<TaskListResponse>(
      h,
      owner.jar,
      "GET",
      `/api/v1/projects/${prjId}/tasks`,
    );
    expect(listAfter.data.tasks).toHaveLength(0);

    const trashRes = await api<TrashListResponse>(
      h,
      owner.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/trash`,
    );
    expect(trashRes.status).toBe(200);
    expect(trashRes.data.items.map((t) => t.id).sort()).toEqual(
      [t1.id, t2.id, sub2.id].sort(),
    );

    // Confirm outsider never saw private project task event.
    expect(
      outsiderSse.frames.some(
        (f) =>
          (f.data as { projectId?: string; taskId?: string }).projectId ===
            privateProject.id ||
          (f.data as { taskId?: string }).taskId === privTask.id,
      ),
    ).toBe(false);
  });

  it("enforces closed DTOs, bounds, atomicity on foreign/deleted/inherited targets, and non-leakage (SEC-08)", async () => {
    const h = await createHarness();
    const owner = await signUpUser(h.app, "owner-sec@example.com", "Owner Sec");
    const member = await signUpUser(h.app, "member-sec@example.com", "Member Sec");
    const outsider = await signUpUser(h.app, "outsider-sec@example.com", "Outsider Sec");
    const wsId = await createWorkspace(h, owner, "Security Bulk WS");
    await addWorkspaceMember(h, wsId, member.userId, "member");
    await addWorkspaceMember(h, wsId, outsider.userId, "viewer");

    const prjA = await createProject(h, owner.jar, wsId, "Project A");
    const prjPriv = await createProject(h, owner.jar, wsId, "Project Priv", "private");

    const a1 = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjA.id}/tasks`, {
        title: "A1",
      })
    ).data.task;
    const a2 = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjA.id}/tasks`, {
        title: "A2",
      })
    ).data.task;
    const privTask = (
      await api<TaskResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjPriv.id}/tasks`,
        { title: "Priv Secret" },
      )
    ).data.task;

    // 400 validation checks: empty, >100, duplicate, unknown keys, missing/wrong params, header mismatch
    const tooManyIds = Array.from({ length: 101 }, (_, idx) =>
      `tsk_00000000000000000000000${String(idx).padStart(3, "0")}` as TaskPublicId,
    );
    for (const invalidBody of [
      { action: "complete", taskIds: [] },
      { action: "complete", taskIds: tooManyIds },
      { action: "complete", taskIds: [a1.id, a1.id] },
      { action: "complete", taskIds: ["bad_id"] },
      { action: "complete", taskIds: [a1.id], expectedVersions: { [a1.id]: a1.version }, unknownField: true },
      { action: "complete", taskIds: [a1.id], expectedVersions: { [a1.id]: a1.version }, sectionId: null },
      { action: "setSection", taskIds: [a1.id], expectedVersions: { [a1.id]: a1.version } },
      { action: "setStatus", taskIds: [a1.id], expectedVersions: { [a1.id]: a1.version }, statusId: "sts_00000000000000000000000001" as StatusId },
      { action: "setAssignee", taskIds: [a1.id], expectedVersions: { [a1.id]: a1.version }, assigneeId: createSystemIdGenerator().next("usr") },
    ]) {
      const res = await api<ApiErrorResponse>(
        h,
        member.jar,
        "POST",
        `/api/v1/projects/${prjA.id}/tasks/bulk`,
        invalidBody,
      );
      expect(res.status, JSON.stringify(invalidBody)).toBe(400);
    }

    const headerMismatch = await api<ApiErrorResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${prjA.id}/tasks/bulk`,
      { action: "complete", taskIds: [a1.id], expectedVersions: { [a1.id]: a1.version }, idempotencyKey: "k1" },
      { "idempotency-key": "k2" },
    );
    expect(headerMismatch.status).toBe(400);

    // The title is writable, but moving into the private destination is not.
    const moves = () => h.db.kysely.selectFrom("outbox_events")
      .select(["id", "event_type", "actor_user_id", "target_id", "reason_code", "outcome", "payload_json"])
      .where("actor_user_id", "=", member.userId).where("action", "=", "task.move").execute();
    for (const prefix of ["/api/v1", "/api/v1/workspaces/" + wsId]) {
      const before = await moves();
      const verifyPrivateMove = await guardRejectedWrite(h.db, [...taskTargets, "project_sections"], {
        workspace_id: wsId, event_type: "task.move.denied", channel: "web",
        actor_user_id: member.userId, target_id: prjPriv.id, reason_code: "FORBIDDEN",
      });
      const rejected = await api<ApiErrorResponse>(h, member.jar, "PATCH", prefix + "/tasks/" + a1.id,
        { title: "private-value", projectId: prjPriv.id, expectedVersion: a1.version });
      expect(rejected.status).toBe(404);
      await verifyPrivateMove();
      expect(JSON.stringify(rejected.data)).not.toContain("private-value");
      const added = (await moves()).filter(row => !before.some(previous => previous.id === row.id));
      expect(added).toEqual([expect.objectContaining({
        event_type: "task.move.denied", outcome: "denied", target_id: prjPriv.id,
        actor_user_id: member.userId, reason_code: "FORBIDDEN",
      })]);
      expect(added[0]!.payload_json).not.toContain("private-value");
      const unchanged = await api<TaskResponse>(h, owner.jar, "GET", "/api/v1/tasks/" + a1.id);
      expect(unchanged.data.task).toMatchObject({ title: a1.title, projectId: prjA.id, version: a1.version });
    }

    // Mixed batch containing a1 + privTask (belongs to inaccessible private project):
    // must fail atomically with 404, leave a1 untouched, and log 1 denied audit without privTask.id!
    const verifyMixed = await guardRejectedWrite(h.db, taskTargets, {
      workspace_id: wsId, event_type: "task.bulk_edit.denied", channel: "web",
      actor_user_id: member.userId, target_id: prjA.id, reason_code: "FORBIDDEN",
    });
    const mixedFail = await api<ApiErrorResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${prjA.id}/tasks/bulk`,
      { action: "complete", taskIds: [a1.id, privTask.id], expectedVersions: { [a1.id]: a1.version, [privTask.id]: privTask.version } },
    );
    expect(mixedFail.status).toBe(404);
    await verifyMixed();

    const checkA1 = await api<TaskResponse>(
      h,
      owner.jar,
      "GET",
      `/api/v1/tasks/${a1.id}`,
    );
    expect(checkA1.data.task.completedAt).toBeNull();
    expect(checkA1.data.task.version).toBe(a1.version);

    const deniedRows = await h.db.kysely
      .selectFrom("outbox_events")
      .selectAll()
      .where("event_type", "=", "task.bulk_edit.denied")
      .execute();
    expect(deniedRows.length).toBe(1);
    expect(deniedRows[0]).toMatchObject({
      actor_user_id: member.userId, target_id: prjA.id, outcome: "denied", reason_code: "FORBIDDEN",
    });
    expect(deniedRows[0]?.payload_json).not.toContain(privTask.id);

    // Viewer denied (403); non-member on private project (404)
    const viewerRes = await api<ApiErrorResponse>(
      h,
      outsider.jar,
      "POST",
      `/api/v1/projects/${prjA.id}/tasks/bulk`,
      { action: "complete", taskIds: [a2.id], expectedVersions: { [a2.id]: a2.version } },
    );
    expect(viewerRes.status).toBe(403);

    const privNonMember = await api<ApiErrorResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${prjPriv.id}/tasks/bulk`,
      { action: "complete", taskIds: [privTask.id], expectedVersions: { [privTask.id]: privTask.version } },
    );
    expect(privNonMember.status).toBe(404);
  });

  it("checks all seven bulk actions before any write, including replay versions", async () => {
    const h = await createHarness();
    const owner = await signUpUser(h.app, "versions@example.com", "Owner");
    const ws = await createWorkspace(h, owner, "Bulk versions");
    const project = await createProject(h, owner.jar, ws, "Versions", "private");
    const path = `/api/v1/projects/${project.id}/tasks`;
    const create = async (title: string) =>
      (await api<TaskResponse>(h, owner.jar, "POST", path, { title, dueOn: "2026-12-10" })).data.task;
    const a = await create("A");
    const b = await create("B");
    const taskIds = [a.id, b.id];
    const stale = { [a.id]: a.version, [b.id]: b.version };
    const changed = await api<TaskResponse>(h, owner.jar, "PATCH", `/api/v1/tasks/${b.id}`, {
      expectedVersion: b.version, title: "Updated",
    });
    expect(changed.status).toBe(200);
    const versions = { ...stale, [b.id]: changed.data.task.version };
    const send = (body: object) => api<ApiErrorResponse>(h, owner.jar, "POST", path + "/bulk", { taskIds, ...body });
    const verifyBatch = await guardRejectedWrite(h.db, taskTargets);
    for (const expectedVersions of [undefined, { [a.id]: a.version }, { ...versions, [a.id]: 0 }, { ...versions, extra: 1 }]) {
      expect((await send({ action: "delete", expectedVersions })).status).toBe(400);
      await verifyBatch();
    }
    const edits = [
      { action: "complete" }, { action: "reopen" }, { action: "delete" },
      { action: "setSection", sectionId: null }, { action: "setStatus", statusId: null },
      { action: "setAssignee", assigneeId: owner.userId },
    ];
    for (const edit of edits) {
      expect((await send(edit)).status).toBe(400);
      await verifyBatch();
    }
    for (const body of [
      { action: "shiftSchedule", scheduleShift: { days: 2, expectedVersions: stale } },
      ...edits.map(edit => ({ ...edit, expectedVersions: stale })),
    ]) {
      const result = await send(body);
      expect(result.status).toBe(409);
      expect(result.data.error.code).toBe("VERSION_CONFLICT");
      await verifyBatch();
      for (const id of taskIds) {
        const current = await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${id}`);
        expect(current.status).toBe(200);
        expect(current.data.task).toMatchObject({ version: versions[id], dueOn: "2026-12-10" });
      }
    }
    const events = await h.db.kysely.selectFrom("outbox_events").select("event_type")
      .where("project_id", "=", project.id).where("event_type", "in", ["task.bulk_updated", "task.bulk_deleted"]).execute();
    expect(events).toEqual([]);
    const request = { action: "delete", taskIds, expectedVersions: versions, idempotencyKey: "delete-versions" };
    const remove = () => api<BulkTaskEditResponse>(h, owner.jar, "POST", path + "/bulk", request);
    const [deleted, duplicate] = await Promise.all([remove(), remove()]);
    expect(duplicate.status).toBe(200);
    expect(duplicate.data.operationId).toBe(deleted.data.operationId);
    expect([deleted.data.idempotentReplay, duplicate.data.idempotentReplay].sort()).toEqual([false, true]);
    expect(deleted.status).toBe(200);
    expect((await h.db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.projectId === project.id && e.eventType === "task.bulk_deleted"))
      .toEqual([expect.objectContaining({ actorUserId: owner.userId, outcome: "succeeded" })]);
    expect(deleted.data.affectedCount).toBe(2);
    expect((await remove()).data).toMatchObject({ idempotentReplay: true, operationId: deleted.data.operationId });
    const verifyReplay = await guardRejectedWrite(h.db, taskTargets);
    expect((await send({ ...request, expectedVersions: stale })).status).toBe(409);
    await verifyReplay();
  });

  it("enforces AC-23 idempotency replay across demotion/removal, handles parallel races & section deletion, and blocks MCP (SEC-04)", async () => {
    const h = await createHarness();
    const owner = await signUpUser(h.app, "owner-idemp@example.com", "Owner Idemp");
    const actorUser = await signUpUser(h.app, "member-idemp@example.com", "Member Idemp");
    const wsId = await createWorkspace(h, owner, "Idemp Bulk WS");
    await addWorkspaceMember(h, wsId, actorUser.userId, "member");

    const prj = await createProject(h, owner.jar, wsId, "Idemp Private", "private");
    await setProjectMembership(h, prj.id, actorUser.userId, "member");

    const sec = (
      await api<ProjectSectionResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prj.id}/sections`,
        { name: "Concurrent Sec" },
      )
    ).data.section;

    const t1 = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/tasks`, {
        title: "Idemp T1",
      })
    ).data.task;
    const t2 = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/tasks`, {
        title: "Idemp T2",
      })
    ).data.task;

    // Parallel idempotency race converges cleanly on single operationId.
    const [raceA, raceB] = await Promise.all([
      api<BulkTaskEditResponse>(
        h,
        actorUser.jar,
        "POST",
        `/api/v1/projects/${prj.id}/tasks/bulk`,
        {
          action: "complete",
          taskIds: [t1.id, t2.id], expectedVersions: { [t1.id]: t1.version, [t2.id]: t2.version },
          idempotencyKey: "bulk-race-key",
        },
      ),
      api<BulkTaskEditResponse>(
        h,
        actorUser.jar,
        "POST",
        `/api/v1/projects/${prj.id}/tasks/bulk`,
        {
          action: "complete",
          taskIds: [t1.id, t2.id], expectedVersions: { [t1.id]: t1.version, [t2.id]: t2.version },
          idempotencyKey: "bulk-race-key",
        },
      ),
    ]);
    expect(raceA.status).toBe(200);
    expect(raceB.status).toBe(200);
    expect(raceA.data.operationId).toBe(raceB.data.operationId);
    expect(
      [raceA.data.idempotentReplay, raceB.data.idempotentReplay].sort(),
    ).toEqual([false, true]);

    // Same key, different payload -> 409 CONFLICT
    const conflict = await api<ApiErrorResponse>(
      h,
      actorUser.jar,
      "POST",
      `/api/v1/projects/${prj.id}/tasks/bulk`,
      {
        action: "reopen",
        taskIds: [t1.id, t2.id], expectedVersions: { [t1.id]: t1.version, [t2.id]: t2.version },
        idempotencyKey: "bulk-race-key",
      },
    );
    expect(conflict.status).toBe(409);

    // AC-23: demote actor to viewer (still readable) -> same key+payload still replays (200)
    await setWorkspaceRole(h, wsId, actorUser.userId, "viewer");
    await setProjectMembership(h, prj.id, actorUser.userId, "viewer");
    const demotedReplay = await api<BulkTaskEditResponse>(
      h,
      actorUser.jar,
      "POST",
      `/api/v1/projects/${prj.id}/tasks/bulk`,
      {
        action: "complete",
        taskIds: [t1.id, t2.id], expectedVersions: { [t1.id]: t1.version, [t2.id]: t2.version },
        idempotencyKey: "bulk-race-key",
      },
    );
    expect(demotedReplay.status).toBe(200);
    expect(demotedReplay.data.idempotentReplay).toBe(true);
    expect(demotedReplay.data.operationId).toBe(raceA.data.operationId);

    // AC-23: remove project membership completely -> replay on private project denied (404)
    await h.db.kysely
      .deleteFrom("project_memberships")
      .where("project_id", "=", prj.id)
      .where("user_id", "=", actorUser.userId)
      .execute();
    const verifyRemoved = await guardRejectedWrite(h.db, taskTargets, {
      workspace_id: wsId, event_type: "task.bulk_edit.denied", channel: "web",
      actor_user_id: actorUser.userId, target_id: prj.id, reason_code: "FORBIDDEN",
    });
    const removedReplay = await api<ApiErrorResponse>(
      h,
      actorUser.jar,
      "POST",
      `/api/v1/projects/${prj.id}/tasks/bulk`,
      {
        action: "complete",
        taskIds: [t1.id, t2.id], expectedVersions: { [t1.id]: t1.version, [t2.id]: t2.version },
        idempotencyKey: "bulk-race-key",
      },
    );
    expect(removedReplay.status).toBe(404);
    await verifyRemoved();

    // Concurrent bulk setSection vs deleteSection serializes cleanly with no dangling section_id.
    await Promise.all([
      api(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/tasks/bulk`, {
        action: "setSection",
        taskIds: [t1.id, t2.id], expectedVersions: Object.fromEntries(raceA.data.tasks!.map(t => [t.id, t.version])),
        sectionId: sec.id,
      }),
      api(
        h,
        owner.jar,
        "DELETE",
        `/api/v1/projects/${prj.id}/sections/${sec.id}`,
        {},
      ),
    ]);
    const finalTasks = (
      await api<TaskListResponse>(
        h,
        owner.jar,
        "GET",
        `/api/v1/projects/${prj.id}/tasks`,
      )
    ).data.tasks;
    for (const t of finalTasks) {
      if (t.sectionId !== null) {
        const liveSec = await h.db.uow.run((repos) =>
          repos.sections.findById(t.sectionId!),
        );
        expect(liveSec).not.toBeNull();
      }
    }

    // SEC-04: block MCP and automation channels + verify FastMCP exposes zero bulk task tools.
    for (const blockedChannel of ["mcp", "automation"] as const) {
      const actor: AuditActorContext = {
        userId: owner.userId,
        actorType: blockedChannel === "mcp" ? "agent" : "system",
        channel: blockedChannel,
      };
      const blocked = await h.work.bulkEditTasks(actor, prj.id, {
        action: "delete",
        taskIds: [t1.id], expectedVersions: { [t1.id]: t1.version },
      });
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) {
        expect(blocked.status).toBe(403);
      }
    }

    const row = await h.db.kysely
      .selectFrom("auth_identities")
      .select("auth_subject")
      .where("user_id", "=", owner.userId)
      .executeTakeFirstOrThrow();
    await grantTestClient(h.db.uow, "mcp-29b-check");
    const mcpServer = createProodMcpServer({
      resource: "http://prood.test/mcp",
      trustedOrigins: ["http://prood.test"],
      uow: h.db.uow,
      idGenerator: createSystemIdGenerator(),
      clock: h.clock,
      tokenVerifier: {
        verifyBearerToken: async () => ({
          ok: true as const,
          token: {
            subject: row.auth_subject,
            clientId: "mcp-29b-check",
            scopes: ["prood:read", "prood:write", "prood:whoami"],
            audience: "http://prood.test/mcp",
            issuer: "http://prood.test",
            expiresAt: Math.floor(h.clock.now().getTime() / 1000) + 3600,
            email: "owner-idemp@example.com",
            emailVerified: true,
            name: "Owner Idemp",
          },
        }),
        getProtectedResourceMetadata: () => ({}),
        getAuthorizationServerMetadata: async () => ({}),
      },
    });
    const initRes = await mcpServer.handleRequest(
      new Request("http://prood.test/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer owner-tok",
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
    const sid = initRes.headers.get("mcp-session-id")!;
    const toolsRes = await mcpServer.handleRequest(
      new Request("http://prood.test/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer owner-tok",
          "mcp-session-id": sid,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
          params: {},
        }),
      }),
    );
    const rawTools = await toolsRes.text();
    const dataLine = rawTools
      .split("\n")
      .find((line) => line.startsWith("data: "));
    const rpc = JSON.parse(dataLine ? dataLine.slice(6) : rawTools) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(
      rpc.result.tools.some((tool) => tool.name.toLowerCase().includes("bulk")),
    ).toBe(false);
  });

  it("preserves progress across bulk SSE expansions under tight backpressure (Codex P1)", async () => {
    const h = await createHarness({ maxBufferedBytes: 256 });
    const owner = await signUpUser(h.app, "owner-bp@example.com", "Owner BP");
    const wsId = await createWorkspace(h, owner, "Backpressure Bulk WS");
    const prj = await createProject(h, owner.jar, wsId, "Backpressure Project");

    const tasks = [] as TaskResponse["task"][];
    for (let i = 0; i < 6; i += 1) {
      tasks.push(
        (
          await api<TaskResponse>(
            h,
            owner.jar,
            "POST",
            `/api/v1/projects/${prj.id}/tasks`,
            { title: `BP Task ${i + 1}` },
          )
        ).data.task,
      );
    }
    const extraTask = (
      await api<TaskResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prj.id}/tasks`,
        { title: "BP After Bulk" },
      )
    ).data.task;

    // Open raw SSE stream and wait until initial ready frame arrives before slow reads.
    const sse = await connectSse(h, owner.jar, wsId);
    await sse.waitForFrame(
      (f) => (f.data as { type?: string }).type === "ready",
      "bp sse ready",
    );

    // Issue bulk complete (6 expanded task.updated frames > 256 B buffer) followed by a single update.
    const bulkRes = await api<BulkTaskEditResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/projects/${prj.id}/tasks/bulk`,
      { action: "complete", taskIds: tasks.map((t) => t.id), expectedVersions: Object.fromEntries(tasks.map(t => [t.id, t.version])) },
    );
    expect(bulkRes.status).toBe(200);

    const extraUpdate = await api<TaskResponse>(
      h,
      owner.jar,
      "PATCH",
      `/api/v1/tasks/${extraTask.id}`,
      { title: "BP After Bulk Updated", expectedVersion: extraTask.version },
    );
    expect(extraUpdate.status).toBe(200);

    // Every single bulk task frame AND the subsequent non-bulk task frame must arrive without starvation.
    for (const t of tasks) {
      await sse.waitForFrame((f) => {
        const d = f.data as {
          eventType?: string;
          taskId?: string;
          task?: { completedAt?: string | null };
        };
        return (
          d.eventType === "task.updated" &&
          d.taskId === t.id &&
          d.task?.completedAt != null
        );
      }, `bp bulk task ${t.id}`);
    }
    await sse.waitForFrame((f) => {
      const d = f.data as {
        eventType?: string;
        taskId?: string;
        task?: { title?: string };
      };
      return (
        d.eventType === "task.updated" &&
        d.taskId === extraTask.id &&
        d.task?.title === "BP After Bulk Updated"
      );
    }, "bp trailing task update");
  });

  it("routes bulk status.changed and assignee.changed transitions through automation rules while keeping one aggregate outbox row (Codex P2)", async () => {
    const h = await createHarness();
    const owner = await signUpUser(h.app, "owner-auto@example.com", "Owner Auto");
    const member = await signUpUser(h.app, "member-auto@example.com", "Member Auto");
    const wsId = await createWorkspace(h, owner, "Auto Bulk WS");
    await addWorkspaceMember(h, wsId, member.userId, "member");

    const prj = await createProject(h, owner.jar, wsId, "Auto Bulk Project");
    const todoStatus = prj.statuses.find((s) => s.category === "todo")!;
    const inProgressStatus = prj.statuses.find((s) => s.category === "in_progress")!;
    const doneStatus = prj.statuses.find((s) => s.category === "done")!;
    const ownerActor: AuditActorContext = {
      userId: owner.userId,
      actorType: "user",
      channel: "web",
    };

    const pubStatusRule = await workRule(
      h,
      ownerActor,
      prj.id,
      "bulk-done-rule",
      {
        when: "status.changed",
        to: doneStatus.id,
        action: { field: "assigneeId", value: owner.userId },
        apply: true,
      },
      "a".repeat(64),
    );
    expect(pubStatusRule.ok).toBe(true);

    const pubReopenRule = await workRule(
      h,
      ownerActor,
      prj.id,
      "bulk-reopen-rule",
      {
        when: "status.changed",
        from: doneStatus.id,
        to: todoStatus.id,
        action: { field: "statusId", value: inProgressStatus.id },
        apply: true,
      },
      "b".repeat(64),
    );
    expect(pubReopenRule.ok).toBe(true);

    const pubAssigneeRule = await workRule(
      h,
      ownerActor,
      prj.id,
      "bulk-assign-rule",
      {
        when: "assignee.changed",
        to: member.userId,
        action: { field: "statusId", value: inProgressStatus.id },
        apply: true,
      },
      "c".repeat(64),
    );
    expect(pubAssigneeRule.ok).toBe(true);

    const t1 = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/tasks`, {
        title: "Auto T1",
      })
    ).data.task;
    const t2 = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/tasks`, {
        title: "Auto T2",
      })
    ).data.task;

    // 1. Bulk setStatus -> done triggers bulk-done-rule for BOTH t1 and t2.
    const bulkDone = await api<BulkTaskEditResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/projects/${prj.id}/tasks/bulk`,
      { action: "setStatus", taskIds: [t1.id, t2.id], expectedVersions: { [t1.id]: t1.version, [t2.id]: t2.version }, statusId: doneStatus.id },
    );
    expect(bulkDone.status).toBe(200);

    // Reopen alone must not trigger a workflow rule. An explicit transition still does.
    const bulkReopen = await api<BulkTaskEditResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/projects/${prj.id}/tasks/bulk`,
      { action: "reopen", taskIds: [t1.id, t2.id], expectedVersions: Object.fromEntries(bulkDone.data.tasks!.map(t => [t.id, t.version])) },
    );
    expect(bulkReopen.status).toBe(200);
    expect(bulkReopen.data.tasks?.map(t => t.statusId)).toEqual([doneStatus.id, doneStatus.id]);
    const reset = await api<BulkTaskEditResponse>(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/tasks/bulk`, {
      action: "setStatus", taskIds: [t1.id, t2.id], statusId: todoStatus.id,
      expectedVersions: Object.fromEntries(bulkReopen.data.tasks!.map(t => [t.id, t.version])),
    });
    expect(reset.status).toBe(200);
    // 3. Bulk setAssignee -> member triggers bulk-assign-rule for BOTH t1 and t2.
    const bulkAssign = await api<BulkTaskEditResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/projects/${prj.id}/tasks/bulk`,
      { action: "setAssignee", taskIds: [t1.id, t2.id], expectedVersions: Object.fromEntries(reset.data.tasks!.map(t => [t.id, t.version])), assigneeId: member.userId },
    );
    expect(bulkAssign.status).toBe(200);

    const deliveries = await h.db.kysely
      .selectFrom("automation_deliveries")
      .selectAll()
      .where("project_id", "=", prj.id)
      .execute();
    const byRule = (ruleId: string) =>
      deliveries.filter((d) => d.rule_id === ruleId);
    expect(byRule("bulk-done-rule")).toHaveLength(2);
    expect(byRule("bulk-reopen-rule")).toHaveLength(2);
    expect(byRule("bulk-assign-rule")).toHaveLength(2);

    // Only ONE aggregate outbox row per bulk request (3 total, NOT 6+ task.updated rows).
    const bulkOutbox = await h.db.kysely
      .selectFrom("outbox_events")
      .selectAll()
      .where("project_id", "=", prj.id)
      .where("event_type", "=", "task.bulk_updated")
      .execute();
    expect(bulkOutbox).toHaveLength(4);

    const individualUpdates = await h.db.kysely
      .selectFrom("outbox_events")
      .selectAll()
      .where("project_id", "=", prj.id)
      .where("event_type", "=", "task.updated")
      .execute();
    expect(individualUpdates).toHaveLength(0);

    // Codex P2 (4817308878): task activity & timeline must include aggregate bulk events.
    const activityRes = await api<{
      items: Array<{ eventType: string; details: Record<string, unknown> }>;
    }>(h, owner.jar, "GET", `/api/v1/tasks/${t1.id}/activity`);
    expect(activityRes.status).toBe(200);
    const bulkAct = activityRes.data.items.filter(
      (item) => item.eventType === "task.bulk_updated",
    );
    expect(bulkAct).toHaveLength(4);
    expect(bulkAct[0]?.details.bulkAction).toBeDefined();

    const timelineRes = await api<TaskTimelineListResponse>(
      h,
      owner.jar,
      "GET",
      `/api/v1/tasks/${t1.id}/timeline`,
    );
    expect(timelineRes.status).toBe(200);
    expect(
      timelineRes.data.page.entries.filter(
        (entry) => entry.eventType === "task.bulk_updated",
      ),
    ).toHaveLength(4);
  });

  it("re-validates buffered expansion project/workspace access (Codex P1 4817308875) and locks inherited ancestor chains (Codex P1 4817308874)", async () => {
    const h = await createHarness();
    const owner = await signUpUser(h.app, "owner-anc@example.com", "Owner Anc");
    const reader = await signUpUser(h.app, "reader-anc@example.com", "Reader Anc");
    const wsId = await createWorkspace(h, owner, "Ancestor & Revoke WS");
    await addWorkspaceMember(h, wsId, reader.userId, "member");

    const prjA = await createProject(h, owner.jar, wsId, "Project Alpha");
    const prjB = await createProject(h, owner.jar, wsId, "Project Beta");
    const privPrj = await createProject(
      h,
      owner.jar,
      wsId,
      "Private Project Gamma",
      "private",
    );
    await setProjectMembership(h, privPrj.id, reader.userId, "viewer");

    const secA = (
      await api<ProjectSectionResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prjA.id}/sections`,
        { name: "Alpha Sec" },
      )
    ).data.section.id;

    // 1. Inherited subtask (null projectId, null statusId, null sectionId) in prjA:
    // bulk setSection succeeds and concurrent parent move -> prjB stays consistent (never leaves prjA secA on prjB child).
    const parent = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjA.id}/tasks`, {
        title: "Root Parent",
      })
    ).data.task;
    const child = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjA.id}/tasks`, {
        title: "Inherited Child",
        parentTaskId: parent.id,
      })
    ).data.task;

    await Promise.all([
      api(h, owner.jar, "POST", `/api/v1/projects/${prjA.id}/tasks/bulk`, {
        action: "setSection",
        taskIds: [child.id], expectedVersions: { [child.id]: child.version },
        sectionId: secA,
      }),
      api(h, owner.jar, "POST", `/api/v1/tasks/${parent.id}/move`, {
        projectId: prjB.id,
        expectedVersion: parent.version,
      }),
    ]);

    const finalChild = (
      await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${child.id}`)
    ).data.task;
    if (finalChild.effectiveProjectId === prjB.id) {
      expect(finalChild.sectionId).toBeNull();
    } else {
      expect(finalChild.effectiveProjectId).toBe(prjA.id);
    }

    // 2. Buffered SSE expansion access recheck (Codex P1 4817308875):
    const privTask = (
      await api<TaskResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${privPrj.id}/tasks`,
        { title: "Priv Buffered Task" },
      )
    ).data.task;
    const rt = createRealtimeUseCases({
      uow: h.db.uow,
      idGenerator: createSystemIdGenerator(),
      clock: h.clock,
    });
    const readerActor: AuditActorContext = {
      userId: reader.userId,
      actorType: "user",
      channel: "web",
    };
    const bufferedSample = [
      {
        contractVersion: 1 as const,
        type: "change" as const,
        eventId: createSystemIdGenerator().next("evt"),
        eventType: "task.updated" as const,
        workspaceId: wsId,
        projectId: privPrj.id,
        taskId: privTask.id,
        version: privTask.version,
        task: privTask,
        occurredAt: h.clock.now().toISOString(),
        cursor: "v2:sq:dummy:0",
      },
    ];

    // Readable while member of private project
    const whileReadable = await rt.filterAuthorizedExpansionItems(
      readerActor,
      wsId,
      bufferedSample,
    );
    expect(whileReadable.status).toBe("ok");
    if (whileReadable.status === "ok") {
      expect(whileReadable.items).toHaveLength(1);
    }

    // Remove private-project membership -> workspace stream drops private items, project stream returns revoked
    await h.db.kysely
      .deleteFrom("project_memberships")
      .where("project_id", "=", privPrj.id)
      .where("user_id", "=", reader.userId)
      .execute();

    const wsAfterRevoke = await rt.filterAuthorizedExpansionItems(
      readerActor,
      wsId,
      bufferedSample,
    );
    expect(wsAfterRevoke).toEqual({ status: "ok", items: [] });

    const projAfterRevoke = await rt.filterAuthorizedExpansionItems(
      readerActor,
      wsId,
      bufferedSample,
      { projectId: privPrj.id },
    );
    expect(projAfterRevoke).toEqual({ status: "revoked" });
  });
});

async function workRule(
  h: Harness,
  actor: AuditActorContext,
  projectId: ProjectId,
  ruleId: string,
  definition: Parameters<Harness["work"]["manageAutomation"]>[3]["definition"],
  review: string,
) {
  return h.work.manageAutomation(actor, projectId, ruleId, {
    op: "publish",
    revision: 0,
    delegate: actor.userId!,
    review,
    definition,
  });
}
