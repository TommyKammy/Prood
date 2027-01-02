import { guardRejectedWrite, taskTargets } from "./rejected-write.js";
import { fixtureWrite } from "../fixture-submission.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSystemIdGenerator,
  deliverNext,
  routeTaskEvent,
  type Delivery,
  createWorkUseCases,
  type UnitOfWork,
} from "@prood/application";
import {
  CONTRACT_VERSION,
  type ApiErrorResponse,
  type DbDriverKind,
  type MeResponse,
  type ProjectResponse,
  type TaskListResponse,
  type TaskResponse,
} from "@prood/contracts";
import {
  isValidEntityId,
  isValidTaskPublicIdFormat,
  OUTBOX_SCHEMA_VERSION,
} from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createProodMcpServer } from "@prood/integration-mcp-sdk";
import {
  isPersistenceError,
  type KyselyBackedDatabaseClient,
} from "@prood/persistence-common";
import { enableExampleDomainSignups, insertLegacyUser } from "./v12-helpers.js";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
  mapPostgresError,
} from "@prood/persistence-postgres";
import {
  createSqliteDatabase,
  mapSqliteError,
  openSqliteConnection,
} from "@prood/persistence-sqlite";
import { createApp } from "@prood/server/app";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const BASE_URL = "http://127.0.0.1:3000";
const AUTH_SECRET = "prood-work-outbox-test-secret-at-least-32-chars";

