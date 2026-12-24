import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import {
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkUseCases,
  deliverNext,
} from "@prood/application";
import type { DbDriverKind, ProjectDto } from "@prood/contracts";
import type { AuditActorContext, UserId, WorkspaceId } from "@prood/domain";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

interface AutomationHarness {
  db: KyselyBackedDatabaseClient;
  idGenerator: ReturnType<typeof createSystemIdGenerator>;
  clock: { now(): Date };
  work: ReturnType<typeof createWorkUseCases>;
  workspaceId: WorkspaceId;
  project: ProjectDto;
  adminId: UserId;
  approverId: UserId;
  salesId: UserId;
  admin: AuditActorContext;
  approver: AuditActorContext;
  sales: AuditActorContext;
  drainDeliveries(): Promise<number>;
}

export async function setupHarness(): Promise<AutomationHarness> {
  let db: KyselyBackedDatabaseClient;
  if (targetDb === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-p23-sqlite-"));
    db = createSqliteDatabase({ filePath: join(dir, "prood.sqlite") });
    cleanups.push(async () => {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    });
  } else {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL is required for postgres tests");
    const schemaName = `prood_p23_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    await createPostgresSchema(connectionString, schemaName);
    db = createPostgresDatabase({ connectionString, schema: schemaName });
    cleanups.push(async () => {
      await db.close();
      await dropPostgresSchema(connectionString, schemaName);
    });
  }

  await db.migrate();
  const idGenerator = createSystemIdGenerator();
  const clock = { now: () => new Date("2026-12-19T05:00:00.000Z") };
  const realtimeHub = createRealtimeHub();
  const work = createWorkUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
  });

  const adminId = idGenerator.next("usr");
  const approverId = idGenerator.next("usr");
  const salesId = idGenerator.next("usr");
  const workspaceId = idGenerator.next("wks");
  const nowIso = clock.now().toISOString();

  await db.uow.run(async (repos) => {
    await repos.workspaces.create({
      id: workspaceId,
      slug: "phase23-ws",
      name: "Phase 23 WS",
      createdAt: nowIso,
    });
    for (const [id, email, name, role] of [
      [adminId, "admin@p23.test", "Admin", "admin"],
      [approverId, "approver@p23.test", "Approver", "member"],
      [salesId, "sales@p23.test", "Sales Lead", "member"],
    ] as const) {
      await repos.users.create({
        id,
        email,
        displayName: name,
        isInstanceAdmin: false,
        createdAt: nowIso,
      });
      await repos.memberships.create({
        id: idGenerator.next("mbr"),
        workspaceId,
        userId: id,
        role,
        createdAt: nowIso,
      });
    }
  });

  const actor = (userId: UserId): AuditActorContext => ({
    userId,
    actorType: "user",
    channel: "web",
  });

  const prjRes = await work.createProject(actor(adminId), workspaceId, {
    name: "Deals",
    visibility: "workspace",
  });
  if (!prjRes.ok) throw new Error("Failed to create project");
  const project = prjRes.data.project;

  async function drainDeliveries() {
    let count = 0;
    while (count < 10) {
      const processed = await deliverNext(
        { uow: db.uow, clock, idGenerator },
        workspaceId,
        async (d) => {
          const runId = idGenerator.next("out");
          await work.executeAutomation(
            d.organization,
            d.event,
            d.rule,
            runId,
            d.project,
            d.revision,
          );
          return runId;
        },
      );
      if (!processed) break;
      count += 1;
    }
    return count;
  }

  return {
    db,
    idGenerator,
    clock,
    work,
    workspaceId,
    project,
    adminId,
    approverId,
    salesId,
    admin: actor(adminId),
    approver: actor(approverId),
    sales: actor(salesId),
    drainDeliveries,
  };
}
