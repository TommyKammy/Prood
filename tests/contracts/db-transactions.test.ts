import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSystemIdGenerator, type WorkspaceRepository } from "@prood/application";
import type { DbDriverKind } from "@prood/contracts";
import {
  isPersistenceError,
  sleep,
  type DatabaseClient,
  type KyselyBackedDatabaseClient,
} from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
  mapPostgresError,
} from "@prood/persistence-postgres";
import { createSqliteDatabase, mapSqliteError } from "@prood/persistence-sqlite";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

interface ClientOverrides {
  busyTimeoutMs?: number;
  lockTimeoutMs?: number;
  statementTimeoutMs?: number;
  maxRetryAttempts?: number;
  retryBaseDelayMs?: number;
}

interface IsolatedDbContext {
  openClient(overrides?: ClientOverrides): DatabaseClient;
  cleanup(): Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function createIsolatedDbContext(): Promise<IsolatedDbContext> {
  const openedClients: DatabaseClient[] = [];

  if (targetDb === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-tx-sqlite-"));
    const filePath = join(dir, "prood.sqlite");

    const ctx: IsolatedDbContext = {
      openClient(overrides = {}) {
        const client = createSqliteDatabase({
          filePath,
          busyTimeoutMs: overrides.busyTimeoutMs,
          maxRetryAttempts: overrides.maxRetryAttempts,
          retryBaseDelayMs: overrides.retryBaseDelayMs,
        });
        openedClients.push(client);
        return client;
      },
      async cleanup() {
        for (const client of openedClients.splice(0)) {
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

  const schema = `prood_test_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  await createPostgresSchema(connectionString, schema);

  const ctx: IsolatedDbContext = {
    openClient(overrides = {}) {
      const client = createPostgresDatabase({
        connectionString,
        schema,
        lockTimeoutMs: overrides.lockTimeoutMs,
        statementTimeoutMs: overrides.statementTimeoutMs,
        maxRetryAttempts: overrides.maxRetryAttempts,
        retryBaseDelayMs: overrides.retryBaseDelayMs,
      });
      openedClients.push(client);
      return client;
    },
    async cleanup() {
      for (const client of openedClients.splice(0)) {
        await client.close();
      }
      await dropPostgresSchema(connectionString, schema);
    },
  };
  cleanups.push(() => ctx.cleanup());
  return ctx;
}

function createBarrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

class BusinessRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BusinessRuleError";
  }
}

describe(`DB migrations, UnitOfWork, error mapping & concurrency (${targetDb})`, () => {
  it("37-F backfills the recorded workspace without interpreting audit notes as SQL text", async () => {
    const db = (await createIsolatedDbContext()).openClient() as KyselyBackedDatabaseClient;
    await db.migrate({ targetVersion: 85 });
    const workspaceId = createSystemIdGenerator().next("wks");
    const time = "2026-12-29T01:02:03.000Z";
    const rows = Array.from({ length: 501 }, (_, index) => ({
      id: String(index).padStart(3, "0"), occurred_at: time, last_at: time, attempts: 1,
      operation: "stop", details_json: JSON.stringify(index === 1
        ? { actor: "unknown" }
        : { workspaceId, reason: "legacy\u0000note" }),
    }));
    for (let i = 0; i < rows.length; i += 50) {
      await db.kysely.insertInto("worker_audit").values(rows.slice(i, i + 50)).execute();
    }
    expect((await db.migrate()).appliedVersions).toEqual([86, 87, 88, 89, 90]);
    const audit = await db.kysely.selectFrom("worker_audit")
      .select(["workspace_id", "details_json"]).orderBy("id").execute();
    expect(audit).toHaveLength(501);
    expect(audit[1]?.workspace_id).toBeNull();
    expect(audit.filter(row => row.workspace_id === workspaceId)).toHaveLength(500);
    expect(audit[500]?.details_json).toBe(rows[500]?.details_json);
  });

  it("applies migrations on an empty DB and is idempotent on re-run", async () => {
    const ctx = await createIsolatedDbContext();
    const db = ctx.openClient();

    expect(await db.getAppliedMigrationVersions()).toEqual([]);

    const first = await db.migrate();
    expect(first).toEqual({
      appliedVersions: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90],
      currentVersion: 90,
    });
    expect(await db.getAppliedMigrationVersions()).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90,
    ]);

    const second = await db.migrate();
    expect(second).toEqual({ appliedVersions: [], currentVersion: 90 });
  });

  it("serializes concurrent migrate() calls on a fresh DB without duplicate application", async () => {
    const ctx = await createIsolatedDbContext();
    const clientA = ctx.openClient({ maxRetryAttempts: 5, retryBaseDelayMs: 25 });
    const clientB = ctx.openClient({ maxRetryAttempts: 5, retryBaseDelayMs: 25 });

    expect(await clientA.getAppliedMigrationVersions()).toEqual([]);

    const [resA, resB] = await Promise.all([clientA.migrate(), clientB.migrate()]);
    const allApplied = [...resA.appliedVersions, ...resB.appliedVersions].sort(
      (a, b) => a - b,
    );

    expect(allApplied).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90]);
    expect(resA.currentVersion).toBe(90);
    expect(resB.currentVersion).toBe(90);
    expect(await clientA.getAppliedMigrationVersions()).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90,
    ]);
    expect(await clientB.getAppliedMigrationVersions()).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90,
    ]);
  });

  it("retains pre-v57 bulk activity across audit expiry and cascades only from activity", async () => {
    const ctx = await createIsolatedDbContext();
    const db = ctx.openClient() as KyselyBackedDatabaseClient;
    await db.migrate({ targetVersion: 56 });
    const workspaceId = createSystemIdGenerator().next("wks");
    const now = "2026-11-27T10:00:00.000Z";
    await db.uow.run(repos => repos.workspaces.create({
      id: workspaceId, slug: "backfill", name: "Backfill", createdAt: now,
    }));
    const source = {
      id: "row", event_id: "event", schema_version: 1, workspace_id: workspaceId, project_id: null,
      event_type: "task.updated", action: "update", outcome: "succeeded", actor_user_id: null,
      actor_type: "system", channel: "system", target_type: "task", target_id: "a", reason_code: null,
      payload_json: JSON.stringify({
        taskId: "b", taskIds: ["a", "c"], deletedDescendantIds: ["b", "d"],
        before: { title: "Earlier" }, after: { title: "Revised" },
      }),
      occurred_at: now, delivery_status: "pending", attempts: 0, lease_owner: null, lease_expires_at: null,
      next_attempt_at: now, delivered_at: null, last_error: null, created_at: now,
    };
    await db.kysely.insertInto("outbox_events").values([
      source, { ...source, id: "denied", event_id: "second", event_type: "task.read.denied" },
    ]).execute();
    expect((await db.migrate()).appliedVersions).toEqual([57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90]);
    const read = () => db.kysely.selectFrom("timeline_task_events").select("task_id").orderBy("task_id").execute();
    expect((await read()).map(row => row.task_id)).toEqual(["a", "b", "c", "d"]);
    await db.kysely.deleteFrom("outbox_events").where("event_id", "=", "event").execute();
    expect((await read()).map(row => row.task_id)).toEqual(["a", "b", "c", "d"]);
    const retained = await db.kysely.selectFrom("task_activity_events").selectAll().execute();
    expect(retained.map(row => row.event_id)).toEqual(["event"]);
    expect(JSON.parse(retained[0]!.payload_json)).toMatchObject({
      before: { title: "Earlier" }, after: { title: "Revised" },
    });
    await db.kysely.deleteFrom("task_activity_events").where("event_id", "=", "event").execute();
    expect(await read()).toEqual([]);
  });

  it("does not rebuild purged activity from surviving v73 audit IDs", async () => {
    const ctx = await createIsolatedDbContext();
    const db = ctx.openClient() as KyselyBackedDatabaseClient;
    await db.migrate({ targetVersion: 73 });
    const ids = createSystemIdGenerator();
    const workspaceId = ids.next("wks");
    const removed = ids.next("tsk");
    const kept = ids.next("tsk");
    const now = "2026-11-27T10:00:00.000Z";
    await db.uow.run(async repos => {
      await repos.workspaces.create({ id: workspaceId, slug: "purged", name: "Purged", createdAt: now });
      for (const taskIds of [[removed], [removed, kept]]) {
        await repos.outbox.append({
          id: ids.next("out"), eventId: ids.next("evt"), schemaVersion: 1, workspaceId, projectId: null,
          eventType: "task.bulk_updated", action: "task.bulk_update", outcome: "succeeded",
          actorUserId: null, actorType: "system", channel: "system", targetType: "project", targetId: null,
          reasonCode: null, payload: { taskIds, changes: { title: "gone" } }, occurredAt: now,
        });
      }
    });
    // v73 purge keeps both audit envelopes but removes the shared snapshot and this task's links.
    await db.kysely.deleteFrom("business_event_data").execute();
    await db.kysely.deleteFrom("timeline_task_events").where("task_id", "=", removed).execute();
    await db.migrate();
    const rows = await db.kysely.selectFrom("task_activity_events").selectAll().execute();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.payload_json)).toEqual({ taskIds: [kept] });
    expect(await db.kysely.selectFrom("outbox_events").select("event_id").execute()).toHaveLength(2);
  });

  it("upgrades from v1 with existing workspace rows and backfills workspace_settings", async () => {
    const ctx = await createIsolatedDbContext();
    const db = ctx.openClient();
    const ids = createSystemIdGenerator();
    const wksId = ids.next("wks");
    const now = "2026-11-27T10:00:00.000Z";

    const v1Result = await db.migrate({ targetVersion: 1 });
    expect(v1Result).toEqual({ appliedVersions: [1], currentVersion: 1 });

    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wksId,
        slug: "alpha",
        name: "Alpha Team",
        createdAt: now,
      });
    });

    const v2Result = await db.migrate();
    expect(v2Result).toEqual({
      appliedVersions: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90],
      currentVersion: 90,
    });

    const verify = await db.uow.run(async (repos) => ({
      workspace: await repos.workspaces.findById(wksId),
      settings: await repos.workspaceSettings.findByWorkspaceId(wksId),
    }));

    expect(verify.workspace).toEqual({
      id: wksId,
      slug: "alpha",
      name: "Alpha Team",
      createdAt: now,
      updatedAt: now,
    });
    expect(verify.settings).toEqual({
      workspaceId: wksId,
      defaultLocale: "en",
      devProjectsEnabled: false,
      timezone: "UTC",
      updatedAt: now,
    });
  });

  it("commits multiple writes atomically and persists across reconnect / separate session", async () => {
    const ctx = await createIsolatedDbContext();
    const db1 = ctx.openClient();
    await db1.migrate();

    const ids = createSystemIdGenerator();
    const wksId = ids.next("wks");
    const now = "2026-11-27T10:05:00.000Z";

    await db1.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wksId,
        slug: "core-eng",
        name: "Core Engineering",
        createdAt: now,
      });
      await repos.workspaceSettings.upsert({
        workspaceId: wksId,
        defaultLocale: "en",
        devProjectsEnabled: true,
        updatedAt: now,
      });
    });

    await db1.close();

    const db2 = ctx.openClient();
    const loaded = await db2.uow.run(async (repos) => ({
      workspace: await repos.workspaces.findBySlug("core-eng"),
      settings: await repos.workspaceSettings.findByWorkspaceId(wksId),
    }));

    expect(loaded.workspace?.id).toBe(wksId);
    expect(loaded.settings?.devProjectsEnabled).toBe(true);
  });

  it("rolls back all writes and passes business errors through untouched", async () => {
    const ctx = await createIsolatedDbContext();
    const db = ctx.openClient();
    await db.migrate();

    const ids = createSystemIdGenerator();
    const wksId = ids.next("wks");

    let caught: unknown;
    try {
      await db.uow.run(async (repos) => {
        await repos.workspaces.create({
          id: wksId,
          slug: "aborted-biz",
          name: "Aborted Workspace",
          createdAt: "2026-11-27T10:10:00.000Z",
        });
        throw new BusinessRuleError("Workspace quota exceeded");
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(BusinessRuleError);
    expect(isPersistenceError(caught)).toBe(false);

    const found = await db.uow.run((repos) => repos.workspaces.findById(wksId));
    expect(found).toBeNull();
  });

  it("rolls back first write when second write fails with FOREIGN_KEY_VIOLATION", async () => {
    const ctx = await createIsolatedDbContext();
    const db = ctx.openClient();
    await db.migrate();

    const ids = createSystemIdGenerator();
    const wksId = ids.next("wks");
    const missingWksId = ids.next("wks");

    let caught: unknown;
    try {
      await db.uow.run(async (repos) => {
        await repos.workspaces.create({
          id: wksId,
          slug: "aborted-fk",
          name: "Aborted FK Workspace",
          createdAt: "2026-11-27T10:15:00.000Z",
        });
        await repos.workspaceSettings.upsert({
          workspaceId: missingWksId,
          defaultLocale: "en",
          devProjectsEnabled: false,
          updatedAt: "2026-11-27T10:15:00.000Z",
        });
      });
    } catch (error) {
      caught = error;
    }

    expect(isPersistenceError(caught, "FOREIGN_KEY_VIOLATION")).toBe(true);
    if (isPersistenceError(caught)) {
      expect(caught.retryable).toBe(false);
    }

    const found = await db.uow.run((repos) => repos.workspaces.findById(wksId));
    expect(found).toBeNull();
  });

  it("maps UNIQUE_VIOLATION and enforces foreign keys after reconnect", async () => {
    const ctx = await createIsolatedDbContext();
    const db1 = ctx.openClient();
    await db1.migrate();

    const ids = createSystemIdGenerator();
    const wksId1 = ids.next("wks");
    const wksId2 = ids.next("wks");
    const now = "2026-11-27T10:20:00.000Z";

    await db1.uow.run((repos) =>
      repos.workspaces.create({
        id: wksId1,
        slug: "shared-slug",
        name: "First",
        createdAt: now,
      }),
    );

    let uniqueErr: unknown;
    try {
      await db1.uow.run((repos) =>
        repos.workspaces.create({
          id: wksId2,
          slug: "shared-slug",
          name: "Duplicate",
          createdAt: now,
        }),
      );
    } catch (error) {
      uniqueErr = error;
    }

    expect(isPersistenceError(uniqueErr, "UNIQUE_VIOLATION")).toBe(true);
    if (isPersistenceError(uniqueErr)) {
      expect(uniqueErr.retryable).toBe(false);
    }

    await db1.close();

    // Reopen fresh client (and new SQLite file connection) to confirm FK PRAGMA stays enabled
    const db2 = ctx.openClient();
    let fkErr: unknown;
    try {
      await db2.uow.run((repos) =>
        repos.workspaceSettings.upsert({
          workspaceId: ids.next("wks"),
          defaultLocale: "en",
          devProjectsEnabled: false,
          updatedAt: now,
        }),
      );
    } catch (error) {
      fkErr = error;
    }

    expect(isPersistenceError(fkErr, "FOREIGN_KEY_VIOLATION")).toBe(true);
  });

  it("fails boundedly on sustained cross-connection lock conflict and stays reusable afterward", async () => {
    const ctx = await createIsolatedDbContext();
    const setupDb = ctx.openClient();
    await setupDb.migrate();

    const ids = createSystemIdGenerator();
    const wksId = ids.next("wks");
    await setupDb.uow.run((repos) =>
      repos.workspaces.create({
        id: wksId,
        slug: "lock-target",
        name: "Initial Name",
        createdAt: "2026-11-27T10:25:00.000Z",
      }),
    );
    await setupDb.close();

    const holder = ctx.openClient({
      busyTimeoutMs: 2000,
      lockTimeoutMs: 2000,
      maxRetryAttempts: 0,
    });
    const contender = ctx.openClient({
      busyTimeoutMs: 80,
      lockTimeoutMs: 100,
      maxRetryAttempts: 2,
      retryBaseDelayMs: 25,
    });

    const lockAcquired = createBarrier();

    const holderPromise = holder.uow.run(async (repos) => {
      await repos.workspaces.updateName(
        wksId,
        "Holder Update",
        "2026-11-27T10:25:01.000Z",
      );
      lockAcquired.release();
      await sleep(700);
      return "holder-done";
    });

    await lockAcquired.promise;

    const startedAt = Date.now();
    let conflictErr: unknown;
    try {
      await contender.uow.run((repos) =>
        repos.workspaces.updateName(
          wksId,
          "Contender Failed Attempt",
          "2026-11-27T10:25:02.000Z",
        ),
      );
    } catch (error) {
      conflictErr = error;
    }
    const elapsedMs = Date.now() - startedAt;

    expect(isPersistenceError(conflictErr, "TRANSIENT_CONFLICT")).toBe(true);
    if (isPersistenceError(conflictErr)) {
      expect(conflictErr.retryable).toBe(true);
    }
    expect(elapsedMs).toBeLessThan(2000);

    await expect(holderPromise).resolves.toBe("holder-done");

    // Reuse the exact contender instance after its bounded conflict failure
    const recovered = await contender.uow.run((repos) =>
      repos.workspaces.updateName(
        wksId,
        "Contender Recovered",
        "2026-11-27T10:25:03.000Z",
      ),
    );
    expect(recovered?.name).toBe("Contender Recovered");
  });

  it("retries and succeeds when a brief cross-connection lock clears within the retry budget", async () => {
    const ctx = await createIsolatedDbContext();
    const setupDb = ctx.openClient();
    await setupDb.migrate();

    const ids = createSystemIdGenerator();
    const wksId = ids.next("wks");
    await setupDb.uow.run((repos) =>
      repos.workspaces.create({
        id: wksId,
        slug: "brief-lock-target",
        name: "Initial Name",
        createdAt: "2026-11-27T10:30:00.000Z",
      }),
    );
    await setupDb.close();

    const holder = ctx.openClient({
      busyTimeoutMs: 2000,
      lockTimeoutMs: 2000,
      maxRetryAttempts: 0,
    });
    const contender = ctx.openClient({
      busyTimeoutMs: 40,
      lockTimeoutMs: 50,
      maxRetryAttempts: 6,
      retryBaseDelayMs: 30,
    });

    const lockAcquired = createBarrier();

    const holderPromise = holder.uow.run(async (repos) => {
      await repos.workspaces.updateName(
        wksId,
        "Brief Holder",
        "2026-11-27T10:30:01.000Z",
      );
      lockAcquired.release();
      await sleep(90);
      return "holder-done";
    });

    await lockAcquired.promise;

    const contenderPromise = contender.uow.run((repos) =>
      repos.workspaces.updateName(
        wksId,
        "Contender After Retry",
        "2026-11-27T10:30:02.000Z",
      ),
    );

    const [holderResult, contenderResult] = await Promise.all([
      holderPromise,
      contenderPromise,
    ]);
    expect(holderResult).toBe("holder-done");
    expect(contenderResult?.name).toBe("Contender After Retry");
  });

  it("closes cleanly before first query, maps post-close calls to PersistenceError, and rejects reentrant uow.run and post-tx repos", async () => {
    const ctx = await createIsolatedDbContext();
    // 1. Close immediately before any query -> must cleanly dispose and fail with PersistenceError afterward
    const unusedDb = ctx.openClient();
    await unusedDb.close();

    let postCloseMigrateErr: unknown;
    try {
      await unusedDb.migrate();
    } catch (error) {
      postCloseMigrateErr = error;
    }
    expect(isPersistenceError(postCloseMigrateErr)).toBe(true);

    // 2. Reentrant uow.run fails fast with PersistenceError rather than deadlocking
    const db = ctx.openClient() as KyselyBackedDatabaseClient;
    await db.migrate();

    let reentrantErr: unknown;
    try {
      await db.uow.run(async () => {
        await db.uow.run(async () => "never");
      });
    } catch (error) {
      reentrantErr = error;
    }
    expect(isPersistenceError(reentrantErr)).toBe(true);

    // 3. Leaked repository called after uow.run finishes rejects cleanly
    let leakedRepo!: WorkspaceRepository;
    await db.uow.run(async (repos) => {
      leakedRepo = repos.workspaces;
    });
    let leakedErr: unknown;
    try {
      await leakedRepo.findBySlug("anything");
    } catch (error) {
      leakedErr = error;
    }
    expect(isPersistenceError(leakedErr)).toBe(true);

    // 4. Rejects NULL primary key with NOT_NULL_VIOLATION on both SQLite and PostgreSQL
    let nullPkErr: unknown;
    try {
      await db.kysely
        .insertInto("workspaces")
        .values({
          id: null as unknown as string,
          slug: "null-pk",
          name: "Null PK",
          created_at: "2026-11-27T00:00:00.000Z",
          updated_at: "2026-11-27T00:00:00.000Z",
        })
        .execute();
    } catch (error) {
      nullPkErr = error;
    }
    try {
      if (targetDb === "sqlite") {
        mapSqliteError(nullPkErr);
      } else {
        mapPostgresError(nullPkErr);
      }
    } catch (mapped) {
      expect(isPersistenceError(mapped, "NOT_NULL_VIOLATION")).toBe(true);
    }

    // 5. Case-insensitive email & slug normalization in repositories
    const ids = createSystemIdGenerator();
    const wksId = ids.next("wks");
    const usrId = ids.next("usr");
    const now = "2026-11-27T10:35:00.000Z";
    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wksId,
        slug: "Mixed-Slug",
        name: "Mixed Slug",
        createdAt: now,
      });
      await repos.users.create({
        id: usrId,
        email: "Mixed.Case@Example.COM",
        displayName: "Mixed Case",
        createdAt: now,
      });
    });
    const normalizedLookup = await db.uow.run(async (repos) => ({
      workspace: await repos.workspaces.findBySlug("mixed-slug"),
      user: await repos.users.findByEmail("mixed.case@example.com"),
    }));
    expect(normalizedLookup.workspace?.id).toBe(wksId);
    expect(normalizedLookup.user?.id).toBe(usrId);

    // 5b. Pre-existing mixed-case records inserted prior to normalization remain reachable
    const legacyWksId = ids.next("wks");
    const legacyUsrId = ids.next("usr");
    await db.kysely
      .insertInto("workspaces")
      .values({
        id: legacyWksId,
        slug: "Legacy-Mixed",
        name: "Legacy Mixed Workspace",
        created_at: now,
        updated_at: now,
      })
      .execute();
    await db.kysely
      .insertInto("users")
      .values({
        id: legacyUsrId,
        email: "Legacy.Mixed@Example.COM",
        display_name: "Legacy Mixed User",
        created_at: now,
        updated_at: now,
      })
      .execute();
    const legacyLookup = await db.uow.run(async (repos) => ({
      wsExact: await repos.workspaces.findBySlug("Legacy-Mixed"),
      wsLower: await repos.workspaces.findBySlug("legacy-mixed"),
      usrExact: await repos.users.findByEmail("Legacy.Mixed@Example.COM"),
      usrLower: await repos.users.findByEmail("legacy.mixed@example.com"),
    }));
    expect(legacyLookup.wsExact?.id).toBe(legacyWksId);
    expect(legacyLookup.wsLower?.id).toBe(legacyWksId);
    expect(legacyLookup.usrExact?.id).toBe(legacyUsrId);
    expect(legacyLookup.usrLower?.id).toBe(legacyUsrId);

    // 6. Error mappers unwrap nested cause / AggregateError, classify CONNECTION_ERROR, and make PG 57014 non-retryable
    try {
      mapPostgresError(
        new Error("wrapped", {
          cause: new AggregateError(
            [Object.assign(new Error("refused"), { code: "ECONNREFUSED" })],
            "connect",
          ),
        }),
      );
    } catch (mapped) {
      expect(isPersistenceError(mapped, "CONNECTION_ERROR")).toBe(true);
    }
    try {
      mapPostgresError(Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" }));
    } catch (mapped) {
      expect(isPersistenceError(mapped, "TRANSIENT_CONFLICT")).toBe(false);
      if (isPersistenceError(mapped)) {
        expect(mapped.retryable).toBe(false);
      }
    }
    try {
      mapSqliteError(
        new Error("wrapped", {
          cause: Object.assign(new Error("cannot open"), { code: "SQLITE_CANTOPEN" }),
        }),
      );
    } catch (mapped) {
      expect(isPersistenceError(mapped, "CONNECTION_ERROR")).toBe(true);
    }
  });
});
