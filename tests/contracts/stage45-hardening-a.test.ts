import { fixtureWrite } from "../fixture-submission.js";
import { taskReorderPreconditions } from "@prood/domain";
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
  ProjectDashboardSummaryResponse,
  ProjectResponse,
  ProjectSectionListResponse,
  ProjectSectionResponse,
  ProjectViewTabResponse,
  RestoreTrashResponse,
  TaskListResponse,
  TaskResponse,
} from "@prood/contracts";
import {
  resolveTaskFilter,
  type AuditActorContext,
  type ProjectId,
  type SectionId,
  type StatusId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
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

const AUTH_SECRET = "prood-stage45-hardening-a-secret-32chars";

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
  driver: DbDriverKind;
  db: KyselyBackedDatabaseClient;
  app: ReturnType<typeof createApp>;
  work: ReturnType<typeof createWorkUseCases>;
  realtime: ReturnType<typeof createRealtimeUseCases>;
  clock: { now: () => Date; set: (iso: string) => void };
  close(): Promise<void>;
}

const activeHarnesses: Harness[] = [];

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    await activeHarnesses.pop()!.close();
  }
});

async function createHarness(options?: {
  routeRateLimit?: false | { maxRequests: number; windowMs: number };
}): Promise<Harness> {
  const driver = targetDriver();
  let currentNow = new Date("2026-12-07T01:00:00.000Z");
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
    tempDir = mkdtempSync(join(tmpdir(), "prood-45ha-sqlite-"));
    db = createSqliteDatabase({ filePath: join(tempDir, "prood.sqlite") });
  } else {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required for PROOD_TEST_DB=postgres");
    }
    schemaName = `prood_45ha_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
    routeRateLimit: options?.routeRateLimit ?? false,
  });
  const work = createWorkUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
  });
  const realtime = createRealtimeUseCases({
    uow: db.uow,
    idGenerator,
    clock,
  });

  const harness: Harness = {
    driver,
    db,
    app,
    work,
    realtime,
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
  const body = (await me.json()) as { user: { id: UserId } };
  return { jar, userId: body.user.id };
}

async function api<T>(
  h: Harness,
  jar: CookieJar | null,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; data: T }> {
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
    headers: res.headers,
    data: (raw ? JSON.parse(raw) : null) as T,
  };
}

async function createWorkspace(
  h: Harness,
  owner: { jar: CookieJar; userId: UserId },
  name: string,
): Promise<WorkspaceId> {
  await h.db.uow.run(async (repos) => {
    await repos.users.setInstanceAdmin(
      owner.userId,
      true,
      h.clock.now().toISOString(),
    );
  });
  const res = await api<CreateWorkspaceResponse>(
    h,
    owner.jar,
    "POST",
    "/api/v1/workspaces",
    { name, timezone: "UTC" },
  );
  expect(res.status).toBe(201);
  return res.data.workspace.id;
}

async function addWorkspaceMember(
  h: Harness,
  wsId: WorkspaceId,
  userId: UserId,
  role: "admin" | "member" | "viewer",
): Promise<void> {
  await h.db.uow.run(async (repos) => {
    await repos.memberships.create({
      id: createSystemIdGenerator().next("mbr"),
      workspaceId: wsId,
      userId,
      role,
      createdAt: h.clock.now().toISOString(),
    });
  });
}

async function createProject(
  h: Harness,
  jar: CookieJar,
  wsId: WorkspaceId,
  name: string,
  visibility: "workspace" | "private" = "workspace",
): Promise<{ id: ProjectId; statuses: Array<{ id: StatusId; name: string }> }> {
  const res = await api<ProjectResponse>(
    h,
    jar,
    "POST",
    `/api/v1/workspaces/${wsId}/projects`,
    { name, visibility, kind: "general" },
  );
  expect(res.status).toBe(201);
  return {
    id: res.data.project.id,
    statuses: res.data.project.statuses.map((s) => ({ id: s.id, name: s.name })),
  };
}

function actorForUser(userId: UserId): AuditActorContext {
  return {
    actorType: "user",
    userId,
    channel: "web",
  };
}

describe("Stage 4.5 Hardening-a Backend Security, Concurrency & Parity", () => {
  it("H-1: re-authorizes bulkEditTasks idempotency replays live and fails closed on private-project moves", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "h1-admin@example.com", "Admin");
    const member = await signUpUser(h.app, "h1-member@example.com", "Member");
    const wsId = await createWorkspace(h, admin, "H1 WS");
    await addWorkspaceMember(h, wsId, member.userId, "member");

    const prjA = await createProject(h, admin.jar, wsId, "Project A", "workspace");
    const prjPriv = await createProject(h, admin.jar, wsId, "Private B", "private");

    const t1 = (
      await api<TaskResponse>(h, member.jar, "POST", `/api/v1/projects/${prjA.id}/tasks`, {
        title: "Public Replay Task",
      })
    ).data.task;
    const t2 = (
      await api<TaskResponse>(h, member.jar, "POST", `/api/v1/projects/${prjA.id}/tasks`, {
        title: "Soon Confidential Task",
      })
    ).data.task;

    // 1. Initial bulk complete by member with idempotencyKey
    const first = await api<BulkTaskEditResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${prjA.id}/tasks/bulk`,
      {
        action: "complete",
        taskIds: [t1.id, t2.id], expectedVersions: { [t1.id]: t1.version, [t2.id]: t2.version },
        idempotencyKey: "h1-replay-key",
      },
    );
    expect(first.status).toBe(200);
    expect(first.data.idempotentReplay).toBe(false);

    // Same-project replay returns live TaskDto even after t1 title changes
    const patchT1 = await api<TaskResponse>(h, admin.jar, "PATCH", `/api/v1/tasks/${t1.id}`, {
      title: "Updated Live Title",
      expectedVersion: t1.version + 1,
    });
    expect(patchT1.status).toBe(200);
    const replayLive = await api<BulkTaskEditResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${prjA.id}/tasks/bulk`,
      {
        action: "complete",
        taskIds: [t1.id, t2.id], expectedVersions: { [t1.id]: t1.version, [t2.id]: t2.version },
        idempotencyKey: "h1-replay-key",
      },
    );
    expect(replayLive.status).toBe(200);
    expect(replayLive.data.idempotentReplay).toBe(true);
    expect(replayLive.data.tasks?.find((t) => t.id === t1.id)?.title).toBe(
      "Updated Live Title",
    );

    // 2. Admin moves t2 into Private Project B (inaccessible to member)
    const moveRes = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${t2.id}/move`,
      { projectId: prjPriv.id, expectedVersion: t2.version + 1 },
    );
    expect(moveRes.status).toBe(200);

    // Replay MUST fail closed 404 without leaking cached TaskDto of t2, and write denial audit
    const deniedReplay = await api<ApiErrorResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${prjA.id}/tasks/bulk`,
      {
        action: "complete",
        taskIds: [t1.id, t2.id], expectedVersions: { [t1.id]: t1.version, [t2.id]: t2.version },
        idempotencyKey: "h1-replay-key",
      },
    );
    expect(deniedReplay.status).toBe(404);
    expect(deniedReplay.data.error.code).toBe("NOT_FOUND");

    const deniedAudit = await h.db.kysely
      .selectFrom("outbox_events")
      .selectAll()
      .where("event_type", "=", "task.bulk_edit.denied")
      .where("outcome", "=", "denied")
      .execute();
    expect(deniedAudit.length).toBeGreaterThanOrEqual(1);

    // 3. Bulk delete replay: if t1 is restored and moved to Private B, replay must fail 404
    const t3 = (
      await api<TaskResponse>(h, admin.jar, "POST", `/api/v1/projects/${prjA.id}/tasks`, {
        title: "Bulk Delete Task",
      })
    ).data.task;
    const bulkDel = await api<BulkTaskEditResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${prjA.id}/tasks/bulk`,
      {
        action: "delete",
        taskIds: [t3.id], expectedVersions: { [t3.id]: t3.version },
        idempotencyKey: "h1-del-replay",
      },
    );
    expect(bulkDel.status).toBe(200);
    const restRes = await api<RestoreTrashResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/trash/task/${t3.id}/restore`,
    );
    expect(restRes.status).toBe(200);
    const moveT3 = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${t3.id}/move`,
      { projectId: prjPriv.id, expectedVersion: t3.version + 2 },
    );
    expect(moveT3.status).toBe(200);
    const deniedDelReplay = await api<ApiErrorResponse>(
      h,
      member.jar,
      "POST",
      `/api/v1/projects/${prjA.id}/tasks/bulk`,
      {
        action: "delete",
        taskIds: [t3.id], expectedVersions: { [t3.id]: t3.version },
        idempotencyKey: "h1-del-replay",
      },
    );
    expect(deniedDelReplay.status).toBe(404);
  });

  it("H-2: prevents sort_order collisions on single-anchor section create/reorder and interleaved cross-section reorderTask", async () => {
    const h = await createHarness();
    const owner = await signUpUser(h.app, "h2-owner@example.com", "Owner");
    const wsId = await createWorkspace(h, owner, "H2 WS");
    const prj = await createProject(h, owner.jar, wsId, "Order Project");

    // 1. Sections single-anchor placement & reorder
    const s1 = (
      await api<ProjectSectionResponse>(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/sections`, {
        name: "S1",
      })
    ).data.section;
    const s2 = (
      await api<ProjectSectionResponse>(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/sections`, {
        name: "S2",
      })
    ).data.section;
    const s3 = (
      await api<ProjectSectionResponse>(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/sections`, {
        name: "S3",
      })
    ).data.section;

    // Create with only beforeSectionId: S1 -> must sit strictly between S1 and S2!
    const sMid = (
      await api<ProjectSectionResponse>(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/sections`, {
        name: "S1.5",
        beforeSectionId: s1.id,
      })
    ).data.section;
    expect(sMid.sortOrder > s1.sortOrder).toBe(true);
    expect(sMid.sortOrder < s2.sortOrder).toBe(true);

    // Reorder S3 with only beforeSectionId: S1 -> must sit right after S1 (index 1)!
    const reorderedS3 = await api<ProjectSectionResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/projects/${prj.id}/sections/${s3.id}/reorder`,
      { beforeSectionId: s1.id, expectedBeforeVersion: s1.version, expectedVersion: s3.version },
    );
    expect(reorderedS3.status).toBe(200);

    // Reorder S1 with only afterSectionId: s2 -> must sit directly before s2!
    const reorderedS1 = await api<ProjectSectionResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/projects/${prj.id}/sections/${s1.id}/reorder`,
      { afterSectionId: s2.id, expectedAfterVersion: s2.version, expectedVersion: s1.version },
    );
    expect(reorderedS1.status).toBe(200);

    const secList = (
      await api<ProjectSectionListResponse>(h, owner.jar, "GET", `/api/v1/projects/${prj.id}/sections`)
    ).data.sections;
    expect(secList.map((s) => s.name)).toEqual(["S3", "S1.5", "S1", "S2"]);
    expect(new Set(secList.map((s) => s.sortOrder)).size).toBe(4);

    // 2. Interleaved cross-section task reorder: [T1(S3), T2(S2), T3(S3), T4(S2)]
    const t1 = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/tasks`, {
        title: "T1",
        sectionId: s3.id,
      })
    ).data.task;
    const t2 = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/tasks`, {
        title: "T2",
        sectionId: s2.id,
      })
    ).data.task;
    const t3 = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/tasks`, {
        title: "T3",
        sectionId: s3.id,
      })
    ).data.task;
    const t4 = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/tasks`, {
        title: "T4",
        sectionId: s2.id,
      })
    ).data.task;

    // Top of S2 (before T2): UI passes only afterTaskId = T2
    const topDrop = await api<TaskResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/tasks/${t4.id}/reorder`,
      { ...taskReorderPreconditions(t4, null, t2), beforeTaskId: null, afterTaskId: t2.id, sectionId: s2.id },
    );
    expect(topDrop.status).toBe(200);
    expect(topDrop.data.task.sortOrder > t1.sortOrder).toBe(true);
    expect(topDrop.data.task.sortOrder < t2.sortOrder).toBe(true);

    // Between T1 and T3 in S3 where T4 & T2 sit in global sortOrder: UI passes both
    const midDrop = await api<TaskResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/tasks/${t4.id}/reorder`,
      { ...taskReorderPreconditions(topDrop.data.task, t1, t3), beforeTaskId: t1.id, afterTaskId: t3.id, sectionId: s3.id },
    );
    expect(midDrop.status).toBe(200);
    expect(midDrop.data.task.sortOrder > t1.sortOrder).toBe(true);
    expect(midDrop.data.task.sortOrder < t2.sortOrder).toBe(true);

    // Bottom of S3 (after T3): passes beforeTaskId: T3, afterTaskId: null
    const bottomDrop = await api<TaskResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/tasks/${t1.id}/reorder`,
      { ...taskReorderPreconditions(t1, t3), beforeTaskId: t3.id, afterTaskId: null, sectionId: s3.id },
    );
    expect(bottomDrop.status).toBe(200);
    expect(bottomDrop.data.task.sortOrder > t3.sortOrder).toBe(true);

    const allTasks = (
      await api<TaskListResponse>(h, owner.jar, "GET", `/api/v1/projects/${prj.id}/tasks`)
    ).data.tasks;
    expect(new Set(allTasks.map((t) => t.sortOrder)).size).toBe(4);
  });

  it("H-3: serializes concurrent restoreTrashItem and deleteProjectSection without deadlock or stale taskVersion", async () => {
    const h = await createHarness();
    const owner = await signUpUser(h.app, "h3-owner@example.com", "Owner");
    const wsId = await createWorkspace(h, owner, "H3 WS");
    const prj = await createProject(h, owner.jar, wsId, "Restore Lock Project");
    const actor = actorForUser(owner.userId);

    for (let i = 0; i < 3; i += 1) {
      const sec = (
        await api<ProjectSectionResponse>(
          h,
          owner.jar,
          "POST",
          `/api/v1/projects/${prj.id}/sections`,
          { name: `Lock Sec ${i}` },
        )
      ).data.section;
      const task = (
        await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/tasks`, {
          title: `Trash Lock Task ${i}`,
          sectionId: sec.id,
        })
      ).data.task;
      const delTaskRes = await api(
        h,
        owner.jar,
        "DELETE",
        `/api/v1/tasks/${task.id}?expectedVersion=${task.version}`,
      );
      expect(delTaskRes.status).toBe(200);
      const deletedVersion = task.version + 1;

      const [restoreRes, delSecRes] = await Promise.all([
        h.work.restoreTrashItem(actor, wsId, "task", task.id),
        h.work.deleteProjectSection(actor, prj.id, sec.id, { expectedVersion: sec.version }),
      ]);
      expect(restoreRes.ok).toBe(true);
      expect(delSecRes.ok).toBe(true);

      const live = await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${task.id}`);
      expect(live.status).toBe(200);
      expect(live.data.task.sectionId).toBeNull();

      const outbox = await h.db.kysely
        .selectFrom("outbox_events")
        .selectAll()
        .where("event_type", "=", "task.restored")
        .where("target_id", "=", task.id)
        .executeTakeFirstOrThrow();
      const delOutbox = await h.db.kysely
        .selectFrom("outbox_events")
        .selectAll()
        .where("event_type", "=", "project.section.deleted")
        .where("target_id", "=", sec.id)
        .executeTakeFirstOrThrow();
      const payload = JSON.parse(outbox.payload_json) as { taskVersion: number };
      const delPayload = JSON.parse(delOutbox.payload_json) as {
        reassignedTaskCount: number;
      };
      // Both transactions serialize on lockForTaskWrite(prj.id), so both version bumps
      // are preserved regardless of lock order (no lost update, no deadlock):
      // - If restoreTrashItem acquired first: task.restored is deletedVersion + 1, then reassign -> +2.
      // - If deleteProjectSection acquired first: reassign cleared trashed task (+1), then restore -> +2.
      expect(delPayload.reassignedTaskCount).toBe(1);
      expect(live.data.task.version).toBe(deletedVersion + 2);
      expect([deletedVersion + 1, live.data.task.version]).toContain(payload.taskVersion);
    }

    // Deterministic sequential verification when deleteProjectSection commits first:
    const seqSec = (
      await api<ProjectSectionResponse>(
        h,
        owner.jar,
        "POST",
        `/api/v1/projects/${prj.id}/sections`,
        { name: "Lock Sec Sequential" },
      )
    ).data.section;
    const seqTask = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/tasks`, {
        title: "Trash Lock Task Sequential",
        sectionId: seqSec.id,
      })
    ).data.task;
    const seqDelTaskRes = await api(
      h,
      owner.jar,
      "DELETE",
      `/api/v1/tasks/${seqTask.id}?expectedVersion=${seqTask.version}`,
    );
    expect(seqDelTaskRes.status).toBe(200);
    const seqDelSecRes = await h.work.deleteProjectSection(actor, prj.id, seqSec.id, { expectedVersion: seqSec.version });
    expect(seqDelSecRes.ok).toBe(true);
    const seqRestoreRes = await h.work.restoreTrashItem(actor, wsId, "task", seqTask.id);
    expect(seqRestoreRes.ok).toBe(true);
    const seqLive = await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${seqTask.id}`);
    expect(seqLive.status).toBe(200);
    expect(seqLive.data.task.sectionId).toBeNull();
    const seqOutbox = await h.db.kysely
      .selectFrom("outbox_events")
      .selectAll()
      .where("event_type", "=", "task.restored")
      .where("target_id", "=", seqTask.id)
      .executeTakeFirstOrThrow();
    expect(
      (JSON.parse(seqOutbox.payload_json) as { taskVersion: number }).taskVersion,
    ).toBe(seqLive.data.task.version);
  });

  it("H-4: inherits parent sectionId on subtask create and propagates parent section updates to same-project descendants only", async () => {
    const h = await createHarness();
    const owner = await signUpUser(h.app, "h4-owner@example.com", "Owner");
    const wsId = await createWorkspace(h, owner, "H4 WS");
    const prjA = await createProject(h, owner.jar, wsId, "Parent Project");
    const prjB = await createProject(h, owner.jar, wsId, "Cross Project");

    const secA1 = (
      await api<ProjectSectionResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjA.id}/sections`, {
        name: "A1",
      })
    ).data.section;
    const secA2 = (
      await api<ProjectSectionResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjA.id}/sections`, {
        name: "A2",
      })
    ).data.section;
    const secB1 = (
      await api<ProjectSectionResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjB.id}/sections`, {
        name: "B1",
      })
    ).data.section;

    const parent = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjA.id}/tasks`, {
        title: "Parent",
        sectionId: secA1.id,
      })
    ).data.task;

    // 1. Subtask & multi-hop grandchild omit sectionId -> inherit same-project parent sectionId
    const child = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjA.id}/tasks`, {
        title: "Child",
        parentTaskId: parent.id,
      })
    ).data.task;
    expect(child.sectionId).toBe(secA1.id);

    const grandchild = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjA.id}/tasks`, {
        title: "Grandchild",
        parentTaskId: child.id,
      })
    ).data.task;
    expect(grandchild.sectionId).toBe(secA1.id);

    // 2. Explicit cross-project descendant row keeps its own project sectionId and is never overwritten
    const crossChild = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjB.id}/tasks`, {
        title: "Cross Child",
        sectionId: secB1.id,
      })
    ).data.task;
    await h.db.kysely
      .updateTable("tasks")
      .set({ parent_task_id: parent.id })
      .where("id", "=", crossChild.id)
      .execute();

    // Subscribe to realtime events for Project A to verify propagated descendants emit updates
    const rtOpen = await h.realtime.openSubscription(actorForUser(owner.userId), wsId, {
      projectId: prjA.id,
    });
    expect(rtOpen.ok).toBe(true);
    if (!rtOpen.ok) throw new Error("Realtime subscription failed to open");
    let rtCursor = rtOpen.parsedCursor;

    async function drainProjectARealtimeUpdates() {
      const updates: Array<{
        taskId: string;
        version: number;
        sectionId: string | null;
      }> = [];
      for (let i = 0; i < 5; i += 1) {
        const poll = await h.realtime.pollSubscription(actorForUser(owner.userId), wsId, rtCursor, {
          projectId: prjA.id,
          limit: 50,
        });
        expect(poll.status).toBe("ok");
        if (poll.status !== "ok") break;
        rtCursor = poll.nextCursor;
        for (const item of poll.items) {
          if (
            item.eventType === "task.updated" &&
            item.taskId !== undefined &&
            item.version !== undefined &&
            item.task !== undefined
          ) {
            updates.push({
              taskId: item.taskId,
              version: item.version,
              sectionId: item.task.sectionId,
            });
          }
        }
        if (poll.items.length === 0) break;
      }
      return updates;
    }

    // 3. updateTask on parent propagates to same-project descendants (and leaves crossChild intact)
    const patchParent = await api<TaskResponse>(h, owner.jar, "PATCH", `/api/v1/tasks/${parent.id}`, {
      sectionId: secA2.id,
      expectedVersion: parent.version,
    });
    expect(patchParent.status).toBe(200);
    const childAfterPatch = (
      await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${child.id}`)
    ).data.task;
    const grandchildAfterPatch = (
      await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${grandchild.id}`)
    ).data.task;
    expect(childAfterPatch.sectionId).toBe(secA2.id);
    expect(grandchildAfterPatch.sectionId).toBe(secA2.id);
    expect(
      (await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${crossChild.id}`)).data.task
        .sectionId,
    ).toBe(secB1.id);
    const patchEvents = await drainProjectARealtimeUpdates();
    expect(patchEvents).toContainEqual({
      taskId: child.id,
      version: childAfterPatch.version,
      sectionId: secA2.id,
    });
    expect(patchEvents).toContainEqual({
      taskId: grandchild.id,
      version: grandchildAfterPatch.version,
      sectionId: secA2.id,
    });
    expect(patchEvents.some((e) => e.taskId === crossChild.id)).toBe(false);

    // 4. reorderTask with sectionId propagates to same-project descendants
    const topOther = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjA.id}/tasks`, {
        title: "Other Anchor",
        sectionId: secA1.id,
      })
    ).data.task;
    const reorderRes = await api<TaskResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/tasks/${parent.id}/reorder`,
      { ...taskReorderPreconditions(patchParent.data.task, topOther), beforeTaskId: topOther.id, afterTaskId: null, sectionId: secA1.id },
    );
    expect(reorderRes.status).toBe(200);
    const childAfterReorder = (
      await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${child.id}`)
    ).data.task;
    const grandchildAfterReorder = (
      await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${grandchild.id}`)
    ).data.task;
    expect(childAfterReorder.sectionId).toBe(secA1.id);
    expect(grandchildAfterReorder.sectionId).toBe(secA1.id);
    const reorderEvents = await drainProjectARealtimeUpdates();
    expect(reorderEvents).toContainEqual({
      taskId: child.id,
      version: childAfterReorder.version,
      sectionId: secA1.id,
    });
    expect(reorderEvents).toContainEqual({
      taskId: grandchild.id,
      version: grandchildAfterReorder.version,
      sectionId: secA1.id,
    });

    // 5. bulkEditTasks setSection on parent propagates to same-project descendants
    const bulkSecRes = await api<BulkTaskEditResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/projects/${prjA.id}/tasks/bulk`,
      { action: "setSection", taskIds: [parent.id], expectedVersions: { [parent.id]: reorderRes.data.task.version }, sectionId: secA2.id },
    );
    expect(bulkSecRes.status).toBe(200);
    const childAfterBulk = (
      await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${child.id}`)
    ).data.task;
    const grandchildAfterBulk = (
      await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${grandchild.id}`)
    ).data.task;
    expect(childAfterBulk.sectionId).toBe(secA2.id);
    expect(grandchildAfterBulk.sectionId).toBe(secA2.id);
    expect(
      (await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${crossChild.id}`)).data.task
        .sectionId,
    ).toBe(secB1.id);
    const bulkEvents = await drainProjectARealtimeUpdates();
    expect(bulkEvents).toContainEqual({
      taskId: child.id,
      version: childAfterBulk.version,
      sectionId: secA2.id,
    });
    expect(bulkEvents).toContainEqual({
      taskId: grandchild.id,
      version: grandchildAfterBulk.version,
      sectionId: secA2.id,
    });
    expect(bulkEvents.some((e) => e.taskId === crossChild.id)).toBe(false);
  });

  it("H-4b: traverses >16-hop explicit trees, locks descendants canonically against concurrent bulk+anchor races, and revalidates reachability across concurrent child moves", async () => {
    const h = await createHarness();
    const owner = await signUpUser(h.app, "h4b-owner@example.com", "Owner");
    const wsId = await createWorkspace(h, owner, "H4b WS");
    const prjA = await createProject(h, owner.jar, wsId, "Project A");
    const prjB = await createProject(h, owner.jar, wsId, "Project B");

    const secA1 = (
      await api<ProjectSectionResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjA.id}/sections`, {
        name: "A1",
      })
    ).data.section;
    const secA2 = (
      await api<ProjectSectionResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjA.id}/sections`, {
        name: "A2",
      })
    ).data.section;

    // 1. >16-hop explicit-project chain (depth 0..17) via inheritParentProject: false
    let chainHead = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjA.id}/tasks`, {
        title: "Deep Root 0",
        sectionId: secA1.id,
        inheritParentProject: false,
      })
    ).data.task;
    const deepRoot = chainHead;
    for (let depth = 1; depth <= 17; depth += 1) {
      chainHead = (
        await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjA.id}/tasks`, {
          title: `Deep Child ${depth}`,
          parentTaskId: chainHead.id,
          sectionId: secA1.id,
          inheritParentProject: false,
        })
      ).data.task;
    }
    const deepLeaf = chainHead;
    const patchDeep = await api<TaskResponse>(
      h,
      owner.jar,
      "PATCH",
      `/api/v1/tasks/${deepRoot.id}`,
      { sectionId: secA2.id, expectedVersion: deepRoot.version },
    );
    expect(patchDeep.status).toBe(200);
    expect(
      (await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${deepLeaf.id}`)).data.task
        .sectionId,
    ).toBe(secA2.id);

    // 2. Concurrent reorderTask(P, beforeTaskId: A, sectionId: secA2) vs bulkEditTasks([C, A], complete)
    for (let i = 0; i < 3; i += 1) {
      const parentP = (
        await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjA.id}/tasks`, {
          title: `Race P ${i}`,
          sectionId: secA1.id,
        })
      ).data.task;
      const childC = (
        await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjA.id}/tasks`, {
          title: `Race C ${i}`,
          parentTaskId: parentP.id,
          sectionId: secA1.id,
        })
      ).data.task;
      const anchorA = (
        await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjA.id}/tasks`, {
          title: `Race A ${i}`,
          sectionId: secA2.id,
        })
      ).data.task;

      const [reorderRes, bulkRes] = await Promise.all([
        api<TaskResponse>(h, owner.jar, "POST", `/api/v1/tasks/${parentP.id}/reorder`, {
          ...taskReorderPreconditions(parentP, anchorA),
          beforeTaskId: anchorA.id,
          afterTaskId: null,
          sectionId: secA2.id,
        }),
        api<BulkTaskEditResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjA.id}/tasks/bulk`, {
          action: "complete",
          taskIds: [childC.id, anchorA.id], expectedVersions: { [childC.id]: childC.version, [anchorA.id]: anchorA.version },
        }),
      ]);
      expect([reorderRes.status, bulkRes.status].sort()).toEqual([200, 409]);
      const latestC = (
        await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${childC.id}`)
      ).data.task;
      expect(latestC.sectionId).toBe(reorderRes.status === 200 ? secA2.id : secA1.id);
      expect(latestC.completedAt !== null).toBe(bulkRes.status === 200);
      const latestA = (await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${anchorA.id}`)).data.task;
      expect(latestA.completedAt !== null).toBe(bulkRes.status === 200);
    }

    // 3. Concurrent explicit child C move (+ inherited grandchild G) to prjB vs parent P section update
    for (let i = 0; i < 3; i += 1) {
      const pTask = (
        await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjA.id}/tasks`, {
          title: `MoveRace P ${i}`,
          sectionId: secA1.id,
        })
      ).data.task;
      const cTask = (
        await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjA.id}/tasks`, {
          title: `MoveRace C ${i}`,
          parentTaskId: pTask.id,
          sectionId: secA1.id,
          inheritParentProject: false,
        })
      ).data.task;
      const gTask = (
        await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjA.id}/tasks`, {
          title: `MoveRace G ${i}`,
          parentTaskId: cTask.id,
          sectionId: secA1.id,
          inheritParentProject: true,
        })
      ).data.task;

      const ownerActor = actorForUser(owner.userId);
      const [patchRes, moveRes] = await Promise.all([
        h.work.updateTask(ownerActor, pTask.id, { sectionId: secA2.id }),
        h.work.updateTask(ownerActor, cTask.id, { projectId: prjB.id }),
      ]);
      expect(patchRes.ok).toBe(true);
      expect(moveRes.ok).toBe(true);
      const latestG = (
        await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${gTask.id}`)
      ).data.task;
      expect(latestG.effectiveProjectId).toBe(prjB.id);
      expect(latestG.sectionId).toBeNull();
    }
  });

  it("M-1 (.strict() MCP) & L-1 (>100 filter tokens / >4096B filter_json): rejects oversized or unknown-key payloads", async () => {
    const h = await createHarness();
    const owner = await signUpUser(h.app, "ml-owner@example.com", "Owner");
    const wsId = await createWorkspace(h, owner, "ML WS");
    const prj = await createProject(h, owner.jar, wsId, "Limits Project");
    const idGen = createSystemIdGenerator();

    // Create 101 valid section IDs to test >100 filter token bound
    const ids101 = Array.from({ length: 101 }, () => idGen.next("sec") as SectionId);
    const listOverCap = await api<ApiErrorResponse>(
      h,
      owner.jar,
      "GET",
      `/api/v1/projects/${prj.id}/tasks?section=${ids101.join(",")}`,
    );
    expect(listOverCap.status).toBe(400);

    const viewOverCap = await api<ApiErrorResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/projects/${prj.id}/views`,
      {
        name: "Too Many Tokens",
        viewKind: "list",
        filters: { section: ids101 },
      },
    );
    expect(viewOverCap.status).toBe(400);

    // 100 tokens accepted unless filter_json exceeds 4096 bytes; 90*30 = 2700 < 4096 -> ok,
    // whereas combining multiple dimensions past 4096 bytes -> 400
    const ids90Sec = ids101.slice(0, 90);
    const ids90Sts = Array.from({ length: 90 }, () => idGen.next("sts") as StatusId);
    const viewTooLargeJson = await api<ApiErrorResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/projects/${prj.id}/views`,
      {
        name: "Huge Filter JSON",
        viewKind: "list",
        filters: { section: ids90Sec, status: ids90Sts },
      },
    );
    expect(viewTooLargeJson.status).toBe(400);

    const validView = await api<ProjectViewTabResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/projects/${prj.id}/views`,
      {
        name: "Valid Large Filter",
        viewKind: "list",
        filters: { section: ids90Sec },
      },
    );
    expect(validView.status).toBe(201);

    // MCP .strict() check on list_project_sections
    await grantTestClient(h.db.uow, "cli_1");
    const mcp = createProodMcpServer({
      resource: "http://prood.test/mcp",
      tokenVerifier: {
        async verifyBearerToken() {
          return {
            ok: true,
            token: {
              subject: `usr:${owner.userId}`,
              clientId: "cli_1",
              scopes: ["prood:whoami", "prood:read", "prood:write"],
              audience: "http://prood.test/mcp",
              expiresAt: Math.floor(Date.now() / 1000) + 3600,
              issuer: "http://prood.test",
            },
          };
        },
        getProtectedResourceMetadata: () => ({}),
        getAuthorizationServerMetadata: async () => ({}),
      },
      uow: h.db.uow,
      idGenerator: idGen,
      clock: h.clock,
    });
    const initRes = await mcp.handleRequest(
      new Request("http://prood.test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer tok",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "strict-check", version: "1.0.0" },
          },
        }),
      }),
    );
    const sid = initRes.headers.get("mcp-session-id")!;
    const strictReject = await mcp.handleRequest(
      new Request("http://prood.test/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: "Bearer tok",
          "mcp-session-id": sid,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "list_project_sections",
            arguments: { projectId: prj.id, unexpectedKey: true },
          },
        }),
      }),
    );
    const strictBody = await strictReject.text();
    expect(strictBody.toLowerCase()).toContain("error");
    expect(strictBody).toMatch(/unrecognized key|unexpectedKey/i);
    await mcp.close?.();
  });

  it("M-2: enforces route rate limits (429 + Retry-After) on bulk task and section write endpoints", async () => {
    const h = await createHarness({
      routeRateLimit: { maxRequests: 2, windowMs: 60_000 },
    });
    const owner = await signUpUser(h.app, "m2-owner@example.com", "Owner");
    const wsId = await createWorkspace(h, owner, "M2 WS");
    const prj = await createProject(h, owner.jar, wsId, "Rate Limit Project");
    const task = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/tasks`, {
        title: "RL Task",
      })
    ).data.task;

    // Bulk route limit (2 allowed, 3rd returns 429)
    expect(
      (
        await api(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/tasks/bulk`, {
          action: "complete",
          taskIds: [task.id], expectedVersions: { [task.id]: task.version },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await api(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/tasks/bulk`, {
          action: "reopen",
          taskIds: [task.id], expectedVersions: { [task.id]: task.version + 1 },
        })
      ).status,
    ).toBe(200);
    const bulk429 = await api<ApiErrorResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/projects/${prj.id}/tasks/bulk`,
      { action: "complete", taskIds: [task.id], expectedVersions: { [task.id]: task.version + 1 } },
    );
    expect(bulk429.status).toBe(429);
    expect(bulk429.data.error.code).toBe("RATE_LIMITED");
    expect(Number(bulk429.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);

    // Section write route limit (2 allowed, 3rd returns 429)
    expect(
      (
        await api(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/sections`, {
          name: "RL S1",
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await api(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/sections`, {
          name: "RL S2",
        })
      ).status,
    ).toBe(201);
    const sec429 = await api<ApiErrorResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/projects/${prj.id}/sections`,
      { name: "RL S3" },
    );
    expect(sec429.status).toBe(429);
    expect(sec429.data.error.code).toBe("RATE_LIMITED");
  });

  it("M-4: assigns distinct deletedBatchId per root subtree on bulk delete so restoring T2 does not block or restore S1", async () => {
    const h = await createHarness();
    const owner = await signUpUser(h.app, "m4-owner@example.com", "Owner");
    const wsId = await createWorkspace(h, owner, "M4 WS");
    const prj = await createProject(h, owner.jar, wsId, "Bulk Delete Subtree Project");

    const p1 = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/tasks`, {
        title: "P1 Active",
      })
    ).data.task;
    const s1 = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/tasks`, {
        title: "S1 Child",
        parentTaskId: p1.id,
      })
    ).data.task;
    const t2 = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/tasks`, {
        title: "T2 Unrelated",
      })
    ).data.task;

    // Bulk delete [s1, t2], then separately delete p1
    const bulkDel = await api<BulkTaskEditResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/projects/${prj.id}/tasks/bulk`,
      { action: "delete", taskIds: [s1.id, t2.id], expectedVersions: { [s1.id]: s1.version, [t2.id]: t2.version } },
    );
    expect(bulkDel.status).toBe(200);
    await api(h, owner.jar, "DELETE", `/api/v1/tasks/${p1.id}?expectedVersion=${p1.version}`);

    // Restoring T2 must succeed cleanly and restore ONLY T2 (never blocked by deleted p1, never restoring s1)
    const restoreT2 = await api<RestoreTrashResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/trash/task/${t2.id}/restore`,
    );
    expect(restoreT2.status).toBe(200);
    expect((await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${t2.id}`)).status).toBe(
      200,
    );
    expect((await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${s1.id}`)).status).toBe(
      404,
    );
  });

  it("M-4b: detaches excluded cross-project children on bulk delete so purging parent never cascades to them", async () => {
    const h = await createHarness();
    const owner = await signUpUser(h.app, "m4b-owner@example.com", "Owner");
    const wsId = await createWorkspace(h, owner, "M4b WS");
    const prjA = await createProject(h, owner.jar, wsId, "Project A");
    const prjB = await createProject(h, owner.jar, wsId, "Project B");

    const parentP = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjA.id}/tasks`, {
        title: "Bulk Delete Parent",
      })
    ).data.task;
    const crossX = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjB.id}/tasks`, {
        title: "Cross-Project Child X",
      })
    ).data.task;
    await h.db.kysely
      .updateTable("tasks")
      .set({ parent_task_id: parentP.id })
      .where("id", "=", crossX.id)
      .execute();
    const crossGrandX1 = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prjB.id}/tasks`, {
        title: "Cross-Project Grandchild X1",
        parentTaskId: crossX.id,
      })
    ).data.task;

    const rtOpenB = await h.realtime.openSubscription(actorForUser(owner.userId), wsId, {
      projectId: prjB.id,
    });
    expect(rtOpenB.ok).toBe(true);
    if (!rtOpenB.ok) throw new Error("Failed to open prjB realtime subscription");

    const bulkDel = await api<BulkTaskEditResponse>(
      h,
      owner.jar,
      "POST",
      `/api/v1/projects/${prjA.id}/tasks/bulk`,
      { action: "delete", taskIds: [parentP.id], expectedVersions: { [parentP.id]: parentP.version } },
    );
    expect(bulkDel.status).toBe(200);

    const liveX = (
      await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${crossX.id}`)
    ).data.task;
    expect(liveX.parentTaskId).toBeNull();
    expect(liveX.version).toBe(crossX.version + 1);
    const liveX1 = (
      await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${crossGrandX1.id}`)
    ).data.task;
    expect(liveX1.parentTaskId).toBe(crossX.id);

    const pollB = await h.realtime.pollSubscription(
      actorForUser(owner.userId),
      wsId,
      rtOpenB.parsedCursor,
      { projectId: prjB.id, limit: 50 },
    );
    expect(pollB.status).toBe("ok");
    if (pollB.status === "ok") {
      expect(pollB.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            eventType: "task.updated",
            taskId: crossX.id,
            version: crossX.version + 1,
            task: expect.objectContaining({ parentTaskId: null }),
          }),
        ]),
      );
    }

    // Purge soft-deleted parentP from Trash; ON DELETE CASCADE must NOT destroy crossX/crossGrandX1
    const purgeRes = await h.work.purgeTrashItem(
      actorForUser(owner.userId),
      wsId,
      "task",
      parentP.id,
    );
    expect(purgeRes.ok).toBe(true);
    expect(
      (await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${crossX.id}`)).status,
    ).toBe(200);
    expect(
      (await api<TaskResponse>(h, owner.jar, "GET", `/api/v1/tasks/${crossGrandX1.id}`)).status,
    ).toBe(200);
  });

  it("M-5 (AC-37): preserves Dashboard-vs-List parity across sections/subtasks and ignores section/createdBy on dashboard baseFilter", async () => {
    const h = await createHarness();
    const owner = await signUpUser(h.app, "m5-owner@example.com", "Owner");
    const wsId = await createWorkspace(h, owner, "M5 WS");
    const prj = await createProject(h, owner.jar, wsId, "Parity Project");
    const sec1 = (
      await api<ProjectSectionResponse>(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/sections`, {
        name: "Backlog",
      })
    ).data.section;

    const root1 = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/tasks`, {
        title: "Root Sectioned",
        sectionId: sec1.id,
        dueOn: "2026-12-06",
      })
    ).data.task;
    await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/tasks`, {
      title: "Inherited Subtask",
      parentTaskId: root1.id,
    });
    const unsec = (
      await api<TaskResponse>(h, owner.jar, "POST", `/api/v1/projects/${prj.id}/tasks`, {
        title: "Unsectioned Completed",
      })
    ).data.task;
    await api<TaskResponse>(h, owner.jar, "PATCH", `/api/v1/tasks/${unsec.id}`, {
      completedAt: "2026-12-07T00:30:00.000Z",
    });

    for (const includeSubtasks of [true, false] as const) {
      const [dashRes, listRes] = await Promise.all([
        api<ProjectDashboardSummaryResponse>(
          h,
          owner.jar,
          "GET",
          `/api/v1/projects/${prj.id}/dashboard?includeSubtasks=${String(includeSubtasks)}&asOfDate=2026-12-07`,
        ),
        api<TaskListResponse>(
          h,
          owner.jar,
          "GET",
          `/api/v1/projects/${prj.id}/tasks?includeSubtasks=${String(includeSubtasks)}&asOfDate=2026-12-07`,
        ),
      ]);
      expect(dashRes.status).toBe(200);
      expect(listRes.status).toBe(200);
      expect(dashRes.data.summary.totalTasks).toBe(listRes.data.tasks.length);
      const completedInList = listRes.data.tasks.filter((t) => t.completedAt !== null).length;
      expect(dashRes.data.summary.completedTasks).toBe(completedInList);
      expect(dashRes.data.summary.openTasks).toBe(listRes.data.tasks.length - completedInList);
    }

    // Direct repository call with populated section/createdBy must ignore them on project-wide baseFilter
    const resolved = resolveTaskFilter(
      {
        asOfDate: "2026-12-07",
        includeSubtasks: true,
        section: [sec1.id],
        createdBy: ["me"],
      },
      { now: h.clock.now(), timezone: "UTC", actorUserId: owner.userId },
    );
    expect(resolved.ok).toBe(true);
    if (resolved.ok) {
      const agg = await h.db.uow.run((repos) =>
        repos.dashboard.aggregateProjectTasks(prj.id, resolved.filter),
      );
      expect(agg.totalTasks).toBe(3);
    }
  });
});
