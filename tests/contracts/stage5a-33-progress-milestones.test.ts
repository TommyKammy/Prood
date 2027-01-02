import { fixtureWrite } from "../fixture-submission.js";
import { grantTestClient } from "../grant-mcp.js";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkUseCases,
} from "@prood/application";
import type {
  ApiErrorResponse,
  CreateWorkspaceResponse,
  DbDriverKind,
  ProjectDashboardSummaryResponse,
  ProjectResponse,
  ProjectViewTabResponse,
  TaskListResponse,
  TaskResponse,
} from "@prood/contracts";
import type { ProjectId, TaskPublicId, UserId } from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createProodMcpServer } from "@prood/integration-mcp-sdk";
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

const AUTH_SECRET = "prood-stage5a-33-progress-secret-32";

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
  clock: { now: () => Date };
  close(): Promise<void>;
}

const activeHarnesses: Harness[] = [];
const extraTempDirs: string[] = [];
const extraSchemas: string[] = [];

afterEach(async () => {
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
  const fixedNow = new Date("2026-12-07T02:00:00.000Z");
  const clock = { now: () => new Date(fixedNow.getTime()) };

  let db: KyselyBackedDatabaseClient;
  let tempDir: string | null = null;
  let schemaName: string | null = null;

  if (driver === "sqlite") {
    tempDir = mkdtempSync(join(tmpdir(), "prood-5a-33-sqlite-"));
    db = createSqliteDatabase({ filePath: join(tempDir, "prood.sqlite") });
  } else {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required for PROOD_TEST_DB=postgres");
    }
    schemaName = `prood_5a_33_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  });

  const harness: Harness = {
    driver,
    db,
    app,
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

async function api<T>(
  h: Harness,
  jar: CookieJar | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const res = await h.app.request(`http://prood.test${path}`, fixtureWrite(path, {
    method,
    headers: {
      origin: "http://prood.test",
      ...(jar ? { cookie: jar.toHeader() } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }));
  return { status: res.status, data: (await res.json()) as T };
}