interface IsolatedDb {
  openClient(): KyselyBackedDatabaseClient;
  sqliteFilePath?: string;
  cleanup(): Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function createIsolatedDb(): Promise<IsolatedDb> {
  const opened: KyselyBackedDatabaseClient[] = [];

  if (targetDb === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-work-sqlite-"));
    const filePath = join(dir, "work.sqlite");
    const ctx: IsolatedDb = {
      sqliteFilePath: filePath,
      openClient() {
        const client = createSqliteDatabase({ filePath });
        opened.push(client);
        return client;
      },
      async cleanup() {
        for (const client of opened.splice(0)) {
          await client.close();
        }
        rmSync(dir, { recursive: true, force: true });
      },
    };
    cleanups.push(() => ctx.cleanup());
    return ctx;
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL must be set when PROOD_TEST_DB=postgres");
  }

  const schema = `prood_work_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  await createPostgresSchema(connectionString, schema);

  const ctx: IsolatedDb = {
    openClient() {
      const client = createPostgresDatabase({ connectionString, schema });
      opened.push(client);
      return client;
    },
    async cleanup() {
      for (const client of opened.splice(0)) {
        await client.close();
      }
      await dropPostgresSchema(connectionString, schema);
    },
  };
  cleanups.push(() => ctx.cleanup());
  return ctx;
}

class CookieJar {
  private cookies = new Map<string, string>();

  updateFrom(res: Response): void {
    for (const header of res.headers.getSetCookie()) {
      const firstPart = header.split(";")[0];
      if (!firstPart) {
        continue;
      }
      const eqIdx = firstPart.indexOf("=");
      if (eqIdx <= 0) {
        continue;
      }
      const name = firstPart.slice(0, eqIdx).trim();
      const value = firstPart.slice(eqIdx + 1).trim();
      if (value === "") {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  toHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }
}

function createServerHarness(db: KyselyBackedDatabaseClient) {
  const clock = { now: () => new Date("2026-11-27T14:00:00.000Z") };
  const idGenerator = createSystemIdGenerator();
  const auth = createBetterAuthAdapter({
    db,
    secret: AUTH_SECRET,
    baseURL: BASE_URL,
    trustedOrigins: [BASE_URL],
    mcpResource: `${BASE_URL}/mcp`,
  });
  const workUseCases = createWorkUseCases({
    uow: db.uow,
    idGenerator,
    clock,
  });
  const mcpHandler = createProodMcpServer({
    resource: `${BASE_URL}/mcp`,
    tokenVerifier: auth,
    uow: db.uow,
    idGenerator,
    clock,
    trustedOrigins: [BASE_URL],
    onAuthFailure: (info) =>
      workUseCases.recordEntryAuthFailure({
        channel: "mcp",
        path: info.path,
        reasonCode: info.reasonCode,
        detail: info.detail,
      }),
  });
  const app = createApp({
    clock,
    dbHealth: db,
    auth,
    uow: db.uow,
    idGenerator,
    mcpAuth: auth,
    mcpHandler,
  });

  async function request(
    path: string,
    init: {
      method?: string;
      json?: unknown;
      cookieHeader?: string;
    } = {},
  ): Promise<Response> {
    const headers = new Headers();
    headers.set("origin", BASE_URL);
    if (init.cookieHeader) {
      headers.set("cookie", init.cookieHeader);
    }
    let body: string | undefined;
    if (init.json !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(init.json);
    }
    return app.request(
      new Request(`${BASE_URL}${path}`, fixtureWrite(path, {
        method: init.method ?? "GET",
        headers,
        body,
      })),
    );
  }

  async function signUpUser(email: string, name: string) {
    const jar = new CookieJar();
    const res = await request("/api/auth/sign-up/email", {
      method: "POST",
      json: { email, password: "prood-test-password-123", name },
    });
    expect(res.status).toBe(200);
    jar.updateFrom(res);
    const meRes = await request("/api/v1/me", { cookieHeader: jar.toHeader() });
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as MeResponse;
    return { jar, userId: me.user.id, email: me.user.email };
  }

  return { app, request, signUpUser, workUseCases };
}

describe(`Work items, authorization & versioned outbox (${targetDb})`, () => {
  it("projects every inventoried event before audit storage and worker delivery", async () => {
    const db = (await createIsolatedDb()).openClient();
    await db.migrate();
    const types = readFileSync("docs/audit-inventory.md", "utf8").split("\n")
      .flatMap(line => /^\| `([a-zA-Z][\w.-]*)` \|/.exec(line)?.[1] ?? []);
    expect(types).toEqual(expect.arrayContaining([
      "approval.answer.denied", "operation.execute.denied", "dueChange.request.denied",
      "project.section.create.denied", "task.activity.read.denied", "task.timeline.read.denied",
      "automation.rule.publish", "automation.applied", "automation.undo",
    ]));
    expect(types.length).toBeGreaterThan(150);
    types.push("future.event");
    const ids = createSystemIdGenerator();
    const now = "2026-12-01T12:00:00.000Z";
    const marker = "D1_PRIVATE_MARKER";
    const taskId = ids.next("tsk");
    const actorId = ids.next("usr");
    await db.uow.run(repos => repos.users.create({
      id: actorId, email: "audit@example.com", displayName: "Audit fixture", createdAt: now,
    }));
    const record = (eventType: string, outcome: "succeeded" | "denied" = "succeeded") => ({
      id: ids.next("out"), eventId: ids.next("evt"), schemaVersion: OUTBOX_SCHEMA_VERSION,
      workspaceId: null, projectId: null, eventType, action: "test.update", outcome,
      actorUserId: actorId, actorType: "user", channel: "web", targetType: "task", targetId: taskId,
      reasonCode: outcome === "denied" ? "FORBIDDEN" : null, occurredAt: now,
      payload: {
        taskId, taskVersion: 7, changes: { title: marker, body: marker, [marker]: marker },
        email: marker + "@example.org", displayName: marker, token: marker, message: marker,
        comment: marker, note: { text: marker }, ipAddress: "192.0.2.44", path: "/" + marker,
        userId: marker, fields: [marker], detail: marker,
      },
    } as const);
    await expect(db.uow.run(async repos => {
      await repos.outbox.append(record("task.updated"));
      throw new Error("rollback snapshot");
    })).rejects.toThrow("rollback snapshot");
    expect(await db.kysely.selectFrom("business_event_data").select("event_id").execute()).toEqual([]);
    // Synthetic storage/dispatch contract, independent of which actions emit these outcomes.
    const inputs = types.flatMap(type => [record(type), record(type, "denied")]);
    const expected = new Map(inputs.map(input => [input.eventId, input]));
    await db.uow.run(async repos => {
      for (const input of inputs) await repos.outbox.append(input);
    });
    const rows = await db.kysely.selectFrom("outbox_events").selectAll().execute();
    const expectedTypes = inputs.map(input => input.eventType).sort();
    expect(rows.map(row => row.event_type).sort()).toEqual(expectedTypes);
    for (const row of rows) {
      expect(JSON.stringify(row), row.event_type).not.toMatch(/D1_PRIVATE_MARKER|192\.0\.2\.44/);
      expect(JSON.parse(row.payload_json)).toMatchObject({ taskId, taskVersion: 7, changedFields: ["body", "title"] });
    }
    // Keep checking every type even when the inventory outgrows one worker batch.
    const claimedTypes: string[] = [];
    while (claimedTypes.length < inputs.length) {
      const claimed = await db.uow.run(repos => repos.outbox.claimNext!({
        leaseOwner: "audit-test", nowIso: now, leaseExpiresAt: "2026-12-01T12:01:00.000Z", limit: 100,
      }));
      expect(claimed.length).toBeGreaterThan(0);
      expect(JSON.stringify(claimed)).not.toMatch(/D1_PRIVATE_MARKER|192\.0\.2\.44/);
      for (const event of claimed) {
        const input = expected.get(event.eventId);
        expect(input).toBeDefined();
        expect(event).toMatchObject({
          eventType: input!.eventType, actorUserId: actorId, actorType: "user", targetId: taskId,
          targetType: "task", action: "test.update", channel: "web",
          outcome: input!.outcome, reasonCode: input!.reasonCode,
        });
        expected.delete(event.eventId);
        claimedTypes.push(event.eventType);
      }
    }
    expect(expected.size).toBe(0);
    expect(claimedTypes.sort()).toEqual(expectedTypes);
    const business = await db.kysely.selectFrom("business_event_data").selectAll().execute();
    expect(business.some(row => row.snapshot_json.includes(marker))).toBe(true);
    await db.kysely.deleteFrom("outbox_events").execute();
    expect(await db.kysely.selectFrom("business_event_data").selectAll().execute()).toEqual([]);
  });

  it("upgrades from v4 to v5 preserving existing workspaces and users", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    const ids = createSystemIdGenerator();
    const wksId = ids.next("wks");
    const usrId = ids.next("usr");
    const now = "2026-11-27T13:00:00.000Z";

    await db.migrate({ targetVersion: 4 });
    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wksId,
        slug: "v4-ws",
        name: "V4 Workspace",
        createdAt: now,
      });
    });
    await insertLegacyUser(db, {
      id: usrId,
      email: "v4@example.com",
      displayName: "V4 User",
      createdAt: now,
    });

    const v5 = await db.migrate();
    expect(v5).toEqual({
      appliedVersions: [5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90],
      currentVersion: 90,
    });

    const loaded = await db.uow.run(async (repos) => ({
      ws: await repos.workspaces.findById(wksId),
      usr: await repos.users.findById(usrId),
      outbox: await repos.outbox.listAll(),
    }));
    expect(loaded.ws?.slug).toBe("v4-ws");
    expect(loaded.usr?.email).toBe("v4@example.com");
    expect(loaded.outbox).toEqual([]);
  });

  it("enforces mandatory immutable tsk_* public IDs on general & development tasks and rolls back atomically if outbox append fails", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const ids = createSystemIdGenerator();
    const harness = createServerHarness(db);

    const wksId = ids.next("wks");
    const now = "2026-11-27T13:10:00.000Z";
    await db.uow.run((repos) =>
      repos.workspaces.create({
        id: wksId,
        slug: "alpha-ws",
        name: "Alpha Workspace",
        createdAt: now,
      }),
    );

    const admin = await harness.signUpUser("admin-atomic@example.com", "Admin");
    await db.uow.run((repos) =>
      repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wksId,
        userId: admin.userId,
        role: "admin",
        createdAt: now,
      }),
    );

    // 1. Create general and development projects
    const genProjRes = await harness.request(`/api/v1/workspaces/${wksId}/projects`, {
      method: "POST",
      cookieHeader: admin.jar.toHeader(),
      json: { name: "General Ops", kind: "general", visibility: "workspace" },
    });
    expect(genProjRes.status).toBe(201);
    const genProject = ((await genProjRes.json()) as ProjectResponse).project;

    const devProjRes = await harness.request(`/api/v1/workspaces/${wksId}/projects`, {
      method: "POST",
      cookieHeader: admin.jar.toHeader(),
      json: { name: "Core Dev", kind: "development", visibility: "workspace" },
    });
    expect(devProjRes.status).toBe(201);
    const devProject = ((await devProjRes.json()) as ProjectResponse).project;

    // 2. Tasks in both project kinds carry immutable tsk_* public IDs + committed succeeded outbox events
    const genTaskRes = await harness.request(
      `/api/v1/projects/${genProject.id}/tasks`,
      {
        method: "POST",
        cookieHeader: admin.jar.toHeader(),
        json: { title: "General Task 1" },
      },
    );
    expect(genTaskRes.status).toBe(201);
    const genTask = ((await genTaskRes.json()) as TaskResponse).task;
    expect(isValidTaskPublicIdFormat(genTask.id)).toBe(true);

    const devTaskRes = await harness.request(
      `/api/v1/projects/${devProject.id}/tasks`,
      {
        method: "POST",
        cookieHeader: admin.jar.toHeader(),
        json: { title: "Dev Task 1" },
      },
    );
    expect(devTaskRes.status).toBe(201);
    const devTask = ((await devTaskRes.json()) as TaskResponse).task;
    expect(isValidTaskPublicIdFormat(devTask.id)).toBe(true);

    // 3. Reject attempting to mutate public ID via PATCH
    const mutateIdRes = await harness.request(`/api/v1/tasks/${genTask.id}`, {
      method: "PATCH",
      cookieHeader: admin.jar.toHeader(),
      json: { id: ids.next("tsk"), title: "Mutated" },
    });
    expect(mutateIdRes.status).toBe(400);

    // 4. DB constraints reject NULL id and duplicate id on tasks
    let nullTaskErr: unknown;
    try {
      await db.kysely
        .insertInto("tasks")
        .values({
          id: null as unknown as string,
          workspace_id: wksId,
          project_id: genProject.id,
          parent_task_id: null,
          status_id: null,
          title: "Null ID",
          description: "",
          assignee_id: null,
          created_by: admin.userId,
          due_on: null,
          completed_at: null,
          position: 0,
          created_at: now,
          updated_at: now,
        })
        .execute();
    } catch (error) {
      nullTaskErr = error;
    }
    try {
      if (targetDb === "sqlite") {
        mapSqliteError(nullTaskErr);
      } else {
        mapPostgresError(nullTaskErr);
      }
    } catch (mapped) {
      expect(isPersistenceError(mapped, "NOT_NULL_VIOLATION")).toBe(true);
    }

    let dupTaskErr: unknown;
    try {
      await db.kysely
        .insertInto("tasks")
        .values({
          id: genTask.id,
          workspace_id: wksId,
          project_id: genProject.id,
          parent_task_id: null,
          status_id: null,
          title: "Dup ID",
          description: "",
          assignee_id: null,
          created_by: admin.userId,
          due_on: null,
          completed_at: null,
          position: 0,
          created_at: now,
          updated_at: now,
        })
        .execute();
    } catch (error) {
      dupTaskErr = error;
    }
    try {
      if (targetDb === "sqlite") {
        mapSqliteError(dupTaskErr);
      } else {
        mapPostgresError(dupTaskErr);
      }
    } catch (mapped) {
      expect(isPersistenceError(mapped, "UNIQUE_VIOLATION")).toBe(true);
    }

    // 5. Outbox failure rolls back both createTask and updateTask atomically
    const faultInjectingUow: UnitOfWork = {
      run: (fn) =>
        db.uow.run((repos) =>
          fn({
            ...repos,
            outbox: {
              ...repos.outbox,
              append: async () => {
                throw new Error("Simulated outbox write failure");
              },
            },
          }),
        ),
    };
    const faultyWork = createWorkUseCases({
      uow: faultInjectingUow,
      idGenerator: ids,
      clock: { now: () => new Date(now) },
    });
    const actor = {
      userId: admin.userId,
      actorType: "user" as const,
      channel: "web" as const,
    };

    await expect(
      faultyWork.createTask(actor, genProject.id, { title: "Should Rollback" }),
    ).rejects.toThrow("Simulated outbox write failure");

    const tasksAfterFailedCreate = await db.uow.run((repos) =>
      repos.tasks.listByProject(genProject.id),
    );
    expect(tasksAfterFailedCreate).toHaveLength(1);
    expect(tasksAfterFailedCreate[0]?.id).toBe(genTask.id);

    await expect(
      faultyWork.updateTask(actor, genTask.id, { title: "Rollback Update" }),
    ).rejects.toThrow("Simulated outbox write failure");

    const unchangedTask = await db.uow.run((repos) =>
      repos.tasks.findById(genTask.id),
    );
    expect(unchangedTask?.title).toBe("General Task 1");

    const events = await db.uow.run((repos) =>
      repos.outbox.listByWorkspace(wksId),
    );
    expect(events.map((e) => `${e.eventType}:${e.outcome}:${e.schemaVersion}`)).toEqual([
      `project.created:succeeded:${OUTBOX_SCHEMA_VERSION}`,
      `project.created:succeeded:${OUTBOX_SCHEMA_VERSION}`,
      `task.created:succeeded:${OUTBOX_SCHEMA_VERSION}`,
      `task.created:succeeded:${OUTBOX_SCHEMA_VERSION}`,
    ]);
  });

  it("enforces viewer denial, private-project isolation, inherited subtask visibility, and entry auth-failure events", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const ids = createSystemIdGenerator();
    const harness = createServerHarness(db);

    const wksA = ids.next("wks");
    const wksB = ids.next("wks");
    const now = "2026-11-27T13:20:00.000Z";
    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wksA,
        slug: "ws-one",
        name: "Workspace One",
        createdAt: now,
      });
      await repos.workspaces.create({
        id: wksB,
        slug: "ws-two",
        name: "Workspace Two",
        createdAt: now,
      });
    });

    const admin = await harness.signUpUser("admin@example.com", "Admin");
    const assignee = await harness.signUpUser("assignee@example.com", "Assignee");
    const otherMember = await harness.signUpUser("other@example.com", "Other Member");
    const viewer = await harness.signUpUser("viewer@example.com", "Viewer");

    await db.uow.run(async (repos) => {
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wksA,
        userId: admin.userId,
        role: "admin",
        createdAt: now,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wksA,
        userId: assignee.userId,
        role: "member",
        createdAt: now,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wksA,
        userId: otherMember.userId,
        role: "member",
        createdAt: now,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wksA,
        userId: viewer.userId,
        role: "viewer",
        createdAt: now,
      });
      // otherMember also belongs to wksB, admin does not belong to wksB
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wksB,
        userId: otherMember.userId,
        role: "admin",
        createdAt: now,
      });
    });

    // Open workspace project + Private project (only admin + assignee have access; otherMember has workspace membership only)
    const openProjRes = await harness.request(`/api/v1/workspaces/${wksA}/projects`, {
      method: "POST",
      cookieHeader: admin.jar.toHeader(),
      json: { name: "Public Board", kind: "general", visibility: "workspace" },
    });
    const openProj = ((await openProjRes.json()) as ProjectResponse).project;

    const privProjRes = await harness.request(`/api/v1/workspaces/${wksA}/projects`, {
      method: "POST",
      cookieHeader: admin.jar.toHeader(),
      json: { name: "Secret Security", kind: "development", visibility: "private" },
    });
    const privProj = ((await privProjRes.json()) as ProjectResponse).project;

    await db.uow.run((repos) =>
      repos.projects.upsertMembership({
        id: ids.next("mbr"),
        projectId: privProj.id,
        userId: assignee.userId,
        role: "member",
        createdAt: now,
      }),
    );

    // Parent task + 2-level inherited subtasks inside Private project
    const parentRes = await harness.request(`/api/v1/projects/${privProj.id}/tasks`, {
      method: "POST",
      cookieHeader: assignee.jar.toHeader(),
      json: {
        title: "Secret Parent",
        assigneeId: assignee.userId,
      },
    });
    expect(parentRes.status).toBe(201);
    const parentTask = ((await parentRes.json()) as TaskResponse).task;

    const childRes = await harness.request(`/api/v1/projects/${privProj.id}/tasks`, {
      method: "POST",
      cookieHeader: assignee.jar.toHeader(),
      json: {
        title: "Inherited Child Subtask",
        parentTaskId: parentTask.id,
      },
    });
    expect(childRes.status).toBe(201);
    const childTask = ((await childRes.json()) as TaskResponse).task;
    expect(childTask.projectId).toBeNull();
    expect(childTask.effectiveProjectId).toBe(privProj.id);

    const grandChildRes = await harness.request(
      `/api/v1/projects/${privProj.id}/tasks`,
      {
        method: "POST",
        cookieHeader: assignee.jar.toHeader(),
        json: {
          title: "Inherited Grandchild Subtask",
          parentTaskId: childTask.id,
        },
      },
    );
    expect(grandChildRes.status).toBe(201);
    const grandChildTask = ((await grandChildRes.json()) as TaskResponse).task;
    expect(grandChildTask.projectId).toBeNull();
    expect(grandChildTask.effectiveProjectId).toBe(privProj.id);

    // Task in open project
    const openTaskRes = await harness.request(`/api/v1/projects/${openProj.id}/tasks`, {
      method: "POST",
      cookieHeader: admin.jar.toHeader(),
      json: { title: "Open Task" },
    });
    expect(openTaskRes.status).toBe(201);
    const openTask = ((await openTaskRes.json()) as TaskResponse).task;

    // 1. Authorized member reads parent, child, grandchild; project list includes inherited subtasks
    const readGrandchildRes = await harness.request(`/api/v1/tasks/${grandChildTask.id}`, {
      cookieHeader: assignee.jar.toHeader(),
    });
    expect(readGrandchildRes.status).toBe(200);
    expect(((await readGrandchildRes.json()) as TaskResponse).task.effectiveProjectId).toBe(
      privProj.id,
    );

    const privListRes = await harness.request(`/api/v1/projects/${privProj.id}/tasks`, {
      cookieHeader: assignee.jar.toHeader(),
    });
    expect(privListRes.status).toBe(200);
    const privList = ((await privListRes.json()) as TaskListResponse).tasks;
    expect(privList.map((t) => t.id)).toEqual([
      parentTask.id,
      childTask.id,
      grandChildTask.id,
    ]);

    // 2. Non-member of private project gets 404 on child/grandchild subtask & 403 on write
    const verifyHidden = await guardRejectedWrite(db, taskTargets, {
      workspace_id: wksA, event_type: "task.read.denied", actor_user_id: otherMember.userId,
      channel: "web", target_id: childTask.id, reason_code: "FORBIDDEN",
    });
    const nonMemberReadSubtask = await harness.request(`/api/v1/tasks/${childTask.id}`, {
      cookieHeader: otherMember.jar.toHeader(),
    });
    expect(nonMemberReadSubtask.status).toBe(404);
    await verifyHidden();
    const missing = await harness.request("/api/v1/tasks/tsk_missing", {
      cookieHeader: otherMember.jar.toHeader(),
    });
    expect(missing.status).toBe(404);
    expect(await nonMemberReadSubtask.json()).toEqual(await missing.json());

    // 3. Viewer can read open project task, is denied writing on open project with 403
    const viewerReadOpen = await harness.request(`/api/v1/tasks/${openTask.id}`, {
      cookieHeader: viewer.jar.toHeader(),
    });
    expect(viewerReadOpen.status).toBe(200);

    const verifyCreateDenied = await guardRejectedWrite(db, taskTargets, {
      workspace_id: wksA, event_type: "task.create.denied", actor_user_id: viewer.userId,
      channel: "web", target_id: openProj.id, reason_code: "FORBIDDEN",
    });
    const viewerCreateOpen = await harness.request(
      `/api/v1/projects/${openProj.id}/tasks`,
      {
        method: "POST",
        cookieHeader: viewer.jar.toHeader(),
        json: { title: "Viewer Forbidden" },
      },
    );
    expect(viewerCreateOpen.status).toBe(403);
    expect(((await viewerCreateOpen.json()) as ApiErrorResponse).error.code).toBe(
      "FORBIDDEN",
    );

    await verifyCreateDenied();
    const verifyUpdateDenied = await guardRejectedWrite(db, taskTargets, {
      workspace_id: wksA, event_type: "task.update.denied", actor_user_id: viewer.userId,
      channel: "web", target_id: openTask.id, reason_code: "FORBIDDEN",
    });
    const viewerUpdateOpen = await harness.request(`/api/v1/tasks/${openTask.id}`, {
      method: "PATCH",
      cookieHeader: viewer.jar.toHeader(),
      json: { title: "Viewer Mutated", expectedVersion: openTask.version },
    });
    expect(viewerUpdateOpen.status).toBe(403);
    await verifyUpdateDenied();

    const unchangedOpen = await db.uow.run((repos) => repos.tasks.findById(openTask.id));
    expect(unchangedOpen?.title).toBe("Open Task");

    // 4. Cross-workspace user cannot access wksB project
    const wksBProjRes = await harness.request(`/api/v1/workspaces/${wksB}/projects`, {
      method: "POST",
      cookieHeader: otherMember.jar.toHeader(),
      json: { name: "WS B Project", kind: "general", visibility: "workspace" },
    });
    const wksBProj = ((await wksBProjRes.json()) as ProjectResponse).project;
    const crossWsRead = await harness.request(`/api/v1/projects/${wksBProj.id}/tasks`, {
      cookieHeader: admin.jar.toHeader(),
    });
    expect(crossWsRead.status).toBe(404);

    // 5. Entry-level auth failures on Web and MCP record outbox events
    const verifyAnonymous = await guardRejectedWrite(db, taskTargets, {
      workspace_id: null, event_type: "auth.failed", actor_user_id: null,
      channel: "web", target_id: null, reason_code: "UNAUTHORIZED",
    });
    const unauthWebRes = await harness.request(`/api/v1/projects/${openProj.id}/tasks`);
    expect(unauthWebRes.status).toBe(401);
    await verifyAnonymous();

    const badLoginRes = await harness.request("/api/auth/sign-in/email", {
      method: "POST",
      json: { email: "admin@example.com", password: "wrong-password" },
    });
    expect(badLoginRes.status).toBe(401);

    const unauthMcpRes = await harness.request("/mcp", {
      method: "POST",
      json: { jsonrpc: "2.0", id: 1, method: "initialize" },
    });
    expect(unauthMcpRes.status).toBe(401);

    // Verify succeeded vs denied & entry-level auth failure events in outbox
    const allOutbox = await db.uow.run((repos) => repos.outbox.listAll());
    for (const evt of allOutbox) {
      expect(isValidEntityId("out", evt.id)).toBe(true);
      expect(isValidEntityId("evt", evt.eventId)).toBe(true);
      expect(evt.schemaVersion).toBe(OUTBOX_SCHEMA_VERSION);
    }

    const deniedEvents = allOutbox.filter((e) => e.outcome === "denied");
    const succeededEvents = allOutbox.filter((e) => e.outcome === "succeeded");

    expect(succeededEvents.some((e) => e.eventType === "task.created")).toBe(true);
    expect(
      deniedEvents.some(
        (e) =>
          e.eventType === "task.create.denied" &&
          e.actorUserId === viewer.userId &&
          e.reasonCode === "FORBIDDEN",
      ),
    ).toBe(true);
    expect(
      deniedEvents.some(
        (e) =>
          e.eventType === "task.update.denied" &&
          e.actorUserId === viewer.userId &&
          e.reasonCode === "FORBIDDEN",
      ),
    ).toBe(true);
    expect(
      deniedEvents.some(
        (e) =>
          e.eventType === "task.read.denied" &&
          e.actorUserId === otherMember.userId &&
          e.targetId === childTask.id,
      ),
    ).toBe(true);
    expect(
      deniedEvents.some(
        (e) =>
          e.eventType === "auth.failed" &&
          e.channel === "web" &&
          e.actorType === "anonymous" &&
          e.reasonCode === "UNAUTHORIZED",
      ),
    ).toBe(true);
    expect(
      deniedEvents.some(
        (e) =>
          e.eventType === "auth.failed" &&
          e.channel === "web" &&
          e.actorType === "anonymous" &&
          e.reasonCode === "AUTH_SIGN_IN_FAILED",
      ),
    ).toBe(true);
    expect(
      deniedEvents.some(
        (e) =>
          e.eventType === "auth.failed" &&
          e.channel === "mcp" &&
          e.actorType === "anonymous",
      ),
    ).toBe(true);
  });

  it("enforces subtask depth limit, validates runtime patch types, records description updates, and handles unverified email across work routes", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const ids = createSystemIdGenerator();
    const harness = createServerHarness(db);

    const wksId = ids.next("wks");
    const preUserId = ids.next("usr");
    const now = "2026-11-27T13:30:00.000Z";
    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wksId,
        slug: "hardening-ws",
        name: "Hardening Workspace",
        createdAt: now,
      });
      await repos.users.create({
        id: preUserId,
        email: "pre-existing@example.com",
        displayName: "Pre Existing",
        createdAt: now,
      });
    });

    const owner = await harness.signUpUser("owner-depth@example.com", "Owner");
    await db.uow.run((repos) =>
      repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wksId,
        userId: owner.userId,
        role: "admin",
        createdAt: now,
      }),
    );

    const projRes = await harness.request(`/api/v1/workspaces/${wksId}/projects`, {
      method: "POST",
      cookieHeader: owner.jar.toHeader(),
      json: { name: "Depth Test Project", kind: "general", visibility: "workspace" },
    });
    expect(projRes.status).toBe(201);
    const project = ((await projRes.json()) as ProjectResponse).project;

    // 1. Subtask depth limit: root (depth 0) + 15 inherited levels (depth 1..15) succeed and remain readable
    let parentId: string | undefined;
    for (let level = 0; level < 16; level += 1) {
      const res = await harness.request(`/api/v1/projects/${project.id}/tasks`, {
        method: "POST",
        cookieHeader: owner.jar.toHeader(),
        json: {
          title: `Level ${level}`,
          ...(parentId ? { parentTaskId: parentId } : {}),
        },
      });
      expect(res.status).toBe(201);
      parentId = ((await res.json()) as TaskResponse).task.id;
    }
    expect((await harness.request(`/api/v1/tasks/${parentId}`, { cookieHeader: owner.jar.toHeader() })).status).toBe(200);

    // Level 16 (depth 16, exceeding MAX_PARENT_HOPS=16) must be rejected with 400
    const tooDeepRes = await harness.request(`/api/v1/projects/${project.id}/tasks`, {
      method: "POST",
      cookieHeader: owner.jar.toHeader(),
      json: { title: "Level 16 too deep", parentTaskId: parentId },
    });
    expect(tooDeepRes.status).toBe(400);
    expect(((await tooDeepRes.json()) as ApiErrorResponse).error.code).toBe("VALIDATION_ERROR");

    // 2. Runtime JSON / patch type validation -> 400 VALIDATION_ERROR (never 500)
    const rootList = ((await (
      await harness.request(`/api/v1/projects/${project.id}/tasks`, {
        cookieHeader: owner.jar.toHeader(),
      })
    ).json()) as TaskListResponse).tasks;
    const targetTaskId = rootList[0]!.id;

    for (const invalidPatch of [
      { title: 123 },
      { title: null },
      { description: 42 },
      "primitive-body",
    ]) {
      const badPatchRes = await harness.request(`/api/v1/tasks/${targetTaskId}`, {
        method: "PATCH",
        cookieHeader: owner.jar.toHeader(),
        json: invalidPatch,
      });
      expect(badPatchRes.status).toBe(400);
      expect(((await badPatchRes.json()) as ApiErrorResponse).error.code).toBe(
        "VALIDATION_ERROR",
      );
    }

    // 3. Description-only PATCH records `description` inside `task.updated` outbox `changes`
    const descUpdateRes = await harness.request(`/api/v1/tasks/${targetTaskId}`, {
      method: "PATCH",
      cookieHeader: owner.jar.toHeader(),
      json: { description: "Updated audit description", expectedVersion: 1 },
    });
    expect(descUpdateRes.status).toBe(200);
    expect(((await descUpdateRes.json()) as TaskResponse).task.description).toBe(
      "Updated audit description",
    );

    const wsOutbox = await db.uow.run((repos) => repos.outbox.listByWorkspace(wksId));
    const latestUpdate = wsOutbox.filter((e) => e.eventType === "task.updated").pop();
    expect(latestUpdate?.payload.changes).toEqual({
      description: "Updated audit description",
    });

    const audit = await db.kysely.selectFrom("outbox_events").selectAll()
      .where("event_id", "=", latestUpdate!.eventId).executeTakeFirstOrThrow();
    expect(JSON.stringify(audit)).not.toContain("Updated audit description");
    expect(JSON.parse(audit.payload_json).changedFields).toContain("description");

    // 4. Unverified sign-up session sharing pre-existing email returns 403 error.emailVerificationRequired across all work routes
    const unverifiedJar = new CookieJar();
    const signupRes = await harness.request("/api/auth/sign-up/email", {
      method: "POST",
      json: {
        email: "pre-existing@example.com",
        password: "hijack-password-123",
        name: "Unverified",
      },
    });
    expect(signupRes.status).toBe(200);
    unverifiedJar.updateFrom(signupRes);

    for (const reqSpec of [
      { path: `/api/v1/workspaces/${wksId}/projects`, method: "GET" as const },
      {
        path: `/api/v1/workspaces/${wksId}/projects`,
        method: "POST" as const,
        json: { name: "Blocked" },
      },
      { path: `/api/v1/projects/${project.id}/tasks`, method: "GET" as const },
      {
        path: `/api/v1/projects/${project.id}/tasks`,
        method: "POST" as const,
        json: { title: "Blocked" },
      },
      { path: `/api/v1/tasks/${targetTaskId}`, method: "GET" as const },
      {
        path: `/api/v1/tasks/${targetTaskId}`,
        method: "PATCH" as const,
        json: { title: "Blocked", expectedVersion: 1 },
      },
    ]) {
      const res = await harness.request(reqSpec.path, {
        method: reqSpec.method,
        cookieHeader: unverifiedJar.toHeader(),
        json: reqSpec.json,
      });
      expect(res.status).toBe(403);
      expect(((await res.json()) as ApiErrorResponse).error.messageKey).toBe(
        "error.emailVerificationRequired",
      );
    }

    const allEvents = await db.uow.run((repos) => repos.outbox.listAll());
    expect(
      allEvents.filter((e) => e.reasonCode === "EMAIL_VERIFICATION_REQUIRED").length,
    ).toBeGreaterThanOrEqual(6);

    if (targetDb === "sqlite" && ctx.sqliteFilePath) {
      const sqliteConn = openSqliteConnection(ctx.sqliteFilePath);
      try {
        const rows = sqliteConn
          .prepare(
            "EXPLAIN QUERY PLAN SELECT * FROM tasks WHERE project_id = ? ORDER BY sort_order ASC, id ASC",
          )
          .all(project.id) as Array<{ detail: string }>;
        const planText = rows.map((r) => r.detail).join(" | ");
        expect(planText).toContain("SEARCH tasks USING INDEX tasks_project_sort_idx");
        expect(planText).not.toContain("SCAN tasks");
        expect(planText).not.toContain("USE TEMP B-TREE");

        const parentPlanRows = sqliteConn
          .prepare(
            "EXPLAIN QUERY PLAN SELECT * FROM tasks WHERE parent_task_id IN (?, ?) ORDER BY sort_order ASC, id ASC",
          )
          .all(targetTaskId, parentId) as Array<{ detail: string }>;
        const parentPlanText = parentPlanRows.map((r) => r.detail).join(" | ");
        expect(parentPlanText).toContain(
          "SEARCH tasks USING INDEX tasks_parent_sort_idx",
        );
        expect(parentPlanText).not.toContain("SCAN tasks");
      } finally {
        sqliteConn.close();
      }
    }
  });

  it("batches descendant lookups per level in listProjectTasks and across large parent ID batches", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const ids = createSystemIdGenerator();

    const wksId = ids.next("wks");
    const ownerId = ids.next("usr");
    const now = "2026-11-27T14:00:00.000Z";

    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wksId,
        slug: "batch-subtasks-ws",
        name: "Batch Subtasks Workspace",
        createdAt: now,
      });
      await repos.users.create({
        id: ownerId,
        email: "batch-owner@example.com",
        displayName: "Batch Owner",
        createdAt: now,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wksId,
        userId: ownerId,
        role: "admin",
        createdAt: now,
      });
    });

    const actor = {
      userId: ownerId,
      actorType: "user" as const,
      channel: "web" as const,
    };

    const baseWork = createWorkUseCases({
      uow: db.uow,
      idGenerator: ids,
      clock: { now: () => new Date(now) },
    });

    const createdProj = await baseWork.createProject(actor, wksId, {
      name: "Batch Tree Project",
      kind: "general",
      visibility: "workspace",
    });
    expect(createdProj.ok).toBe(true);
    if (!createdProj.ok) throw new Error("expected project creation");
    const projectId = createdProj.data.project.id;

    // Create 10 flat leaf tasks + 1 parent -> 2 children -> 1 grandchild (14 tasks total, depth 3).
    const flatTaskIds: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      const leaf = await baseWork.createTask(actor, projectId, {
        title: `Leaf ${i}`,
      });
      expect(leaf.ok).toBe(true);
      if (leaf.ok) flatTaskIds.push(leaf.data.task.id);
    }

    const treeParent = await baseWork.createTask(actor, projectId, {
      title: "Tree Parent",
    });
    expect(treeParent.ok).toBe(true);
    if (!treeParent.ok) throw new Error("expected parent");

    const childA = await baseWork.createTask(actor, projectId, {
      title: "Tree Child A",
      parentTaskId: treeParent.data.task.id,
    });
    const childB = await baseWork.createTask(actor, projectId, {
      title: "Tree Child B",
      parentTaskId: treeParent.data.task.id,
    });
    expect(childA.ok && childB.ok).toBe(true);
    if (!childA.ok || !childB.ok) throw new Error("expected children");

    const grandchild = await baseWork.createTask(actor, projectId, {
      title: "Tree Grandchild",
      parentTaskId: childA.data.task.id,
    });
    expect(grandchild.ok).toBe(true);
    if (!grandchild.ok) throw new Error("expected grandchild");

    let listSubtasksCalls = 0;
    let listSubtasksByParentIdsCalls = 0;
    const countingUow: UnitOfWork = {
      run: (fn) =>
        db.uow.run((repos) =>
          fn({
            ...repos,
            tasks: {
              ...repos.tasks,
              listSubtasks: async (parentTaskId) => {
                listSubtasksCalls += 1;
                return repos.tasks.listSubtasks(parentTaskId);
              },
              listSubtasksByParentIds: async (parentTaskIds) => {
                listSubtasksByParentIdsCalls += 1;
                return repos.tasks.listSubtasksByParentIds(parentTaskIds);
              },
            },
          }),
        ),
    };

    const countingWork = createWorkUseCases({
      uow: countingUow,
      idGenerator: ids,
      clock: { now: () => new Date(now) },
    });

    const listed = await countingWork.listProjectTasks(actor, projectId);
    expect(listed.ok).toBe(true);
    if (!listed.ok) throw new Error("expected task list");

    expect(listed.data.tasks).toHaveLength(14);
    expect(
      listed.data.tasks.every((task) => task.effectiveProjectId === projectId),
    ).toBe(true);
    expect(listSubtasksCalls).toBe(0);
    // Level 0 (11 direct tasks) -> [childA, childB], Level 1 ([childA, childB]) -> [grandchild], Level 2 ([grandchild]) -> [].
    expect(listSubtasksByParentIdsCalls).toBe(3);

    // Exercise >200 parent IDs across two chunks (merge-sort + deduplication path).
    const largeParentBatch = Array.from({ length: 250 }, () => ids.next("tsk"));
    largeParentBatch.unshift(treeParent.data.task.id); // in chunk 1
    largeParentBatch.push(childA.data.task.id); // in chunk 2
    largeParentBatch.push(treeParent.data.task.id); // duplicate parent ID

    const batchRows = await db.uow.run((repos) =>
      repos.tasks.listSubtasksByParentIds(largeParentBatch),
    );
    const expectedOrder = [
      childA.data.task,
      childB.data.task,
      grandchild.data.task,
    ]
      .sort((a, b) => {
        if (a.sortOrder !== b.sortOrder) {
          return a.sortOrder < b.sortOrder ? -1 : 1;
        }
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      })
      .map((t) => t.id);
    expect(batchRows.map((t) => t.id)).toEqual(expectedOrder);
  });
  it("pins both subscribers at commit, fences leases and filters real transitions across Web and MCP operations", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);
    const ids = createSystemIdGenerator();
    const h = createServerHarness(db);
    const workspace = ids.next("wks");
    const user = await h.signUpUser("flow@example.com", "Owner");
    let now = Date.now();
    const clock = { now: () => new Date(now) };
    await db.uow.run(async (r) => {
      await r.workspaces.create({
        id: workspace,
        slug: "business",
        name: "Business",
        createdAt: clock.now().toISOString(),
      });
      await r.memberships.create({
        id: ids.next("mbr"),
        workspaceId: workspace,
        userId: user.userId,
        role: "admin",
        createdAt: clock.now().toISOString(),
      });
    });
    const actor = { userId: user.userId, actorType: "user", channel: "mcp" } as const;
    const created = await h.workUseCases.createProject(actor, workspace, {
      name: "Board",
      kind: "general",
      visibility: "private",
    });
    if (!created.ok) throw Error("project");
    const project = created.data.project;
    const definition = {
      when: "assignee.changed",
      from: null,
      to: user.userId,
      action: { field: "statusId", value: project.statuses[0]!.id },
    } as const;
    for (const rule of ["one", "two"])
      await db.uow.run((r) =>
        r.automation.save(
          {
            project: project.id,
            rule,
            actor: user.userId,
            enabled: true,
            revision: 1,
            delegation: 1,
            definition,
          },
          0,
        ),
      );
    const task = await h.workUseCases.createTask(actor, project.id, { title: "Review" });
    if (!task.ok) throw Error("task");
    const id = task.data.task.id;
    const web = await h.request("/api/v1/tasks/" + id, {
      method: "PATCH",
      cookieHeader: user.jar.toHeader(),
      json: { assigneeId: user.userId, expectedVersion: task.data.task.version },
    });
    expect(web.status).toBe(200);
    expect((await h.workUseCases.updateTask(actor, id, { assigneeId: user.userId })).ok).toBe(
      true,
    );
    expect(
      (await h.workUseCases.updateTask(actor, id, { description: "ordinary edit" })).ok,
    ).toBe(true);
    const deps = { uow: db.uow, idGenerator: ids, clock };
    const original = (await db.uow.run((r) => r.outbox.listByWorkspace(workspace))).find(
      (e) => e.eventType === "task.updated",
    )!;
    // Historical patches lack a preimage. A matching event in a rolled-back transaction is invisible too.
    await db.uow.run((r) =>
      routeTaskEvent(r, {
        ...original,
        eventId: ids.next("evt"),
        payload: { changes: { assigneeId: user.userId } },
      }),
    );
    await expect(
      db.uow.run(async (r) => {
        const e = await r.outbox.append({
          ...original,
          id: ids.next("out"),
          eventId: ids.next("evt"),
          payload: {
            before: { assigneeId: null },
            after: { assigneeId: user.userId },
            taskVersion: 2,
          },
        });
        await routeTaskEvent(r, e);
        throw Error("abort task change");
      }),
    ).rejects.toThrow("abort task change");
    const seen: Delivery[] = [];
    await expect(
      deliverNext(
        deps,
        workspace,
        (d) => {
          seen.push(d);
          throw Error("lost acknowledgement");
        },
        10,
      ),
    ).rejects.toThrow("lost acknowledgement");
    await db.uow.run((r) =>
      r.automation.save(
        {
          project: project.id,
          rule: "one",
          revision: 2,
          delegation: 1,
          actor: user.userId,
          enabled: true,
          definition,
        },
        1,
      ),
    );
    expect(
      await deliverNext(deps, workspace, (d) => {
        seen.push(d);
        return "second";
      }),
    ).toBe(true);
    expect(
      await deliverNext(deps, ids.next("wks"), () => {
        throw Error("crossed workspace");
      }),
    ).toBe(false);
    now += 11;
    const reopened = ctx.openClient();
    expect(
      await deliverNext({ ...deps, uow: reopened.uow }, workspace, (d) => {
        seen.push(d);
        return "first";
      }),
    ).toBe(true);
    expect(seen.map((d) => [d.rule, d.revision])).toEqual([
      ["one", 1],
      ["two", 1],
      ["one", 1],
    ]);
    expect(seen[2]).toEqual(seen[0]);
    expect(seen[0]!.proposal.version).toBe(2);
    expect(
      await deliverNext(deps, workspace, () => {
        throw Error("extra delivery");
      }),
    ).toBe(false);
    await h.workUseCases.updateTask(actor, id, { assigneeId: null });
    await h.workUseCases.updateTask(actor, id, { assigneeId: user.userId });
    expect(
      await deliverNext(deps, workspace, (d) => {
        expect(d.revision).toBe(2);
        expect(d.proposal.version).toBe(6);
        return "next";
      }),
    ).toBe(true);
    // Leave the second subscriber with a live, then expired owner while another client confirms.
    let release!: (id: string) => void, entered!: () => void;
    const receiving = new Promise<void>((r) => {
      entered = r;
    });
    const waiting = deliverNext(
      deps,
      workspace,
      () => {
        entered();
        return new Promise<string>((r) => {
          release = r;
        });
      },
      5,
    );
    await receiving;
    now += 10;
    expect(await deliverNext({ ...deps, uow: reopened.uow }, workspace, () => "winner")).toBe(
      true,
    );
    release("obsolete");
    expect(await waiting).toBe(false);
    expect(await deps.uow.run((r) => r.automation.lookup(workspace, "obsolete"))).toBeNull();
    const manualDefinition = { when: "manual", action: definition.action };
    expect(
      (
        await h.workUseCases.manageAutomation(actor, project.id, "manual", {
          op: "publish",
          revision: 0,
          delegate: user.userId,
          definition: manualDefinition,
        })
      ).ok,
    ).toBe(true);
    // Stop at the selection boundary. On PG use a second connection for a real concurrent commit.
    let selected = false;
    const racingWork = createWorkUseCases({
      ...deps,
      uow: {
        run: (fn) =>
          db.uow.run((repos) =>
            fn({
              ...repos,
              automation: {
                ...repos.automation,
                rules: async (projectId) => {
                  const rules = await repos.automation.rules(projectId);
                  if (!selected) {
                    selected = true;
                    const rule = rules.find((r) => r.rule === "manual")!;
                    const stopped = { ...rule, enabled: false, revision: 2, delegation: 2 };
                    const saved =
                      targetDb === "postgres"
                        ? await reopened.uow.run((r) => r.automation.save(stopped, 1))
                        : await repos.automation.save(stopped, 1);
                    expect(saved).toBe(true);
                  }
                  return rules;
                },
              },
            }),
          ),
      },
    });
    const started = await racingWork.manualAutomation(actor, project.id, "manual", id);
    expect(started.ok).toBe(true);
    if (!started.ok) throw Error("manual start");
    expect(
      await deliverNext(deps, workspace, (d) => {
        expect([d.event, d.rule, d.revision]).toEqual([started.data.event, "manual", 1]);
        return "manual-run";
      }),
    ).toBe(true);
    expect(
      (
        await h.workUseCases.prepareAutomation(
          workspace,
          started.data.event,
          "manual",
          "manual-run",
          project.id,
          1,
        )
      ).status,
    ).toBe("denied");
    // The recipient in a trigger filter can disappear even while the proposed status stays valid.
    const candidate = await h.signUpUser("reviewer@example.com", "Reviewer");
    const createdAt = clock.now().toISOString();
    await db.uow.run(async (r) => {
      await r.memberships.create({
        id: ids.next("mbr"),
        workspaceId: workspace,
        userId: candidate.userId,
        role: "member",
        createdAt,
      });
      await r.projects.upsertMembership({
        id: ids.next("mbr"),
        projectId: project.id,
        userId: candidate.userId,
        role: "admin",
        createdAt,
      });
    });
    const publish = await h.workUseCases.manageAutomation(actor, project.id, "review", {
      op: "publish",
      revision: 0,
      delegate: user.userId,
      definition: { ...definition, from: user.userId, to: candidate.userId },
    });
    expect(publish.ok).toBe(true);
    expect(
      (await h.workUseCases.updateTask(actor, id, { assigneeId: candidate.userId })).ok,
    ).toBe(true);
    let matched!: Delivery;
    expect(
      await deliverNext(deps, workspace, (d) => {
        matched = d;
        return "review-run";
      }),
    ).toBe(true);
    expect(matched.rule).toBe("review");
    await db.kysely
      .deleteFrom("project_memberships")
      .where("project_id", "=", project.id)
      .where("user_id", "=", candidate.userId)
      .execute();
    expect(
      (
        await h.workUseCases.prepareAutomation(
          workspace,
          matched.event,
          matched.rule,
          "review-run",
          project.id,
          1,
        )
      ).status,
    ).toBe("denied");
    expect((await db.uow.run(r => r.outbox.listByWorkspace(workspace)))
      .filter(e => e.eventType === "automation.denied" && e.payload.rule === matched.rule))
      .toContainEqual(expect.objectContaining({ action: "automation.prepare", outcome: "denied" }));
    await db.kysely
      .deleteFrom("workspace_memberships")
      .where("workspace_id", "=", workspace)
      .where("user_id", "=", user.userId)
      .execute();
    await db.kysely
      .updateTable("workspace_memberships")
      .set({ role: "admin" })
      .where("workspace_id", "=", workspace)
      .where("user_id", "=", candidate.userId)
      .execute();
    const stopped = await h.workUseCases.manageAutomation(
      { ...actor, userId: candidate.userId },
      project.id,
      "review",
      { op: "stop", revision: 1 },
    );
    expect(stopped.ok && stopped.data.delegateName).toBe(user.userId);
  });
  it("commits automation receipts, task changes and derived events together across replay and decisions", async () => {
    const ctx = await createIsolatedDb(),
      db = ctx.openClient();
    await db.migrate({targetVersion:8});
    const ids = createSystemIdGenerator();
    const ownerId = ids.next("usr");
    await insertLegacyUser(db, {
      id: ownerId,
      email: "effects@example.com",
      displayName: "Manager",
      createdAt: new Date().toISOString(),
    });
    const owner = { userId: ownerId, email: "effects@example.com" },
      workspace = ids.next("wks");
    const actor = { userId: owner.userId, actorType: "user", channel: "web" } as const;
    const projectId = ids.next("prj");
    const statusId = ids.next("sts");
    const taskId = ids.next("tsk");
    const createdAt = new Date().toISOString();
    await db.uow.run(async (r) => {
      await r.workspaces.create({
        id: workspace,
        slug: "effects",
        name: "Effects",
        createdAt,
      });
      await r.memberships.create({
        id: ids.next("mbr"),
        workspaceId: workspace,
        userId: owner.userId,
        role: "admin",
        createdAt,
      });
      await r.projects.create({
        id: projectId,
        workspaceId: workspace,
        kind: "general",
        visibility: "private",
        name: "Board",
        description: "",
        createdAt,
      });
      await r.statuses.create({
        id: statusId,
        workspaceId: workspace,
        projectId,
        name: "Todo",
        category: "todo",
        position: 0,
        createdAt,
      });
    });
    await db.kysely
      .insertInto("tasks")
      .values({
        id: taskId,
        workspace_id: workspace,
        project_id: projectId,
        parent_task_id: null,
        status_id: statusId,
        title: "Review",
        description: "",
        assignee_id: null,
        created_by: owner.userId,
        due_on: null,
        completed_at: null,
        position: 0,
        created_at: createdAt,
        updated_at: createdAt,
      })
      .execute();
    const project = { id: projectId };
    const task = { id: taskId };
    const legacyEventId = ids.next("evt");
    const legacyRule = {
      project: projectId,
      rule: "legacy",
      revision: 1,
      delegation: 1,
      actor: owner.userId,
      enabled: true,
      definition: { when: "manual", action: { field: "assigneeId", value: owner.userId } },
    } as const;
    const legacyEnvelope = {
      organization: workspace,
      project: projectId,
      event: legacyEventId,
      rule: "legacy",
      revision: 1,
      delegation: 1,
      at: new Date().toISOString(),
      proposal: {
        actor: owner.userId,
        delegate: owner.userId,
        delegation: 1,
        origin: "manual",
        task: taskId,
        version: 1,
        definition: {
          when: "manual",
          apply: false,
          reversible: false,
          ifUnassigned: false,
          action: { field: "assigneeId", value: owner.userId },
        },
        fields: { before: {}, after: {}, changes: {} },
      },
    } as const;
    await db.uow.run(async (r) => {
      const nowIso = new Date().toISOString();
      await r.outbox.append({
        id: ids.next("out"),
        eventId: legacyEventId,
        schemaVersion: 1,
        workspaceId: workspace,
        projectId,
        eventType: "task.manual",
        action: "automation.manual",
        outcome: "succeeded",
        actorUserId: owner.userId,
        actorType: "user",
        channel: "web",
        targetType: "task",
        targetId: taskId,
        reasonCode: null,
        payload: { taskId, projectId },
        occurredAt: nowIso,
      });
    });
    await db.kysely
      .insertInto("automation_rules" as never)
      .values({
        project: legacyRule.project,
        rule: legacyRule.rule,
        revision: legacyRule.revision,
        delegation: legacyRule.delegation,
        actor: legacyRule.actor,
        enabled: Number(legacyRule.enabled),
        definition: JSON.stringify(legacyRule.definition),
      } as never)
      .execute();
    await db.kysely
      .insertInto("automation_deliveries" as never)
      .values({
        workspace: legacyEnvelope.organization,
        project: legacyEnvelope.project,
        event: legacyEnvelope.event,
        rule: legacyEnvelope.rule,
        envelope: JSON.stringify(legacyEnvelope),
        token: null,
        expires: null,
        run: null,
        reason: null,
      } as never)
      .execute();
    expect((await db.migrate()).appliedVersions).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90]);
    await enableExampleDomainSignups(db);
    const h = createServerHarness(db);
    const deps = { uow: db.uow, idGenerator: ids, clock: { now: () => new Date() } };
    const w = h.workUseCases;
    expect(await deliverNext(deps, workspace, () => "legacy-run")).toBe(true);
    expect((await w.prepareAutomation(workspace, legacyEventId, "legacy", "legacy-run", project.id, 1)).status).toBe("prepared");
    expect((await w.executeAutomation(workspace, legacyEventId, "legacy", "legacy-run", project.id, 1)).status).toBe("prepared");
    expect(await db.uow.run(r=>r.automation.receipt(workspace,"legacy-run"))).toBeNull();
    const definition = {
      when: "manual",
      apply: true,
      reversible: true,
      ifUnassigned: true,
      action: { field: "assigneeId", value: owner.userId },
    };
    expect(
      (
        await w.manageAutomation(actor, project.id, "assign", {
          op: "publish",
          revision: 0,
          definition,
          delegate: owner.userId,
        })
      ).ok,
    ).toBe(true);
    async function start() {
      const result = await w.manualAutomation(actor, project.id, "assign", task.id);
      if (!result.ok) throw Error("start");
      const run = ids.next("evt");
      expect(await deliverNext(deps, workspace, () => run)).toBe(true);
      return [workspace, result.data.event, "assign", run, project.id, 1] as const;
    }
    // A long stream of unrelated manual events must not hide the task's creation.
    const sampleTask = await w.createTask(actor, project.id, { title: "Busy sample" });
    if (!sampleTask.ok) throw Error("sample task");
    const sampleId = sampleTask.data.task.id;
    const created = await db.kysely
      .selectFrom("outbox_events")
      .selectAll()
      .where("target_id", "=", sampleId)
      .where("event_type", "=", "task.created")
      .executeTakeFirstOrThrow();
    await db.kysely
      .insertInto("outbox_events")
      .values(
        Array.from({ length: 101 }, () => ({
          ...created,
          id: ids.next("evt"),
          event_id: ids.next("evt"),
          event_type: "task.manual",
          occurred_at: new Date(Date.parse(created.occurred_at) + 1).toISOString(),
        })),
      )
      .execute();
    const creationTrial = await w.simulateAutomation(actor, project.id, "assign", sampleId, {
      ...definition,
      when: "task.created",
    });
    expect(creationTrial.ok && creationTrial.data.status).toBe("prepared");
    const beforeTrial = await db.uow.run((r) => r.outbox.listByWorkspace(workspace));
    const trial = await w.simulateAutomation(
      actor,
      project.id,
      "assign",
      task.id,
      definition,
    );
    expect(trial.ok && trial.data).toMatchObject({
      status: "prepared",
      before: null,
      after: owner.userId,
    });
    expect(await db.uow.run((r) => r.outbox.listByWorkspace(workspace))).toEqual(beforeTrial);
    expect(
      await db.kysely.selectFrom("automation_deliveries").where("rule_id","=","assign").selectAll().execute(),
    ).toHaveLength(0);
    const args = await start();
    const pendingHistory = await w.automationHistory(actor, project.id, task.id, "assign");
    expect(
      pendingHistory.ok &&
        pendingHistory.data.entries.find((e) => e.event === "automation.pending")?.at,
    ).toBeTruthy();
    expect((await w.executeAutomation(...args, true, () => false)).status).toBe("canceled");
    const lookup = {
      organization: workspace, event: args[1], rule: args[2], run: args[3],
      project: project.id, revision: args[5],
    };
    const beforeLookup = await db.uow.run((r) => r.outbox.listByWorkspace(workspace));
    expect(beforeLookup).toContainEqual(expect.objectContaining({
      eventType: "task.manual", targetId: task.id, actorUserId: owner.userId, outcome: "succeeded",
    }));
    expect(await w.lookupBusinessReceipt(lookup)).toEqual({ status: "review" });
    expect(await w.lookupBusinessReceipt({ ...lookup, revision: 2 })).toEqual({ status: "conflict" });
    expect(await w.lookupBusinessReceipt({ ...lookup, run: "different" })).toEqual({ status: "conflict" });
    expect(await db.uow.run((r) => r.outbox.listByWorkspace(workspace))).toEqual(beforeLookup);
    expect(await db.uow.run((r) => r.automation.receipt(workspace, lookup.run))).toBeNull();
    const broken = createWorkUseCases({
      ...deps,
      uow: {
        run: (fn) =>
          db.uow.run((r) =>
            fn({
              ...r,
              automation: {
                ...r.automation,
                record: async () => {
                  throw Error("before commit");
                },
              },
            }),
          ),
      },
    });
    await expect(broken.executeAutomation(...args)).rejects.toThrow("before commit");
    const events = () => db.uow.run((r) => r.outbox.listByWorkspace(workspace));
    expect(
      (await events()).filter(
        (e) => e.channel === "automation" && e.eventType === "task.updated",
      ),
    ).toHaveLength(0);
    const other = createWorkUseCases({ ...deps, uow: ctx.openClient().uow });
    expect(
      (
        await Promise.all([w.executeAutomation(...args), other.executeAutomation(...args)])
      ).map((r) => r.status),
    ).toEqual(["applied", "applied"]);
    expect(
      (await events()).filter(
        (e) => e.channel === "automation" && e.eventType === "task.updated",
      ),
    ).toHaveLength(1);
    await w.updateTask(actor, task.id, { assigneeId: null });
    expect((await other.executeAutomation(...args, true)).status).toBe("applied");
    expect(await other.lookupBusinessReceipt(lookup)).toEqual({ status: "applied" });
    expect(await other.lookupBusinessReceipt({ ...lookup, event: "different" }))
      .toEqual({ status: "conflict" });
    expect((await w.decideAutomation(actor, project.id, "assign", args[3], "undo")).ok).toBe(
      false,
    );
    expect(
      (await w.executeAutomation(workspace, args[1], "assign", args[3], project.id, 2))
        .status,
    ).toBe("conflict");
    const changedInput = createWorkUseCases({
      ...deps,
      uow: {
        run: (fn) =>
          db.uow.run((r) =>
            fn({
              ...r,
              automation: {
                ...r.automation,
                intent: async (...key) => {
                  const d = await r.automation.intent(...key);
                  if (d) d.proposal.definition.action.value = null;
                  return d;
                },
              },
            }),
          ),
      },
    });
    expect((await changedInput.executeAutomation(...args)).status).toBe("conflict");
    expect(await changedInput.lookupBusinessReceipt(lookup)).toEqual({ status: "conflict" });
    const delayed = await start();
    await w.updateTask(actor, task.id, { assigneeId: owner.userId });
    expect((await w.executeAutomation(...delayed)).status).toBe("skipped");
    await w.updateTask(actor, task.id, { assigneeId: null });
    const kept = await start();
    expect((await w.executeAutomation(...kept)).status).toBe("applied");
    for (let i = 0; i < 2; i++) {
      expect((await w.decideAutomation(actor, project.id, "assign", kept[3], "keep")).ok).toBe(true);
    }
    expect((await events()).filter(e => e.eventType === "automation.keep" && e.targetId === task.id))
      .toEqual([expect.objectContaining({ outcome: "succeeded", actorUserId: owner.userId })]);
    await w.updateTask(actor, task.id, { assigneeId: null });
    const fresh = await start();
    expect((await w.executeAutomation(...fresh, false, () => false)).status).toBe("canceled");
    expect((await w.executeAutomation(...fresh, true)).status).toBe("review");
    expect((await w.executeAutomation(...fresh)).status).toBe("applied");
    const automationEvents = await events();
    for (const [eventType, run] of [["automation.skipped", delayed[3]], ["automation.applied", fresh[3]]]) {
      expect(automationEvents.filter(e => e.eventType === eventType && e.payload.run === run), eventType)
        .toEqual([expect.objectContaining({ actorUserId: owner.userId, outcome: "succeeded" })]);
    }
    expect(automationEvents).toContainEqual(expect.objectContaining({
      eventType: "automation.prepared", payload: expect.objectContaining({ rule: "legacy" }), outcome: "succeeded",
    }));
    expect(automationEvents).toContainEqual(expect.objectContaining({
      eventType: "automation.review", targetId: task.id, outcome: "succeeded",
      payload: expect.objectContaining({ run: fresh[3] }),
    }));
    const viewer = await h.signUpUser("observer@example.com", "Observer");
    await db.uow.run(async (r) => {
      const createdAt = new Date().toISOString();
      await r.memberships.create({
        id: ids.next("mbr"),
        workspaceId: workspace,
        userId: viewer.userId,
        role: "viewer",
        createdAt,
      });
      await r.projects.upsertMembership({
        id: ids.next("mbr"),
        projectId: project.id,
        userId: viewer.userId,
        role: "viewer",
        createdAt,
      });
    });
    const readActor = { ...actor, userId: viewer.userId };
    const history = await w.automationHistory(readActor, project.id, task.id);
    expect(
      history.ok && history.data.entries.some((e) => e.event === "automation.applied"),
    ).toBe(true);
    expect(history.ok && history.data.entries.every((e) => e.actions.length === 0)).toBe(
      true,
    );
    expect(
      (await w.decideAutomation(readActor, project.id, "assign", fresh[3], "undo")).ok,
    ).toBe(false);
    const decisions = await Promise.all([
      w.decideAutomation(actor, project.id, "assign", fresh[3], "undo"),
      other.decideAutomation(actor, project.id, "assign", fresh[3], "keep"),
    ]);
    expect(decisions.filter((r) => r.ok)).toHaveLength(1);
    const winner = decisions[0]!.ok ? "undo" : "keep";
    expect(
      (await other.decideAutomation(actor, project.id, "assign", fresh[3], winner)).ok,
    ).toBe(true);
    await db.kysely
      .deleteFrom("workspace_memberships")
      .where("workspace_id", "=", workspace)
      .where("user_id", "=", owner.userId)
      .execute();
    expect((await other.executeAutomation(...args, true)).status).toBe("denied");
    expect(await other.lookupBusinessReceipt(lookup)).toEqual({ status: "denied" });
  });

  it("upgrades from v7 preserving tasks and idempotency records, and invalidates automation on status deletion", async () => {
    const ctx = await createIsolatedDb();
    const db = ctx.openClient();
    expect(await db.migrate({ targetVersion: 7 })).toEqual({
      appliedVersions: [1, 2, 3, 4, 5, 6, 7],
      currentVersion: 7,
    });

    const ids = createSystemIdGenerator();
    const now = "2026-11-28T10:00:00.000Z";
    const wksId = ids.next("wks");
    const usrId = ids.next("usr");
    const prjId = ids.next("prj");
    const stsTodo = ids.next("sts");
    const stsDone = ids.next("sts");
    const tskId = ids.next("tsk");
    const outId = ids.next("out");
    const evtId = ids.next("evt");

    await insertLegacyUser(db, {
      id: usrId,
      email: "v7-upgrade@example.com",
      displayName: "V7 User",
      createdAt: now,
    });
    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wksId,
        slug: "v7-upgrade",
        name: "V7 Upgrade",
        createdAt: now,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wksId,
        userId: usrId,
        role: "admin",
        createdAt: now,
      });
      await repos.projects.create({
        id: prjId,
        workspaceId: wksId,
        kind: "general",
        visibility: "private",
        name: "Legacy Board",
        description: "",
        createdAt: now,
      });
      await repos.projects.upsertMembership({
        id: ids.next("mbr"),
        projectId: prjId,
        userId: usrId,
        role: "admin",
        createdAt: now,
      });
      await repos.statuses.create({
        id: stsTodo,
        workspaceId: wksId,
        projectId: prjId,
        name: "To Do",
        category: "todo",
        position: 0,
        createdAt: now,
      });
      await repos.statuses.create({
        id: stsDone,
        workspaceId: wksId,
        projectId: prjId,
        name: "Done",
        category: "done",
        position: 1,
        createdAt: now,
      });
      await repos.idempotency.createIfAbsent({
        actorUserId: usrId,
        operation: "task.create",
        idempotencyKey: "pre-v8-key",
        requestFingerprint: "fp-v7",
        workspaceId: wksId,
        projectId: prjId,
        targetType: "task",
        targetId: tskId,
        responseJson: JSON.stringify({ taskId: tskId }),
        createdAt: now,
      });
      await repos.outbox.append({
        id: outId,
        eventId: evtId,
        schemaVersion: 1,
        workspaceId: wksId,
        projectId: prjId,
        eventType: "task.created",
        action: "task.create",
        outcome: "succeeded",
        actorUserId: usrId,
        actorType: "user",
        channel: "web",
        targetType: "task",
        targetId: tskId,
        reasonCode: null,
        payload: { taskId: tskId },
        occurredAt: now,
      });
    });
    await db.kysely
      .insertInto("tasks")
      .values({
        id: tskId,
        workspace_id: wksId,
        project_id: prjId,
        parent_task_id: null,
        status_id: stsDone,
        title: "Pre-v8 task",
        description: "",
        assignee_id: null,
        created_by: usrId,
        due_on: null,
        completed_at: now,
        position: 0,
        created_at: now,
        updated_at: now,
      })
      .execute();

    expect(await db.migrate()).toEqual({
      appliedVersions: [8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90],
      currentVersion: 90,
    });

    const loaded = await db.uow.run(async (repos) => ({
      task: await repos.tasks.findById(tskId),
      idem: await repos.idempotency.findByKey(usrId, "task.create", "pre-v8-key"),
    }));
    expect(loaded.task?.version).toBe(1);
    expect(loaded.task?.title).toBe("Pre-v8 task");
    expect(loaded.task?.completedAt).toBe(now);
    expect(loaded.idem?.targetId).toBe(tskId);

    const h = createServerHarness(db);
    const actor = { userId: usrId, actorType: "user", channel: "web" } as const;
    const work = h.workUseCases;
    const deps = {
      uow: db.uow,
      idGenerator: ids,
      clock: { now: () => new Date() },
    };

    const pubRes = await work.manageAutomation(actor, prjId, "on-done", {
      op: "publish",
      revision: 0,
      delegate: usrId,
      definition: {
        when: "manual",
        action: { field: "statusId", value: stsDone },
      },
    });
    expect(pubRes.ok).toBe(true);

    const pubUnassign = await work.manageAutomation(actor, prjId, "assign-me", {
      op: "publish",
      revision: 0,
      delegate: usrId,
      definition: {
        when: "manual",
        action: { field: "assigneeId", value: usrId },
      },
    });
    expect(pubUnassign.ok).toBe(true);

    const startTarget = await work.manualAutomation(actor, prjId, "on-done", tskId);
    const startVersioned = await work.manualAutomation(actor, prjId, "assign-me", tskId);
    expect(startTarget.ok && startVersioned.ok).toBe(true);
    if (!startTarget.ok || !startVersioned.ok) throw new Error("expected manual starts");

    expect(await deliverNext(deps, wksId, () => "run-done")).toBe(true);
    expect(await deliverNext(deps, wksId, () => "run-assign")).toBe(true);

    const currentStatus = (await db.uow.run(r => r.statuses.listByProject(prjId))).find(s => s.id === stsDone)!;
    const deleted = await work.deleteProjectStatus(actor, prjId, stsDone, {
      expectedFieldId: currentStatus.fieldId!, expectedFieldVersion: currentStatus.fieldVersion!,
      replacementStatusId: stsTodo,
    });
    expect(deleted.ok).toBe(true);

    const refreshed = await db.uow.run((repos) => repos.tasks.findById(tskId));
    expect(refreshed?.version).toBe(2);
    expect(refreshed?.completedAt).toBe(now);

    expect(
      (
        await work.prepareAutomation(
          wksId,
          startTarget.data.event,
          "on-done",
          "run-done",
          prjId,
          1,
        )
      ).status,
    ).toBe("denied");
    expect(
      (
        await work.prepareAutomation(
          wksId,
          startVersioned.data.event,
          "assign-me",
          "run-assign",
          prjId,
          1,
        )
      ).status,
    ).toBe("skipped");
  });
});
