import { fixtureWrite } from "../fixture-submission.js";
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
  CreateWorkspaceResponse,
  ProjectResponse,
  StartCsvExportResponse,
  TaskListResponse,
  TaskRecurrenceResponse,
  TaskResponse,
  UserFavoriteResponse,
  UserRecentListResponse,
} from "@prood/contracts";
import type { ProjectId, UserId } from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";

const AUTH_SECRET = "prood-stage5a-hardening-a-secret-32c";

class CookieJar {
  private readonly cookies = new Map<string, string>();
  updateFrom(res: Response) {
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

function targetDriver(): "sqlite" | "postgres" {
  return process.env.PROOD_TEST_DB === "postgres" ? "postgres" : "sqlite";
}

interface Harness {
  driver: "sqlite" | "postgres";
  db: KyselyBackedDatabaseClient;
  app: ReturnType<typeof createApp>;
  idGenerator: ReturnType<typeof createSystemIdGenerator>;
  clock: { now: () => Date; advanceMs: (ms: number) => void };
  close(): Promise<void>;
}

const activeHarnesses: Harness[] = [];

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    await activeHarnesses.pop()!.close();
  }
});

async function createHarness(options?: {
  routeRateLimit?: { maxRequests: number; windowMs: number } | false;
}): Promise<Harness> {
  const driver = targetDriver();
  let currentMs = Date.parse("2026-12-07T04:00:00.000Z");
  const clock = {
    now: () => new Date(currentMs),
    advanceMs: (ms: number) => {
      currentMs += ms;
    },
  };

  let db: KyselyBackedDatabaseClient;
  let tempDir: string | null = null;
  let schemaName: string | null = null;

  if (driver === "sqlite") {
    tempDir = mkdtempSync(join(tmpdir(), "prood-5a-hardening-a-"));
    db = createSqliteDatabase({ filePath: join(tempDir, "prood.sqlite") });
  } else {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required for PROOD_TEST_DB=postgres");
    }
    schemaName = `prood_5a_ha_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  const app = createApp({
    clock,
    dbHealth: { driver, ping: () => db.ping() },
    uow: db.uow,
    idGenerator,
    auth,
    trustedOrigins: ["http://prood.test"],
    realtimeHub: createRealtimeHub(),
    ...(options?.routeRateLimit !== undefined
      ? { routeRateLimit: options.routeRateLimit }
      : {}),
  });

  const harness: Harness = {
    driver,
    db,
    app,
    idGenerator,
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
  h: Harness,
  email: string,
  name: string,
  isInstanceAdmin = false,
): Promise<{ jar: CookieJar; userId: UserId }> {
  const jar = new CookieJar();
  const res = await h.app.request("http://prood.test/api/auth/sign-up/email", {
    method: "POST",
    headers: {
      origin: "http://prood.test",
      "content-type": "application/json",
    },
    body: JSON.stringify({ email, password: "Password123!", name }),
  });
  expect(res.status).toBe(200);
  jar.updateFrom(res);
  const me = await h.app.request("http://prood.test/api/v1/me", {
    headers: { cookie: jar.toHeader() },
  });
  expect(me.status).toBe(200);
  const body = (await me.json()) as { user: { id: UserId } };
  if (isInstanceAdmin) {
    await h.db.kysely
      .updateTable("users")
      .set({ is_instance_admin: 1 })
      .where("id", "=", body.user.id)
      .execute();
  }
  return { jar, userId: body.user.id };
}

async function api<T>(
  h: Harness,
  jar: CookieJar | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {
    origin: "http://prood.test",
  };
  if (jar) {
    const cookie = jar.toHeader();
    if (cookie) headers.cookie = cookie;
  }
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const res = await h.app.request(`http://prood.test${path}`, fixtureWrite(path, init));
  if (jar) jar.updateFrom(res);
  const text = await res.text();
  const data = (text ? JSON.parse(text) : null) as T;
  return { status: res.status, data };
}