async function callMcpTool(
  h: Harness,
  userId: UserId,
  email: string,
  name: string,
  args: Record<string, unknown>,
  requestId: number,
): Promise<{ isError: boolean; payload: Record<string, unknown> }> {
  const identityRow = await h.db.kysely
    .selectFrom("auth_identities")
    .select("auth_subject")
    .where("user_id", "=", userId)
    .executeTakeFirstOrThrow();

  await grantTestClient(h.db.uow, "mcp-33-client");
  const server = createProodMcpServer({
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
          clientId: "mcp-33-client",
          scopes: ["prood:read", "prood:write", "prood:whoami"],
          audience: "http://prood.test/mcp",
          issuer: "http://prood.test",
          expiresAt: Math.floor(h.clock.now().getTime() / 1000) + 3600,
          email,
          emailVerified: true,
          name: email,
        },
      }),
      getProtectedResourceMetadata: () => ({}),
      getAuthorizationServerMetadata: async () => ({}),
    },
  });

  const initRes = await server.handleRequest(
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

  const res = await server.handleRequest(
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
        id: requestId,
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
  const payload = JSON.parse(rpc.result?.content[0]?.text ?? raw) as Record<
    string,
    unknown
  >;
  return { isError: Boolean(rpc.result?.isError), payload };
}

describe(`Stage 5A PR 33 taskKind & progress contracts (${process.env.PROOD_TEST_DB ?? "unset"})`, () => {
  it("supports HTTP create, update, copy, validation, filtering, view-tabs, dashboard parity, and MCP", async () => {
    const h = await createHarness();
    const { jar, userId } = await signUpUser(h.app, "lead@example.com", "Lead");
    await h.db.kysely
      .updateTable("users")
      .set({ is_instance_admin: 1 })
      .where("id", "=", userId)
      .execute();

    const wsRes = await api<CreateWorkspaceResponse>(h, jar, "POST", "/api/v1/workspaces", {
      name: "Stage 5A WS",
      slug: `s5a-${Date.now().toString(36)}`,
    });
    expect(wsRes.status).toBe(201);
    const workspaceId = wsRes.data.workspace.id;

    const prjRes = await api<ProjectResponse>(
      h,
      jar,
      "POST",
      `/api/v1/workspaces/${workspaceId}/projects`,
      { name: "Launch" },
    );
    expect(prjRes.status).toBe(201);
    const projectId = prjRes.data.project.id;

    const defaultCreate = await api<TaskResponse>(
      h,
      jar,
      "POST",
      `/api/v1/projects/${projectId}/tasks`,
      { title: "Regular work" },
    );
    expect(defaultCreate.status).toBe(201);
    expect(defaultCreate.data.task.taskKind).toBe("task");
    expect(defaultCreate.data.task.progress).toBe(0);

    const milestoneCreate = await api<TaskResponse>(
      h,
      jar,
      "POST",
      `/api/v1/projects/${projectId}/tasks`,
      {
        title: "Beta Freeze",
        taskKind: "milestone",
        progress: 50,
        dueOn: "2026-12-20",
      },
    );
    expect(milestoneCreate.status).toBe(201);
    expect(milestoneCreate.data.task.taskKind).toBe("milestone");
    expect(milestoneCreate.data.task.progress).toBe(50);

    for (const invalidPayload of [
      { title: "Bad kind", taskKind: "epic" },
      { title: "Negative", progress: -1 },
      { title: "Too high", progress: 101 },
      { title: "Float", progress: 12.5 },
      { title: "String progress", progress: "50" },
    ]) {
      const bad = await api<ApiErrorResponse>(
        h,
        jar,
        "POST",
        `/api/v1/projects/${projectId}/tasks`,
        invalidPayload,
      );
      expect(bad.status).toBe(400);
      expect(bad.data.error.code).toBe("VALIDATION_ERROR");
    }

    const updated = await api<TaskResponse>(
      h,
      jar,
      "PATCH",
      `/api/v1/tasks/${defaultCreate.data.task.id}`,
      {
        progress: 75,
        taskKind: "milestone",
        expectedVersion: defaultCreate.data.task.version,
      },
    );
    expect(updated.status).toBe(200);
    expect(updated.data.task.progress).toBe(75);
    expect(updated.data.task.taskKind).toBe("milestone");
    expect(updated.data.task.version).toBe(defaultCreate.data.task.version + 1);

    const outboxUpdate = await h.db.kysely
      .selectFrom("outbox_events")
      .select("payload_json")
      .where("target_id", "=", updated.data.task.id)
      .where("event_type", "=", "task.updated")
      .executeTakeFirstOrThrow();
    const outboxPayload = JSON.parse(outboxUpdate.payload_json);
    expect(outboxPayload.changedFields).toEqual(expect.arrayContaining(["progress", "taskKind"]));
    expect(outboxPayload).not.toHaveProperty("changes");
    const snapshot = await h.db.kysely.selectFrom("business_event_data as b")
      .innerJoin("outbox_events as o", "o.event_id", "b.event_id")
      .select("b.snapshot_json").where("o.target_id", "=", updated.data.task.id)
      .where("o.event_type", "=", "task.updated").executeTakeFirstOrThrow();
    expect(JSON.parse(snapshot.snapshot_json).changes).toMatchObject({ progress: 75, taskKind: "milestone" });

    const badPatch = await api<ApiErrorResponse>(
      h,
      jar,
      "PATCH",
      `/api/v1/tasks/${updated.data.task.id}`,
      { progress: 120, expectedVersion: updated.data.task.version },
    );
    expect(badPatch.status).toBe(400);

    // Reverting first task back to task kind for filter testing
    const reverted = await api<TaskResponse>(
      h,
      jar,
      "PATCH",
      `/api/v1/tasks/${updated.data.task.id}`,
      { taskKind: "task", expectedVersion: updated.data.task.version },
    );
    expect(reverted.status).toBe(200);

    // Copy milestone preserves taskKind and resets progress to 0
    const copied = await api<TaskResponse>(
      h,
      jar,
      "POST",
      `/api/v1/tasks/${milestoneCreate.data.task.id}/copy`,
      { title: "Beta Freeze Copy" },
    );
    expect(copied.status).toBe(201);
    expect(copied.data.task.taskKind).toBe("milestone");
    expect(copied.data.task.progress).toBe(0);

    // Filtering by taskKind
    const milestonesOnly = await api<TaskListResponse>(
      h,
      jar,
      "GET",
      `/api/v1/projects/${projectId}/tasks?taskKind=milestone`,
    );
    expect(milestonesOnly.status).toBe(200);
    expect(milestonesOnly.data.tasks.map((t) => t.id).sort()).toEqual(
      [milestoneCreate.data.task.id, copied.data.task.id].sort(),
    );
    expect(milestonesOnly.data.filter?.taskKind).toEqual(["milestone"]);

    const tasksOnly = await api<TaskListResponse>(
      h,
      jar,
      "GET",
      `/api/v1/projects/${projectId}/tasks?taskKind=task`,
    );
    expect(tasksOnly.status).toBe(200);
    expect(tasksOnly.data.tasks.map((t) => t.id)).toEqual([updated.data.task.id]);

    const invalidFilter = await api<ApiErrorResponse>(
      h,
      jar,
      "GET",
      `/api/v1/projects/${projectId}/tasks?taskKind=bogus`,
    );
    expect(invalidFilter.status).toBe(400);

    // Dashboard vs List parity (AC-37)
    const dashboardRes = await api<ProjectDashboardSummaryResponse>(
      h,
      jar,
      "GET",
      `/api/v1/projects/${projectId}/dashboard`,
    );
    expect(dashboardRes.status).toBe(200);
    expect(dashboardRes.data.summary.totalTasks).toBe(
      tasksOnly.data.tasks.length + milestonesOnly.data.tasks.length,
    );

    // View-tab persistence for taskKind filter + progress sort & hiddenColumns
    const tabRes = await api<ProjectViewTabResponse>(
      h,
      jar,
      "POST",
      `/api/v1/projects/${projectId}/views`,
      {
        name: "Milestones by Progress",
        viewKind: "list",
        filters: { taskKind: ["milestone"] },
        layout: {
          sortBy: "progress",
          sortDir: "desc",
          hiddenColumns: ["progress"],
        },
      },
    );
    expect(tabRes.status).toBe(201);
    expect(tabRes.data.tab.filters).toEqual({ taskKind: ["milestone"] });
    expect(tabRes.data.tab.layout.sortBy).toBe("progress");
    expect(tabRes.data.tab.layout.hiddenColumns).toEqual(["progress"]);

    // MCP create_task, update_task, list_tasks
    const mcpCreated = await callMcpTool(
      h,
      userId,
      "lead@example.com",
      "create_task",
      {
        projectRef: projectId,
        idempotencyKey: "mcp-pr33-1",
        title: "MCP Milestone",
        taskKind: "milestone",
        progress: 25,
      },
      2,
    );
    expect(mcpCreated.isError).toBe(false);
    const mcpTask = (mcpCreated.payload as { task: { id: TaskPublicId; taskKind: string; progress: number; version: number } }).task;
    expect(mcpTask.taskKind).toBe("milestone");
    expect(mcpTask.progress).toBe(25);

    const mcpUpdated = await callMcpTool(
      h,
      userId,
      "lead@example.com",
      "update_task",
      {
        taskId: mcpTask.id,
        progress: 100,
        expectedVersion: mcpTask.version,
      },
      3,
    );
    expect(mcpUpdated.isError).toBe(false);
    expect(
      (mcpUpdated.payload as { task: { progress: number } }).task.progress,
    ).toBe(100);

    const mcpListed = await callMcpTool(
      h,
      userId,
      "lead@example.com",
      "list_tasks",
      {
        projectRef: projectId,
        taskKind: "milestone",
      },
      4,
    );
    expect(mcpListed.isError).toBe(false);
    const listedIds = (
      mcpListed.payload as { tasks: Array<{ id: string }> }
    ).tasks.map((t) => t.id);
    expect(listedIds).toContain(mcpTask.id);
    expect(listedIds).not.toContain(reverted.data.task.id);
  });

  it("upgrades safely from v34 -> v35 and preserves taskKind & progress across encrypted backup/restore", async () => {
    const driver = targetDriver();
    const idGen = createSystemIdGenerator();
    const workClock = { now: () => new Date("2026-12-07T02:00:00.000Z") };
    const keyMaterial = parseBackupKeyMaterial(randomBytes(32).toString("hex"));

    const seedBeforeUpgrade = async (db: KyselyBackedDatabaseClient) => {
      const now = workClock.now().toISOString();
      const wksId = idGen.next("wks");
      const usrId = idGen.next("usr");
      const prjId = idGen.next("prj");
      const stsId = idGen.next("sts");
      const tskId = idGen.next("tsk");
      await db.uow.run(async (repos) => {
        await repos.workspaces.create({ id: wksId, slug: "v34-upg", name: "V34", createdAt: now });
        await repos.users.create({ id: usrId, email: "u34@example.com", displayName: "U34", createdAt: now });
        await repos.memberships.create({ id: idGen.next("mbr"), workspaceId: wksId, userId: usrId, role: "admin", createdAt: now });
        await repos.projects.create({ id: prjId, workspaceId: wksId, kind: "general", visibility: "workspace", name: "P34", description: "", createdAt: now });
        await repos.statuses.create({ id: stsId, workspaceId: wksId, projectId: prjId, name: "Todo", category: "todo", position: 0, createdAt: now });
      });
      await db.kysely
        .insertInto("tasks")
        .values({
          id: tskId,
          workspace_id: wksId,
          project_id: prjId,
          parent_task_id: null,
          status_id: stsId,
          title: "Legacy V34 Task",
          description: "",
          assignee_id: null,
          created_by: usrId,
          due_on: null,
          completed_at: null,
          position: 0,
          sort_order: "a0",
          created_at: now,
          updated_at: now,
        })
        .execute();
      return { usrId, prjId, tskId };
    };

    const verifyAfterUpgradeAndCreateMilestone = async (
      db: KyselyBackedDatabaseClient,
      seeded: { usrId: UserId; prjId: ProjectId; tskId: TaskPublicId },
    ) => {
      const legacy = await db.uow.run((repos) => repos.tasks.findById(seeded.tskId));
      expect(legacy?.taskKind).toBe("task");
      expect(legacy?.progress).toBe(0);

      const work = createWorkUseCases({ uow: db.uow, idGenerator: idGen, clock: workClock });
      const created = await work.createTask(
        { actorType: "user", channel: "web", userId: seeded.usrId },
        seeded.prjId,
        { title: "Post-v35 Milestone", taskKind: "milestone", progress: 80 },
      );
      expect(created.ok).toBe(true);
      if (!created.ok) return seeded.tskId;
      return created.data.task.id;
    };

    if (driver === "sqlite") {
      const dir = mkdtempSync(join(tmpdir(), "prood-33-mig-sqlite-"));
      extraTempDirs.push(dir);
      const srcPath = join(dir, "src.sqlite");
      const dstPath = join(dir, "dst.sqlite");
      const bakPath = join(dir, "bak.proodbak");

      const srcDb = createSqliteDatabase({ filePath: srcPath });
      await srcDb.migrate({ targetVersion: 34 });
      const seeded = await seedBeforeUpgrade(srcDb);

      const upgraded = await srcDb.migrate();
      expect(upgraded).toEqual({ appliedVersions: [35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });
      const rerun = await srcDb.migrate();
      expect(rerun).toEqual({ appliedVersions: [], currentVersion: 90 });

      const milestoneId = await verifyAfterUpgradeAndCreateMilestone(srcDb, seeded);

      const bak = await backupSqliteDatabase({
        sourcePath: srcPath,
        outputPath: bakPath,
        encryptionKey: keyMaterial,
        nextEpoch: idGen.next("epc"),
      });
      expect(bak.schemaVersion).toBe(90);
      await srcDb.close();

      await restoreSqliteDatabase({
        inputPath: bakPath,
        targetPath: dstPath,
        decryptionKey: keyMaterial,
        overwrite: true,
      });
      const dstDb = createSqliteDatabase({ filePath: dstPath });
      try {
        const restored = await dstDb.uow.run((repos) => repos.tasks.findById(milestoneId));
        expect(restored?.taskKind).toBe("milestone");
        expect(restored?.progress).toBe(80);
      } finally {
        await dstDb.close();
      }
    } else {
      const databaseUrl = process.env.DATABASE_URL!;
      const srcSchema = `prood_33_src_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
      const dstSchema = `prood_33_dst_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
      extraSchemas.push(srcSchema, dstSchema);
      await createPostgresSchema(databaseUrl, srcSchema);
      await createPostgresSchema(databaseUrl, dstSchema);

      const srcDb = createPostgresDatabase({ connectionString: databaseUrl, schema: srcSchema });
      await srcDb.migrate({ targetVersion: 34 });
      const seeded = await seedBeforeUpgrade(srcDb);

      const upgraded = await srcDb.migrate();
      expect(upgraded).toEqual({ appliedVersions: [35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });
      const rerun = await srcDb.migrate();
      expect(rerun).toEqual({ appliedVersions: [], currentVersion: 90 });

      const milestoneId = await verifyAfterUpgradeAndCreateMilestone(srcDb, seeded);

      const pgDir = mkdtempSync(join(tmpdir(), "prood-33-pg-bak-"));
      extraTempDirs.push(pgDir);
      const bakPath = join(pgDir, "snap.enc");
      const exported = await exportPostgresSchemaSnapshot({
        connectionString: databaseUrl,
        schema: srcSchema,
        outputPath: bakPath,
        encryptionKey: keyMaterial,
      });
      expect(exported.schemaVersion).toBe(90);
      await srcDb.close();

      const dstDb = createPostgresDatabase({ connectionString: databaseUrl, schema: dstSchema });
      await dstDb.migrate();
      await importPostgresSchemaSnapshot({
        connectionString: databaseUrl,
        schema: dstSchema,
        inputPath: bakPath,
        decryptionKey: keyMaterial,
      });
      try {
        const restored = await dstDb.uow.run((repos) => repos.tasks.findById(milestoneId));
        expect(restored?.taskKind).toBe("milestone");
        expect(restored?.progress).toBe(80);
      } finally {
        await dstDb.close();
      }
    }
  });
});