describe("Stage 5A Hardening-5Aa Contracts", () => {
  it("creates v39 indexes idempotently and removes CSV export 403/404 existence oracle & outbox pollution", async () => {
    const driver = targetDriver();
    const dbOnly =
      driver === "sqlite"
        ? (() => {
            const dir = mkdtempSync(join(tmpdir(), "prood-5a-v39-"));
            return {
              client: createSqliteDatabase({ filePath: join(dir, "up.sqlite") }),
              cleanup: async () => rmSync(dir, { recursive: true, force: true }),
            };
          })()
        : await (async () => {
            const databaseUrl = process.env.DATABASE_URL!;
            const schema = `prood_5a_v39_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
            await createPostgresSchema(databaseUrl, schema);
            return {
              client: createPostgresDatabase({ connectionString: databaseUrl, schema }),
              cleanup: async () => dropPostgresSchema(databaseUrl, schema),
            };
          })();

    try {
      const before = await dbOnly.client.migrate({ targetVersion: 38 });
      expect(before.currentVersion).toBe(38);
      const upgraded = await dbOnly.client.migrate();
      expect(upgraded).toEqual({ appliedVersions: [39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });
      const rerun = await dbOnly.client.migrate();
      expect(rerun).toEqual({ appliedVersions: [], currentVersion: 90 });

      const idxNames =
        driver === "sqlite"
          ? (
              await dbOnly.client.kysely.executeQuery<{ name: string }>({
                sql: `SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('csv_export_jobs_expires_idx', 'task_recurrence_runs_source_task_idx', 'task_recurrence_runs_spawned_task_idx')`,
                parameters: [],
                query: { kind: "SelectQueryNode" } as never,
                queryId: { queryId: "5a-sqlite-idx-check" },
              })
            ).rows.map((r) => r.name)
          : (
              await dbOnly.client.kysely.executeQuery<{ indexname: string }>({
                sql: `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname IN ('csv_export_jobs_expires_idx', 'task_recurrence_runs_source_task_idx', 'task_recurrence_runs_spawned_task_idx')`,
                parameters: [],
                query: { kind: "SelectQueryNode" } as never,
                queryId: { queryId: "5a-pg-idx-check" },
              })
            ).rows.map((r) => r.indexname);
      expect(new Set(idxNames)).toEqual(
        new Set([
          "csv_export_jobs_expires_idx",
          "task_recurrence_runs_source_task_idx",
          "task_recurrence_runs_spawned_task_idx",
        ]),
      );
    } finally {
      await dbOnly.client.close();
      await dbOnly.cleanup();
    }

    const h = await createHarness();
    const adminA = await signUpUser(h, "admin-a@example.com", "Admin A", true);
    const outsider = await signUpUser(h, "outsider@example.com", "Outsider");
    const ownerB = await signUpUser(h, "owner-b@example.com", "Owner B");

    const wsA = (
      await api<CreateWorkspaceResponse>(h, adminA.jar, "POST", "/api/v1/workspaces", {
        name: "Victim WS",
        slug: "victim-ws",
      })
    ).data.workspace.id;
    await api(h, adminA.jar, "POST", `/api/v1/workspaces/${wsA}/members`, {
      userId: ownerB.userId,
      role: "member",
    });

    const privProj = (
      await api<ProjectResponse>(
        h,
        adminA.jar,
        "POST",
        `/api/v1/workspaces/${wsA}/projects`,
        { name: "Secret Proj", visibility: "private" },
      )
    ).data.project;
    await api(h, adminA.jar, "POST", `/api/v1/projects/${privProj.id}/members`, {
      userId: ownerB.userId,
      role: "member",
    });

    const fakeExportId = h.idGenerator.next("cex");
    const outsiderGen = await api<ApiErrorResponse>(
      h,
      outsider.jar,
      "POST",
      `/api/v1/projects/${privProj.id}/csv-exports/${fakeExportId}/generate`,
      { downloadToken: "probe" },
    );
    expect(outsiderGen.status).toBe(404);

    const outsiderDl = await api<ApiErrorResponse>(
      h,
      outsider.jar,
      "POST",
      `/api/v1/projects/${privProj.id}/csv-exports/${fakeExportId}/download`,
      { downloadToken: "probe" },
    );
    expect(outsiderDl.status).toBe(404);

    // Zero csv_export.denied entries written into victim workspace from unowned probes
    const outboxAfterProbe = await h.db.uow.run((repos) =>
      repos.outbox.listByWorkspace(wsA),
    );
    expect(
      outboxAfterProbe.filter((e) => e.eventType === "csv_export.denied"),
    ).toHaveLength(0);

    // Real owner starts export, then loses private project membership -> 403 + audit
    const started = await api<StartCsvExportResponse>(
      h,
      ownerB.jar,
      "POST",
      `/api/v1/projects/${privProj.id}/csv-exports`,
      {},
    );
    expect(started.status).toBe(201);

    await api(
      h,
      adminA.jar,
      "DELETE",
      `/api/v1/projects/${privProj.id}/members/${ownerB.userId}?expectedMembershipVersion=${encodeURIComponent(
        (await api<{members: {userId: string; membershipVersion: string}[]}>(
          h, adminA.jar, "GET", `/api/v1/projects/${privProj.id}/members`,
        )).data.members.find(m => m.userId === ownerB.userId)!.membershipVersion,
      )}`,
    );

    const revokedGen = await api<ApiErrorResponse>(
      h,
      ownerB.jar,
      "POST",
      `/api/v1/projects/${privProj.id}/csv-exports/${started.data.exportJob.id}/generate`,
      { downloadToken: started.data.downloadToken },
    );
    expect(revokedGen.status).toBe(403);

    const outboxAfterRealOwner = await h.db.uow.run((repos) =>
      repos.outbox.listByWorkspace(wsA),
    );
    expect(
      outboxAfterRealOwner.filter(
        (e) =>
          e.eventType === "csv_export.denied" &&
          e.targetId === started.data.exportJob.id,
      ),
    ).toHaveLength(1);
  });

  it("handles completedAt recurrence, cross-project subtask recurrence, move project_id sync, and fail-closed SSE replay", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h, "admin@example.com", "Admin", true);
    const outsider = await signUpUser(h, "member@example.com", "Member");
    const wsId = (
      await api<CreateWorkspaceResponse>(h, admin.jar, "POST", "/api/v1/workspaces", {
        name: "Rcr WS",
        slug: "rcr-ws",
      })
    ).data.workspace.id;
    await api(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/members`, {
      userId: outsider.userId,
      role: "member",
    });

    const privA = (
      await api<ProjectResponse>(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/projects`, {
        name: "Private A",
        visibility: "private",
      })
    ).data.project;
    const workB = (
      await api<ProjectResponse>(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/projects`, {
        name: "Workspace B",
        visibility: "workspace",
      })
    ).data.project;

    // 1. completedAt-only completion spawns next recurring occurrence cleanly
    const parentInA = (
      await api<TaskResponse>(h, admin.jar, "POST", `/api/v1/projects/${privA.id}/tasks`, {
        title: "Parent In A",
        dueOn: "2026-12-10",
      })
    ).data.task;
    await api(h, admin.jar, "PUT", `/api/v1/tasks/${parentInA.id}/recurrence`, {
      frequency: "daily",
      interval: 2,
    });
    const completedParent = await api<TaskResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/tasks/${parentInA.id}`,
      { completedAt: "2026-12-10T09:00:00.000Z", expectedVersion: parentInA.version },
    );
    expect(completedParent.status).toBe(200);
    const spawnedInA = completedParent.data.nextRecurringTask!;
    expect(spawnedInA.dueOn).toBe("2026-12-12");

    // 2. Cross-project subtask (explicit project B, parent in privA) spawns top-level in B without 400 rollback
    const crossChild = (
      await api<TaskResponse>(h, admin.jar, "POST", `/api/v1/projects/${workB.id}/tasks`, {
        title: "Cross Child",
        dueOn: "2026-12-15",
      })
    ).data.task;
    await h.db.kysely
      .updateTable("tasks")
      .set({ parent_task_id: spawnedInA.id })
      .where("id", "=", crossChild.id)
      .execute();
    await api(h, admin.jar, "PUT", `/api/v1/tasks/${crossChild.id}/recurrence`, {
      frequency: "daily",
      interval: 1,
    });
    const completedCrossChild = await api<TaskResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/tasks/${crossChild.id}`,
      { completedAt: "2026-12-15T10:00:00.000Z", expectedVersion: crossChild.version },
    );
    expect(completedCrossChild.status).toBe(200);
    expect(completedCrossChild.data.nextRecurringTask?.parentTaskId).toBeNull();
    expect(completedCrossChild.data.nextRecurringTask?.projectId).toBe(workB.id);

    // 3. Moving recurring task from Private A -> Workspace B syncs task_recurrences.project_id
    const movableTask = (
      await api<TaskResponse>(h, admin.jar, "POST", `/api/v1/projects/${privA.id}/tasks`, {
        title: "Movable Recurrence",
        dueOn: "2026-12-20",
      })
    ).data.task;
    await api(h, admin.jar, "PUT", `/api/v1/tasks/${movableTask.id}/recurrence`, {
      frequency: "weekly",
      interval: 1,
      daysOfWeek: [0],
    });
    const moveToB = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${movableTask.id}/move`,
      { projectId: workB.id, expectedVersion: movableTask.version },
    );
    expect(moveToB.status).toBe(200);

    const ruleSeenByMember = (
      await api<TaskRecurrenceResponse>(
        h,
        outsider.jar,
        "GET",
        `/api/v1/tasks/${movableTask.id}/recurrence`,
      )
    ).data.recurrence!;
    expect(ruleSeenByMember.projectId).toBe(workB.id);

    // Deleting privA must NOT CASCADE-delete movableTask's recurrence rule in workB
    await api(h, admin.jar, "DELETE", `/api/v1/projects/${privA.id}`);
    const ruleRowAfterDelete = await h.db.uow.run((repos) =>
      repos.taskRecurrences.findByTaskId(movableTask.id),
    );
    expect(ruleRowAfterDelete).not.toBeNull();
    expect(ruleRowAfterDelete?.projectId).toBe(workB.id);

    // 4. SSE task_recurrence.* fails closed after moving from Workspace B to Private C and soft-deleting
    const privC = (
      await api<ProjectResponse>(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/projects`, {
        name: "Private C",
        visibility: "private",
      })
    ).data.project;
    const sseTask = (
      await api<TaskResponse>(h, admin.jar, "POST", `/api/v1/projects/${workB.id}/tasks`, {
        title: "SSE Move Delete",
      })
    ).data.task;

    const realtime = createRealtimeUseCases({
      uow: h.db.uow,
      clock: h.clock,
      idGenerator: h.idGenerator,
    });
    const outsiderActor = {
      userId: outsider.userId,
      actorType: "user" as const,
      channel: "web" as const,
    };
    const subRes = await realtime.openSubscription(outsiderActor, wsId, {});
    expect(subRes.ok).toBe(true);

    await api(h, admin.jar, "PUT", `/api/v1/tasks/${sseTask.id}/recurrence`, {
      frequency: "daily",
      interval: 1,
    });
    const movedToC = await api<TaskResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/tasks/${sseTask.id}/move`,
      { projectId: privC.id, expectedVersion: sseTask.version },
    );
    expect(movedToC.status).toBe(200);
    await api(h, admin.jar, "DELETE", `/api/v1/tasks/${sseTask.id}?expectedVersion=${sseTask.version}`);

    if (subRes.ok) {
      const poll = await realtime.pollSubscription(
        outsiderActor,
        wsId,
        subRes.parsedCursor,
      );
      expect(poll.status).toBe("ok");
      if (poll.status === "ok") {
        const leakedRecurrence = poll.items.filter(
          (ev) =>
            ev.type === "change" &&
            ev.eventType.startsWith("task_recurrence.") &&
            ev.taskId === sseTask.id,
        );
        expect(leakedRecurrence).toHaveLength(0);
      }
    }
  });

  it("prunes orphaned favorites at cap, keeps monotonic positions, hardens cloneProject, and rate-limits clone/export", async () => {
    const h = await createHarness({
      routeRateLimit: { maxRequests: 2, windowMs: 60_000 },
    });
    const admin = await signUpUser(h, "admin@example.com", "Admin", true);
    const member = await signUpUser(h, "member@example.com", "Member");
    const wsId = (
      await api<CreateWorkspaceResponse>(h, admin.jar, "POST", "/api/v1/workspaces", {
        name: "Clone Fav WS",
        slug: "clone-fav-ws",
      })
    ).data.workspace.id;
    await api(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/members`, {
      userId: member.userId,
      role: "member",
    });

    const privSrc = (
      await api<ProjectResponse>(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/projects`, {
        name: "Private Src",
        visibility: "private",
      })
    ).data.project;
    const doneStatus = privSrc.statuses.find((s) => s.category === "done")!;
    const todoStatus = privSrc.statuses.find((s) => s.category === "todo")!;

    const doneTask = (
      await api<TaskResponse>(h, admin.jar, "POST", `/api/v1/projects/${privSrc.id}/tasks`, {
        title: "Already Done",
        statusId: doneStatus.id,
        progress: 100,
      })
    ).data.task;
    const createTabRes = await api<{ tab?: { id: string } }>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${privSrc.id}/views`,
      {
        name: "Filtered Tab",
        viewKind: "list",
        filters: {
          assignee: [admin.userId, "me", "unassigned"],
          createdBy: [member.userId, "me"],
        },
        layout: { groupBy: "status", sortBy: "manual" },
      },
    );
    expect(createTabRes.status).toBe(201);

    // Clone private -> workspace resets done status & progress=0 and strips explicit usr_ IDs from filters
    const cloneRes = await api<ProjectResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${privSrc.id}/clone`,
      { visibility: "workspace", includeTasks: true, includeViewTabs: true },
    );
    expect(cloneRes.status).toBe(201);
    const clonedId = cloneRes.data.project.id as ProjectId;
    const clonedDoneTodo = cloneRes.data.project.statuses.find(
      (s) => s.category === "todo",
    )!;
    expect(clonedDoneTodo.id).not.toBe(todoStatus.id);

    const clonedTasks = (
      await api<TaskListResponse>(h, admin.jar, "GET", `/api/v1/projects/${clonedId}/tasks`)
    ).data.tasks;
    expect(clonedTasks).toHaveLength(1);
    expect(clonedTasks[0]!.statusId).toBe(clonedDoneTodo.id);
    expect(clonedTasks[0]!.progress).toBe(0);

    const clonedViews = (
      await api<{
        tabs: Array<{ name: string; filters: { assignee?: string[]; createdBy?: string[] } }>;
      }>(h, admin.jar, "GET", `/api/v1/projects/${clonedId}/views`)
    ).data.tabs;
    const filteredTab = clonedViews.find((t) => t.name === "Filtered Tab")!;
    expect(filteredTab.filters.assignee).toEqual(["me", "unassigned"]);
    expect(filteredTab.filters.createdBy).toEqual(["me"]);

    // Seed 100 orphaned favorite rows referencing non-existent tasks; adding live favorite prunes orphans & succeeds
    const orphanValues = Array.from({ length: 100 }, (_, i) => ({
      user_id: admin.userId,
      workspace_id: wsId,
      target_type: "task",
      target_id: h.idGenerator.next("tsk"),
      position: i,
      created_at: "2026-12-07T01:00:00.000Z",
    }));
    await h.db.kysely.insertInto("user_favorites").values(orphanValues).execute();

    const addFav = await api<UserFavoriteResponse>(
      h,
      admin.jar,
      "PUT",
      `/api/v1/workspaces/${wsId}/me/favorites`,
      { targetType: "project", targetId: clonedId },
    );
    expect(addFav.status).toBe(200);
    expect(addFav.data.favorite.position).toBe(0);

    // Monotonic favorite positions across deletion (never collide with existing position)
    const favTask1 = (
      await api<TaskResponse>(h, admin.jar, "POST", `/api/v1/projects/${clonedId}/tasks`, {
        title: "Fav T1",
      })
    ).data.task;
    const addFav2 = await api<UserFavoriteResponse>(
      h,
      admin.jar,
      "PUT",
      `/api/v1/workspaces/${wsId}/me/favorites`,
      { targetType: "task", targetId: favTask1.id },
    );
    expect(addFav2.data.favorite.position).toBe(1);
    await api(
      h,
      admin.jar,
      "DELETE",
      `/api/v1/workspaces/${wsId}/me/favorites/project/${clonedId}`,
    );
    const favTask2 = (
      await api<TaskResponse>(h, admin.jar, "POST", `/api/v1/projects/${clonedId}/tasks`, {
        title: "Fav T2",
      })
    ).data.task;
    const addFav3 = await api<UserFavoriteResponse>(
      h,
      admin.jar,
      "PUT",
      `/api/v1/workspaces/${wsId}/me/favorites`,
      { targetType: "task", targetId: favTask2.id },
    );
    expect(addFav3.data.favorite.position).toBe(2);

    // Rate limit enforcement on /clone + /csv-exports (limit=2 shared across work-bulk)
    const exp1 = await api<StartCsvExportResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${clonedId}/csv-exports`,
      {},
    );
    expect(exp1.status).toBe(201);
    const exp2 = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${clonedId}/csv-exports`,
      {},
    );
    expect(exp2.status).toBe(429);

    // NaN limit on listUserRecents falls back safely to default cap (<= 20)
    const work = createWorkUseCases({
      uow: h.db.uow,
      idGenerator: h.idGenerator,
      clock: h.clock,
    });
    const recentsRes = await work.listUserRecents(
      { userId: admin.userId, actorType: "user", channel: "web" },
      wsId,
      { limit: Number.NaN },
    );
    expect(recentsRes.ok).toBe(true);
    const recentHttp = await api<UserRecentListResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/me/recents`,
    );
    expect(recentHttp.status).toBe(200);
    expect(doneTask.id).toBeTruthy();
  });
});
