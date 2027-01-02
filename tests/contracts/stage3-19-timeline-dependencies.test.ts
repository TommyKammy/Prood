import { fixtureWrite } from "../fixture-submission.js";
import { createKnowledgeUseCases } from "@prood/feature-knowledge/server";
import { approvalTargets, guardRejectedWrite, mutationState, noteTargets, taskTargets } from "./rejected-write.js";
import { grantTestClient } from "../grant-mcp.js";
import { createReplayKey } from "@prood/domain";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSystemIdGenerator,
  createWorkUseCases,
} from "@prood/application";
import type {
  DbDriverKind,
  DeleteTaskDependencyResponse,
  ProjectDependenciesResponse,
  TaskDependenciesResponse,
  TaskDependencyResponse,
  TaskResponse,
} from "@prood/contracts";
import type { AuditActorContext, UserId } from "@prood/domain";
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

const AUTH_SECRET = "prood-stage3-19-timeline-secret-at-least-32";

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
  workUseCases: ReturnType<typeof createWorkUseCases>;
  clock: { now: () => Date; set: (iso: string) => void };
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
  let currentNow = new Date("2026-12-02T09:00:00.000Z");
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
    tempDir = mkdtempSync(join(tmpdir(), "prood-19-sqlite-"));
    db = createSqliteDatabase({ filePath: join(tempDir, "prood.sqlite") });
  } else {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required for PROOD_TEST_DB=postgres");
    }
    schemaName = `prood_19_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  const workUseCases = createWorkUseCases({
    uow: db.uow,
    idGenerator,
    clock,
  });

  const app = createApp({
    clock,
    dbHealth: { driver, ping: () => db.ping() },
    uow: db.uow,
    idGenerator,
    auth,
    trustedOrigins: ["http://prood.test"],
  });

  const harness: Harness = {
    driver,
    db,
    app,
    workUseCases,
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

describe(`Stage 3 PR 19 Timeline & Dependencies contracts (${process.env.PROOD_TEST_DB ?? "unset"})`, () => {
  it("enforces startOn date-range validation, copy preservation, optimistic locking, and dependency cycle/RBAC/404 isolation", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "admin19@example.com", "Admin 19");
    const viewer = await signUpUser(h.app, "viewer19@example.com", "Viewer 19");
    const outsider = await signUpUser(h.app, "outsider19@example.com", "Outsider 19");
    await h.db.uow.run(async (repos) => {
      const nowIso = h.clock.now().toISOString();
      await repos.users.setInstanceAdmin(admin.userId, true, nowIso);
      await repos.users.setInstanceAdmin(outsider.userId, true, nowIso);
    });

    // Workspace 1 & Workspace 2
    const ws1Res = await h.app.request("http://prood.test/api/v1/workspaces", {
      method: "POST",
      headers: {
        origin: "http://prood.test",
        cookie: admin.jar.toHeader(),
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "Schedule WS 1", timezone: "Asia/Tokyo" }),
    });
    expect(ws1Res.status).toBe(201);
    const ws1Id = ((await ws1Res.json()) as { workspace: { id: string } }).workspace.id;

    const ws2Res = await h.app.request("http://prood.test/api/v1/workspaces", {
      method: "POST",
      headers: {
        origin: "http://prood.test",
        cookie: outsider.jar.toHeader(),
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "Schedule WS 2" }),
    });
    expect(ws2Res.status).toBe(201);
    const ws2Id = ((await ws2Res.json()) as { workspace: { id: string } }).workspace.id;
    await h.db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(outsider.userId, false, h.clock.now().toISOString());
    });

    // Add viewer to WS1 as workspace viewer
    await h.db.uow.run(async (repos) => {
      await repos.memberships.create({
        id: createSystemIdGenerator().next("mbr"),
        workspaceId: ws1Id as never,
        userId: viewer.userId,
        role: "viewer",
        createdAt: h.clock.now().toISOString(),
      });
    });

    const pubProjRes = await h.app.request(
      `http://prood.test/api/v1/workspaces/${ws1Id}/projects`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "Roadmap", visibility: "workspace", kind: "general" }),
      },
    );
    const pubProjId = ((await pubProjRes.json()) as { project: { id: string } }).project.id;

    const privProjRes = await h.app.request(
      `http://prood.test/api/v1/workspaces/${ws1Id}/projects`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "Secret Plan", visibility: "private", kind: "general" }),
      },
    );
    const privProjId = ((await privProjRes.json()) as { project: { id: string } }).project.id;

    const otherWsProjRes = await h.app.request(
      `http://prood.test/api/v1/workspaces/${ws2Id}/projects`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: outsider.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "Other WS Proj", visibility: "workspace", kind: "general" }),
      },
    );
    const otherWsProjId = ((await otherWsProjRes.json()) as { project: { id: string } }).project.id;

    // 1. startOn validation on create: inverted range rejected with 400
    const badCreate = await h.app.request(
      `http://prood.test/api/v1/projects/${pubProjId}/tasks`,
      fixtureWrite(`http://prood.test/api/v1/projects/${pubProjId}/tasks`, {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          title: "Inverted Dates",
          startOn: "2026-12-10",
          dueOn: "2026-12-05",
        }),
      }),
    );
    expect(badCreate.status).toBe(400);

    // Valid scheduled tasks A, B, C + private task P + other-workspace task O
    const mkTask = async (
      jar: CookieJar,
      projectId: string,
      title: string,
      startOn?: string | null,
      dueOn?: string | null,
    ) => {
      const res = await h.app.request(
        `http://prood.test/api/v1/projects/${projectId}/tasks`,
        fixtureWrite(`http://prood.test/api/v1/projects/${projectId}/tasks`, {
          method: "POST",
          headers: {
            origin: "http://prood.test",
            cookie: jar.toHeader(),
            "content-type": "application/json",
          },
          body: JSON.stringify({ title, startOn, dueOn }),
        }),
      );
      expect(res.status).toBe(201);
      return ((await res.json()) as TaskResponse).task;
    };

    const taskA = await mkTask(admin.jar, pubProjId, "Design Spec", "2026-12-01", "2026-12-03");
    const taskB = await mkTask(admin.jar, pubProjId, "Build API", "2026-12-04", "2026-12-07");
    const taskC = await mkTask(admin.jar, pubProjId, "Ship UI", "2026-12-08", "2026-12-10");
    const privTask = await mkTask(admin.jar, privProjId, "CLASSIFIED_DEP_TARGET", "2026-12-02", "2026-12-05");
    const otherWsTask = await mkTask(outsider.jar, otherWsProjId, "Foreign Task");

    expect(taskA.startOn).toBe("2026-12-01");
    expect(taskA.dueOn).toBe("2026-12-03");

    // 2. PATCH date inversion rejected with 400; valid PATCH bumps version
    const badPatch = await h.app.request(`http://prood.test/api/v1/tasks/${taskA.id}`, {
      method: "PATCH",
      headers: {
        origin: "http://prood.test",
        cookie: admin.jar.toHeader(),
        "content-type": "application/json",
      },
      body: JSON.stringify({ startOn: "2026-12-09", expectedVersion: taskA.version }),
    });
    expect(badPatch.status).toBe(400);

    const okPatch = await h.app.request(`http://prood.test/api/v1/tasks/${taskA.id}`, {
      method: "PATCH",
      headers: {
        origin: "http://prood.test",
        cookie: admin.jar.toHeader(),
        "content-type": "application/json",
      },
      body: JSON.stringify({ startOn: "2026-12-02", dueOn: "2026-12-04", expectedVersion: taskA.version }),
    });
    expect(okPatch.status).toBe(200);
    const updatedA = ((await okPatch.json()) as TaskResponse).task;
    expect(updatedA.startOn).toBe("2026-12-02");
    expect(updatedA.dueOn).toBe("2026-12-04");
    expect(updatedA.version).toBe(2);

    // Copy preserves startOn + dueOn
    const copyRes = await h.app.request(`http://prood.test/api/v1/tasks/${taskA.id}/copy`, {
      method: "POST",
      headers: {
        origin: "http://prood.test",
        cookie: admin.jar.toHeader(),
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "Design Spec Copy" }),
    });
    expect(copyRes.status).toBe(201);
    const copiedA = ((await copyRes.json()) as TaskResponse).task;
    expect(copiedA.startOn).toBe("2026-12-02");
    expect(copiedA.dueOn).toBe("2026-12-04");

    // 3. Self-dependency rejected (400)
    const selfDep = await h.app.request(
      `http://prood.test/api/v1/tasks/${taskA.id}/dependencies`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: updatedA.version, targetTaskId: taskA.id, type: "blocks" }),
      },
    );
    expect(selfDep.status).toBe(400);

    // 4. Cross-workspace target rejected with 404 (never leaks existence)
    const crossWsDep = await h.app.request(
      `http://prood.test/api/v1/tasks/${taskA.id}/dependencies`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: updatedA.version, targetTaskId: otherWsTask.id, type: "blocks" }),
      },
    );
    expect(crossWsDep.status).toBe(404);

    // 5. Viewer cannot create dependency (403)
    const verifyViewerCreate = await guardRejectedWrite(h.db, taskTargets, {
      workspace_id: ws1Id, event_type: "task.dependency.create.denied", channel: "web",
      actor_user_id: viewer.userId, target_id: taskA.id, reason_code: "FORBIDDEN",
    });
    const viewerCreate = await h.app.request(
      `http://prood.test/api/v1/tasks/${taskA.id}/dependencies`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: viewer.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: updatedA.version, targetTaskId: taskB.id, type: "blocks" }),
      },
    );
    expect(viewerCreate.status).toBe(403);
    await verifyViewerCreate();

    const verifyBeforeCreate = await guardRejectedWrite(h.db, taskTargets);
    for (const [expectedVersion, status] of [[undefined, 400], [taskA.version, 409]] as const) {
      const rejected = await h.app.request(`http://prood.test/api/v1/tasks/${taskA.id}/dependencies`, {
        method: "POST",
        headers: {
          origin: "http://prood.test", cookie: admin.jar.toHeader(),
          "content-type": "application/json", "Idempotency-Key": "dep-ab-key-1",
        },
        body: JSON.stringify({ targetTaskId: taskB.id, type: "blocks", expectedVersion }),
      });
      expect(rejected.status).toBe(status);
      if (status === 409) expect(await rejected.json()).toMatchObject({ error: { code: "VERSION_CONFLICT" } });
      await verifyBeforeCreate();
    }

    // 6. Create A -> B (idempotent) and B -> C
    const depAB1 = await h.app.request(
      `http://prood.test/api/v1/tasks/${taskA.id}/dependencies`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "application/json",
          "Idempotency-Key": "dep-ab-key-1",
        },
        body: JSON.stringify({
          targetTaskId: taskB.id,
          type: "blocks",
          expectedVersion: updatedA.version,
        }),
      },
    );
    expect(depAB1.status).toBe(201);
    const depABBody = (await depAB1.json()) as TaskDependencyResponse;
    expect(depABBody.dependency.blockerTaskId).toBe(taskA.id);
    expect(depABBody.dependency.blockedTaskId).toBe(taskB.id);

    // Idempotent replay returns same dependency ID
    const depABReplay = await h.app.request(
      `http://prood.test/api/v1/tasks/${taskA.id}/dependencies`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "application/json",
          "Idempotency-Key": "dep-ab-key-1",
        },
        body: JSON.stringify({
          expectedVersion: updatedA.version, targetTaskId: taskB.id,
          type: "blocks",
        }),
      },
    );
    expect(depABReplay.status).toBe(200);
    const depABReplayBody = (await depABReplay.json()) as TaskDependencyResponse;
    expect(depABReplayBody.dependency.id).toBe(depABBody.dependency.id);
    expect(depABReplayBody.idempotentReplay).toBe(true);

    // Duplicate pair without idempotency key -> 409 CONFLICT
    const dupPair = await h.app.request(
      `http://prood.test/api/v1/tasks/${taskB.id}/dependencies`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: taskB.version, targetTaskId: taskA.id, type: "blocked_by" }),
      },
    );
    expect(dupPair.status).toBe(409);

    // Create B -> C via blocked_by on C
    const depBC = await h.app.request(
      `http://prood.test/api/v1/tasks/${taskC.id}/dependencies`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: taskC.version, targetTaskId: taskB.id, type: "blocked_by" }),
      },
    );
    expect(depBC.status).toBe(201);

    // 7. Direct 2-node cycle (B -> A) and 3-node cycle (C -> A) MUST be rejected with 409!
    const cycle2 = await h.app.request(
      `http://prood.test/api/v1/tasks/${taskB.id}/dependencies`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: taskB.version, targetTaskId: taskA.id, type: "blocks" }),
      },
    );
    expect(cycle2.status).toBe(409);

    const cycle3 = await h.app.request(
      `http://prood.test/api/v1/tasks/${taskC.id}/dependencies`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: taskC.version, targetTaskId: taskA.id, type: "blocks" }),
      },
    );
    expect(cycle3.status).toBe(409);

    // 8. Private target isolation:
    //    - Admin links public taskA -> private privTask (allowed for admin who can read both).
    //    - Viewer reads taskA dependencies & project dependencies -> MUST NOT see privTask edge or title!
    //    - Non-viewer member trying to create dependency to privTask gets 404!
    const adminPrivDep = await h.app.request(
      `http://prood.test/api/v1/tasks/${taskA.id}/dependencies`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: updatedA.version, targetTaskId: privTask.id, type: "blocks" }),
      },
    );
    expect(adminPrivDep.status).toBe(201);
    const privDepId = ((await adminPrivDep.json()) as TaskDependencyResponse).dependency.id;

    // Make a workspace member who cannot read privProj
    const member = await signUpUser(h.app, "member19@example.com", "Member 19");
    await h.db.uow.run(async (repos) => {
      await repos.memberships.create({
        id: createSystemIdGenerator().next("mbr"),
        workspaceId: ws1Id as never,
        userId: member.userId,
        role: "member",
        createdAt: h.clock.now().toISOString(),
      });
    });

    const memberPrivCreate = await h.app.request(
      `http://prood.test/api/v1/tasks/${taskB.id}/dependencies`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: member.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: taskB.version, targetTaskId: privTask.id, type: "blocks" }),
      },
    );
    expect(memberPrivCreate.status).toBe(404);

    // Member cannot probe/delete admin's private dependency -> 404
    const memberPrivDel = await h.app.request(
      `http://prood.test/api/v1/tasks/${taskA.id}/dependencies/${privDepId}`,
      {
        method: "DELETE",
        headers: {
          origin: "http://prood.test",
          cookie: member.jar.toHeader(),
        },
      },
    );
    expect(memberPrivDel.status).toBe(404);

    // Viewer & non-viewer member listing dependencies NEVER see CLASSIFIED_DEP_TARGET
    const memberTaskDeps = await h.app.request(
      `http://prood.test/api/v1/tasks/${taskA.id}/dependencies`,
      { headers: { cookie: member.jar.toHeader() } },
    );
    expect(memberTaskDeps.status).toBe(200);
    const memberDepsRaw = await memberTaskDeps.text();
    expect(memberDepsRaw).not.toContain("CLASSIFIED_DEP_TARGET");
    expect(memberDepsRaw).not.toContain(privTask.id);
    const memberDepsParsed = JSON.parse(memberDepsRaw) as TaskDependenciesResponse;
    expect(memberDepsParsed.blocking).toHaveLength(1);

    const memberProjDeps = await h.app.request(
      `http://prood.test/api/v1/projects/${pubProjId}/dependencies`,
      { headers: { cookie: member.jar.toHeader() } },
    );
    expect(memberProjDeps.status).toBe(200);
    const memberProjDepsRaw = await memberProjDeps.text();
    expect(memberProjDepsRaw).not.toContain("CLASSIFIED_DEP_TARGET");
    const memberProjDepsBody = JSON.parse(memberProjDepsRaw) as ProjectDependenciesResponse;
    expect(memberProjDepsBody.dependencies).toHaveLength(2); // A->B and B->C only

    // Delete requires the selected edge and the anchor version. Failed requests do not reserve a key.
    const remove = (expectedVersion?: number, jar = admin.jar) => h.app.request(
      `http://prood.test/api/v1/tasks/${taskA.id}/dependencies/${depABBody.dependency.id}`,
      {
        method: "DELETE",
        headers: {
          origin: "http://prood.test", cookie: jar.toHeader(),
          "content-type": "application/json", "Idempotency-Key": "dep-del-1",
        },
        body: JSON.stringify({ expectedVersion }),
      },
    );
    const verifyViewerDelete = await guardRejectedWrite(h.db, taskTargets, {
      workspace_id: ws1Id, event_type: "task.dependency.delete.denied", channel: "web",
      actor_user_id: viewer.userId, target_id: depABBody.dependency.id, reason_code: "FORBIDDEN",
    });
    expect((await remove(updatedA.version, viewer.jar)).status).toBe(403);
    await verifyViewerDelete();
    const verifyBeforeDelete = await guardRejectedWrite(h.db, taskTargets);
    expect((await remove()).status).toBe(400);
    await verifyBeforeDelete();
    const staleDelete = await remove(taskA.version);
    expect(staleDelete.status).toBe(409);
    expect(await staleDelete.json()).toMatchObject({
      error: { code: "VERSION_CONFLICT", currentVersion: updatedA.version },
    });
    await verifyBeforeDelete();
    const delRes = await remove(updatedA.version);
    expect(delRes.status).toBe(200);
    const dependencyEvents = await h.db.uow.run(r => r.outbox.listAll());
    for (const [eventType, targetId, actorUserId, outcome] of [
      ["task.dependency.create.denied", taskA.id, viewer.userId, "denied"],
      ["task.dependency.created", depABBody.dependency.id, admin.userId, "succeeded"],
      ["task.dependency.delete.denied", depABBody.dependency.id, viewer.userId, "denied"],
      ["task.dependency.deleted", depABBody.dependency.id, admin.userId, "succeeded"],
    ] as const) {
      expect(dependencyEvents.filter(e => e.eventType === eventType && e.targetId === targetId &&
        e.actorUserId === actorUserId), eventType).toEqual([expect.objectContaining({ outcome })]);
    }
    const delBody = (await delRes.json()) as DeleteTaskDependencyResponse;
    expect(delBody.deletedDependencyId).toBe(depABBody.dependency.id);
    const verifyAfterDelete = await guardRejectedWrite(h.db, taskTargets);
    const delReplay = await remove(updatedA.version);
    expect(delReplay.status).toBe(200);
    expect(((await delReplay.json()) as DeleteTaskDependencyResponse).idempotentReplay).toBe(true);
    await verifyAfterDelete();
    expect((await remove(taskA.version)).status).toBe(409);
    await verifyAfterDelete();

    // 10. Concurrent opposite dependency race: only one of (X -> Y) and (Y -> X) may succeed!
    const taskX = await mkTask(admin.jar, pubProjId, "Race X");
    const taskY = await mkTask(admin.jar, pubProjId, "Race Y");
    const actor: AuditActorContext = {
      actorType: "user",
      userId: admin.userId,
      channel: "web",
    };
    // Recreating the same pair assigns a new edge ID. The old request cannot remove it.
    const replacement = await h.workUseCases.createTaskDependency(actor, taskA.id, {
      expectedVersion: updatedA.version, targetTaskId: taskB.id, type: "blocks",
    });
    if (!replacement.ok) throw new Error(replacement.code);
    expect(replacement.data.dependency.id).not.toBe(depABBody.dependency.id);
    const verifyAfterReplacement = await guardRejectedWrite(h.db, taskTargets);
    const oldDelete = await h.workUseCases.deleteTaskDependency(actor, taskA.id, depABBody.dependency.id, {
      expectedVersion: updatedA.version,
    });
    expect(oldDelete).toMatchObject({ ok: false, status: 404 });
    await verifyAfterReplacement();
    expect((await remove(updatedA.version)).status).toBe(200);
    await verifyAfterReplacement();

    const [r1, r2] = await Promise.all([
      h.workUseCases.createTaskDependency(actor, taskX.id, {
        expectedVersion: taskX.version, targetTaskId: taskY.id,
        type: "blocks",
      }),
      h.workUseCases.createTaskDependency(actor, taskY.id, {
        expectedVersion: taskY.version, targetTaskId: taskX.id,
        type: "blocks",
      }),
    ]);
    const okCount = [r1, r2].filter((r) => r.ok).length;
    const conflictCount = [r1, r2].filter((r) => !r.ok && r.status === 409).length;
    expect(okCount).toBe(1);
    expect(conflictCount).toBe(1);

    // 11. Overlapping concurrent idempotent DELETE race: both requests must replay 200 (never 404)
    const winner = r1.ok ? r1 : r2;
    if (!winner.ok) throw new Error("expected winner dependency");
    const winDepId = winner.data.dependency.id;
    const winAnchorId = winner.data.dependency.blockerTaskId;
    const [del1, del2] = await Promise.all([
      h.workUseCases.deleteTaskDependency(actor, winAnchorId, winDepId, {
        expectedVersion: winAnchorId === taskX.id ? taskX.version : taskY.version,
        idempotencyKey: "race-del-dep-1",
      }),
      h.workUseCases.deleteTaskDependency(actor, winAnchorId, winDepId, {
        expectedVersion: winAnchorId === taskX.id ? taskX.version : taskY.version,
        idempotencyKey: "race-del-dep-1",
      }),
    ]);
    expect(del1.ok).toBe(true);
    expect(del2.ok).toBe(true);
    if (del1.ok && del2.ok) {
      const replayFlags = [del1.data.idempotentReplay, del2.data.idempotentReplay].sort();
      expect(replayFlags).toEqual([false, true]);
    }

    // 12. Legacy pre-v17 task creation idempotency key replay compatibility (no startOn field in fingerprint)
    const legacyTask = await mkTask(admin.jar, pubProjId, "Legacy Idemp Task");
    await h.db.uow.run(async (repos) => {
      await repos.idempotency.createIfAbsent({
        actorUserId: admin.userId,
        operation: "task.create",
        idempotencyKey: "legacy-pre-v17-key",
        requestFingerprint: JSON.stringify({
          assigneeId: null,
          description: "",
          dueOn: null,
          inheritParentProject: false,
          parentTaskId: null,
          projectId: pubProjId,
          statusId: "__default__",
          title: "Legacy Idemp Task",
        }),
        workspaceId: ws1Id as never,
        projectId: pubProjId as never,
        targetType: "task",
        targetId: legacyTask.id,
        responseJson: JSON.stringify({ taskId: legacyTask.id }),
        createdAt: h.clock.now().toISOString(),
      });
    });
    const replayLegacy = await h.workUseCases.createTask(actor, pubProjId as never, {
      title: "Legacy Idemp Task",
      idempotencyKey: "legacy-pre-v17-key",
    });
    expect(replayLegacy.ok).toBe(true);
    if (replayLegacy.ok) {
      expect(replayLegacy.data.task.id).toBe(legacyTask.id);
      expect(replayLegacy.data.idempotentReplay).toBe(true);
    }
    // Same key with explicit startOn MUST conflict (409)
    const conflictLegacy = await h.workUseCases.createTask(actor, pubProjId as never, {
      title: "Legacy Idemp Task",
      idempotencyKey: "legacy-pre-v17-key",
      startOn: "2026-12-01",
    });
    expect(conflictLegacy.ok).toBe(false);
    if (!conflictLegacy.ok) {
      expect(conflictLegacy.status).toBe(409);
    }
  });

  async function setupMcpProject() {
    const h = await createHarness();
    const admin = await signUpUser(h.app, "mcp19@example.com", "MCP 19");
    await h.db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(admin.userId, true, h.clock.now().toISOString());
    });
    const wsRes = await h.app.request("http://prood.test/api/v1/workspaces", {
      method: "POST",
      headers: {
        origin: "http://prood.test",
        cookie: admin.jar.toHeader(),
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "MCP Schedule WS" }),
    });
    const wsId = ((await wsRes.json()) as { workspace: { id: string } }).workspace.id;
    const projRes = await h.app.request(
      `http://prood.test/api/v1/workspaces/${wsId}/projects`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "MCP Proj", visibility: "workspace", kind: "general" }),
      },
    );
    const projId = ((await projRes.json()) as { project: { id: string } }).project.id;

    const identityRow = await h.db.kysely
      .selectFrom("auth_identities")
      .select("auth_subject")
      .where("user_id", "=", admin.userId)
      .executeTakeFirstOrThrow();
    const adminAuthSubject = identityRow.auth_subject;

    await grantTestClient(h.db.uow, "mcp-test-client");
    const mcp = createProodMcpServer({
      knowledgeUseCases: createKnowledgeUseCases({ uow: h.db.uow, clock: h.clock, idGenerator: createSystemIdGenerator() }),
      resource: "http://prood.test/mcp",
      trustedOrigins: ["http://prood.test"],
      uow: h.db.uow,
      idGenerator: createSystemIdGenerator(),
      clock: h.clock,
      tokenVerifier: {
        verifyBearerToken: async () => ({
          ok: true as const,
          token: {
            subject: adminAuthSubject,
            clientId: "mcp-test-client",
            scopes: ["prood:read", "prood:write", "prood:whoami"],
            audience: "http://prood.test/mcp",
            issuer: "http://prood.test",
            expiresAt: Math.floor(h.clock.now().getTime() / 1000) + 3600,
            email: "mcp19@example.com",
            emailVerified: true,
            name: "MCP 19",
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

    const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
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
            id,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        }),
      );
      expect(res.status).toBe(200);
      const raw = await res.text();
      const dataLine = raw
        .split("\n")
        .find((l) => l.startsWith("data: "));
      const rpc = JSON.parse(dataLine ? dataLine.slice(6) : raw) as {
        result?: { isError?: boolean; content: Array<{ text: string }> };
      };
      const text = rpc.result?.content[0]?.text ?? raw;
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(text) as Record<string, unknown>;
      } catch {
        if (!rpc.result?.isError || !text.startsWith("MCP error -32602:")) {
          throw new Error(`MCP tool ${name} returned non-JSON: ${text}`);
        }
        payload = { message: text };
      }
      return {
        isError: Boolean(rpc.result?.isError),
        payload,
      };
    };

    return { h, admin, projId, wsId, callTool };
  }

  it("deduplicates task and comment creation across HTTP and MCP without merging distinct keys", async () => {
    const { h, admin, projId, callTool } = await setupMcpProject();
    let requestId = 20;
    async function race(
      path: string, tool: string, ref: Record<string, string>, field: "title" | "body",
      entity: "task" | "comment", event: string,
    ) {
      const content = { [field]: "Same content" };
      const web = (key: string, input = content) => h.app.request("http://prood.test/api/v1/" + path, {
        method: "POST",
        headers: {
          origin: "http://prood.test", cookie: admin.jar.toHeader(),
          "content-type": "application/json", "Idempotency-Key": key,
        },
        body: JSON.stringify(input),
      });
      const mcp = (key: string, input = content) =>
        callTool(requestId++, tool, { ...ref, ...input, idempotencyKey: key });
      const key = entity + "-shared";
      const [res, result] = await Promise.all([web(key), mcp(key)]);
      expect(result.isError).toBe(false);
      const data = await res.json() as Record<string, unknown>;
      expect([data.idempotentReplay, result.payload.idempotentReplay].sort()).toEqual([false, true]);
      expect(res.status).toBe(data.idempotentReplay ? 200 : 201);
      const id = (data[entity] as { id: string }).id;
      expect(result.payload[entity]).toMatchObject({ id });

      const changed = { [field]: "Different content" };
      expect((await web(key, changed)).status).toBe(409);
      const conflict = await mcp(key, changed);
      expect(conflict.isError).toBe(true);
      expect(conflict.payload.error).toMatchObject({ status: 409 });

      const [otherWeb, otherTool] = await Promise.all([web(entity + "-web"), mcp(entity + "-tool")]);
      expect(otherWeb.status).toBe(201);
      expect(otherTool.isError).toBe(false);
      const ids = [id, ((await otherWeb.json()) as Record<string, { id: string }>)[entity]!.id,
        (otherTool.payload[entity] as { id: string }).id].sort();
      expect(new Set(ids).size).toBe(3);
      const db = h.db.kysely;
      const saved = entity === "task"
        ? await db.selectFrom("tasks").select(["id", "title as content", "version"]).where("project_id", "=", projId).execute()
        : await db.selectFrom("task_comments").select(["id", "body as content", "version"]).where("task_id", "=", ref.taskRef!).execute();
      expect(saved.map(row => row.id).sort()).toEqual(ids);
      for (const row of saved) expect(row).toMatchObject({ content: "Same content", version: 1 });
      const events = await db.selectFrom("outbox_events").select("target_id")
        .where("event_type", "=", event).where("outcome", "=", "succeeded").execute();
      expect(events.map(row => row.target_id).sort()).toEqual(ids);
      return id;
    }
    const taskRef = await race(`projects/${projId}/tasks`, "create_task", { projectRef: projId },
      "title", "task", "task.created");
    await race(`tasks/${taskRef}/comments`, "create_task_comment", { taskRef },
      "body", "comment", "task.comment.created");
  });


  async function appendFixture() {
    const { h, admin, projId, wsId, callTool } = await setupMcpProject();
    let sequence = 100;
    const post = async (path: string, body: object, key?: string) => {
      const res = await h.app.request("http://prood.test/api/v1/" + path, {
        method: "POST",
        headers: { origin: "http://prood.test", cookie: admin.jar.toHeader(),
          "content-type": "application/json", ...(key ? { "Idempotency-Key": key } : {}) },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: await res.json() as Record<string, unknown> };
    };
    const invoke = (name: string, args: object) => callTool(sequence++, name, { ...args });
    return { h, admin, projId, wsId, post, invoke };
  }

  it.each([
    "create_note", "update_note", "delete_note", "create_task_comment", "request_task_approval",
    "create_project_section", "create_task_dependency", "delete_task_dependency",
    "create_project_view", "create_task", "MCP create_project_view", "MCP create_task",
  ])("revalidates stored %s receipts after membership removal", async operation => {
    const { h, admin, projId, wsId, post, invoke } = await appendFixture();
    const tool = operation.replace(/^MCP /, "");
    const key = "receipt-" + tool;
    const project = "projects/" + projId;
    const task = async (title: string) => {
      const result = await post(project + "/tasks", { title }, title);
      expect(result.status).toBe(201);
      return result.data.task as { id: string; version: number };
    };
    const prepare = async () => {
      if (tool.endsWith("_note")) {
        const path = "workspaces/" + wsId + "/notes";
        const body = { title: "Original", projectId: projId };
        if (tool === "create_note") return { path, body };
        const created = await post(path, body, "original");
        expect(created.status).toBe(201);
        const note = created.data.note as { id: string; version: number };
        return { path: "notes/" + note.id, target: note.id, method: tool === "update_note" ? "PATCH" : "DELETE",
          body: { expectedVersion: note.version, ...(tool === "update_note" ? { title: "Edited" } : {}) } };
      }
      if (tool === "create_project_section") return { path: project + "/sections", body: { name: "Review" } };
      if (tool === "create_project_view") return { path: project + "/views", body: { name: "Review", viewKind: "board" } };
      if (tool === "create_task") return { path: project + "/tasks", body: { title: "Review" } };
      const { id: target, version: expectedVersion } = await task("Source");
      const base = "tasks/" + target;
      if (tool === "request_task_approval") return { target, path: base + "/approvals", body: { approverUserId: admin.userId, note: "Review" } };
      if (tool === "create_task_comment") return { target, path: base + "/comments", body: { body: "Review" } };
      const path = base + "/dependencies";
      const body = { expectedVersion, targetTaskId: (await task("Target")).id, type: "blocks" };
      if (tool === "create_task_dependency") return { path, target, body };
      const edge = await post(path, body, "edge");
      expect(edge.status).toBe(201);
      return { path: path + "/" + (edge.data.dependency as { id: string }).id, method: "DELETE", target, body: { expectedVersion } };
    };
    const request = await prepare();
    const mcp = operation.startsWith("MCP ");
    const send = async () => {
      if (mcp) {
        const result = await invoke(tool, { ...request.body, idempotencyKey: key,
          ...(tool === "create_task" ? { projectRef: projId } : { projectId: projId }) });
        return { status: result.isError ? (result.payload.error as { status: number }).status : 200, data: result.payload };
      }
      const res = await h.app.request("http://prood.test/api/v1/" + request.path, {
        method: request.method ?? "POST", headers: { cookie: admin.jar.toHeader(), origin: "http://prood.test",
          "content-type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify(request.body),
      });
      return { status: res.status, data: await res.json() as Record<string, unknown> };
    };
    const first = await send();
    expect([200, 201]).toContain(first.status);
    const receipt = await send();
    expect([200, 201]).toContain(receipt.status);
    const identity = (data: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(data).filter(([k]) => k !== "idempotentReplay"));
    expect(identity(receipt.data)).toEqual(identity(first.data));
    const revoked = await h.db.kysely.deleteFrom("workspace_memberships").where("workspace_id", "=", wsId)
      .where("user_id", "=", admin.userId).executeTakeFirst();
    expect(Number(revoked.numDeletedRows)).toBe(1);
    const events: Record<string, string> = {
      create_note: "note.read.denied", update_note: "note.read.denied", delete_note: "note.read.denied",
      create_task_dependency: "task.read.denied", delete_task_dependency: "task.read.denied",
      create_project_section: "project.section.create.denied", create_task_comment: "task.comment.create.denied",
      request_task_approval: "task.approval.request.denied", create_project_view: "project.read.denied",
      create_task: "task.read.denied",
    };
    const verify = await guardRejectedWrite(h.db, [...approvalTargets, ...noteTargets, "project_sections",
      "task_comments", "project_view_tabs", "project_tab_settings", "issue_key_counters"], {
      workspace_id: wsId, actor_user_id: admin.userId, channel: mcp ? "mcp" : "web",
      event_type: events[tool]!, reason_code: "FORBIDDEN",
      target_id: tool === "create_task" ? (first.data.task as { id: string }).id :
        tool === "create_note" ? (first.data.note as { id: string }).id : request.target ?? projId,
    });
    const denied = await send();
    expect(denied.status).toBe(404);
    await verify();
  });

  it.each([
    "create_note", "update_note", "restore_note_revision", "delete_note",
    "create_task_comment", "request_task_approval", "create_project_section",
    "apply_task_template", "create_task_dependency", "delete_task_dependency",
  ])("rechecks membership on %s replay and preserves business state", async tool => {
    const { h, admin, projId, wsId, post, invoke } = await appendFixture();
    const project = { projectId: projId };
    const task = async (title: string) => {
      const created = await post(`projects/${projId}/tasks`, { title }, title);
      expect(created.status).toBe(201);
      return created.data.task as { id: string; version: number };
    };
    async function input() {
      if (tool === "create_project_section") return { ...project, name: "Section" };
      if (tool === "apply_task_template") {
        const template = await post(`workspaces/${wsId}/task-templates`, { name: "Template", payload: { title: "Child" } });
        expect(template.status).toBe(201);
        return { ...project, templateId: (template.data.template as { id: string }).id };
      }
      if (tool.includes("note")) {
        const body = { workspaceId: wsId, ...project, title: "Note" };
        if (tool === "create_note") return body;
        const note = await post(`workspaces/${wsId}/notes`, body, "original");
        expect(note.status).toBe(201);
        const noteId = (note.data.note as { id: string }).id;
        if (tool === "delete_note") return { noteId, expectedVersion: 1 };
        const edit = { noteId, expectedVersion: 1, title: "Edited" };
        if (tool === "update_note") return edit;
        expect((await invoke("update_note", { ...edit, idempotencyKey: "edit" })).isError).toBe(false);
        const revisions = await invoke("list_note_revisions", { noteId });
        const first = (revisions.payload.revisions as { id: string; version: number }[]).find(r => r.version === 1)!;
        return { noteId, expectedVersion: 2, revisionId: first.id };
      }
      const { id: taskRef, version: expectedVersion } = await task("Source");
      if (tool === "create_task_comment") return { taskRef, body: "Comment" };
      if (tool === "request_task_approval") return { taskRef, approverUserId: admin.userId, note: "Review" };
      const edge = { taskRef, expectedVersion, targetTaskId: (await task("Target")).id, type: "blocks" };
      if (tool === "create_task_dependency") return edge;
      const created = await invoke("create_task_dependency", { ...edge, idempotencyKey: "edge" });
      expect(created.isError).toBe(false);
      return { taskRef, expectedVersion, dependencyId: (created.payload.dependency as { id: string }).id };
    }
    const values = await input();
    const args = { ...values, idempotencyKey: "review-" + tool };
    const submit = () => invoke(tool, args);
    const targets = [...approvalTargets, ...noteTargets, "workspace_memberships", "project_sections",
      "task_comments", "task_templates", "issue_key_counters"] as const;
    const first = await submit();
    expect(first.isError).toBe(false);
    // The SDK records one disclosure for each successful response, including a replay.
    const successes = () => h.db.kysely.selectFrom("outbox_events")
      .select(["event_id", "event_type", "actor_user_id", "action", "channel", "reason_code"])
      .where("outcome", "=", "succeeded").orderBy("event_id").execute();
    const prior = await successes();
    const ids = new Set(prior.map(e => e.event_id));
    const initial = await mutationState(h.db, targets);
    expect((await submit()).isError).toBe(false);
    const after = await successes();
    expect(after.filter(e => ids.has(e.event_id))).toEqual(prior);
    expect(after.filter(e => !ids.has(e.event_id))).toEqual([{
      event_id: expect.any(String), event_type: "mcp.disclosure.authorized", actor_user_id: admin.userId,
      action: tool, channel: "mcp", reason_code: null,
    }]);
    const replayed = await mutationState(h.db, targets);
    const { outbox_events: firstAudit, ...beforeEffects } = initial;
    const { outbox_events: secondAudit, ...afterEffects } = replayed;
    expect(secondAudit!.count).toBe(firstAudit!.count + 1);
    expect(afterEffects).toEqual(beforeEffects);
    const restore = "revisionId" in values && values.revisionId
      ? () => post(`notes/${values.noteId}/revisions/${values.revisionId}/restore`,
        { expectedVersion: values.expectedVersion }, args.idempotencyKey)
      : undefined;
    if (restore) {
      // An exact replay only reads the current note. Losing write access alone
      // still permits a receipt, but must not restore another revision.
      await h.db.kysely.updateTable("workspace_memberships").set({ role: "viewer" })
        .where("workspace_id", "=", wsId).where("user_id", "=", admin.userId).execute();
      const beforeRead = await mutationState(h.db, targets);
      const receipt = await restore();
      expect(receipt.status).toBe(200);
      expect(receipt.data).toMatchObject({ idempotentReplay: true, note: { id: "noteId" in values ? values.noteId : undefined } });
      expect(await mutationState(h.db, targets)).toEqual(beforeRead);
    }
    const removed = await h.db.kysely.deleteFrom("workspace_memberships")
      .where("workspace_id", "=", wsId).where("user_id", "=", admin.userId).executeTakeFirst();
    expect(Number(removed.numDeletedRows)).toBe(1);
    const events: Record<string, string> = {
      create_project_section: "project.section.create.denied",
      create_task_comment: "task.comment.create.denied",
      request_task_approval: "task.approval.request.denied",
      apply_task_template: "project.read.denied",
      create_task_dependency: "task.read.denied",
      delete_task_dependency: "task.read.denied",
      create_note: "note.read.denied", update_note: "note.read.denied",
      restore_note_revision: "note.read.denied", delete_note: "note.read.denied",
    };
    const target = tool === "create_note" ? (first.payload.note as { id: string }).id :
      "noteId" in values ? values.noteId! : "taskRef" in values ? values.taskRef! : projId;
    const denial = {
      workspace_id: wsId, actor_user_id: admin.userId, event_type: events[tool]!,
      target_id: target, reason_code: "FORBIDDEN",
    };
    const verify = await guardRejectedWrite(h.db, targets, { ...denial, channel: "mcp" });
    const denied = await submit();
    expect(denied.isError).toBe(true);
    expect(denied.payload.error).toMatchObject({ status: 404 });
    await verify();
    if (restore) {
      const verifyHttp = await guardRejectedWrite(h.db, targets, { ...denial, channel: "web" });
      const response = await restore();
      expect(response.status).toBe(404);
      expect(response.data).not.toHaveProperty("note");
      await verifyHttp();
    }
  });

  it("#196 shares versioned task keys across HTTP and MCP and rejects obsolete generations", async () => {
    const { h, admin, projId, post, invoke } = await appendFixture();
    const config = await h.app.request("http://prood.test/api/v1/replay-policy");
    expect(config.status).toBe(200);
    const policy = await config.json() as { generation: string; serverTimeMs: number };
    const profile = await h.app.request("http://prood.test/api/v1/me", {
      headers: { cookie: admin.jar.toHeader() },
    });
    expect(await profile.json()).toMatchObject({ replayPolicy: { generation: policy.generation } });
    const key = createReplayKey(policy.generation, policy.serverTimeMs, randomUUID());
    const path = `projects/${projId}/tasks`;
    const body = { title: "Versioned" };
    const mcp = (idempotencyKey: string) => invoke("create_task", { ...body, projectRef: projId, idempotencyKey });
    const first = await post(path, body, key);
    expect(first.status, JSON.stringify(first.data)).toBe(201);
    const taskId = (first.data.task as { id: string }).id;
    const second = await mcp(key);
    expect(second.payload).toMatchObject({ task: { id: taskId }, idempotentReplay: true });
    const record = await h.db.kysely.selectFrom("idempotency_records").selectAll()
      .where("target_id", "=", taskId).executeTakeFirstOrThrow();
    expect(record.idempotency_key).not.toBe(key);
    expect(record.replay_expires_at).toBe(new Date(policy.serverTimeMs + 30 * 86400000).toISOString());
    expect((await post(path, { title: "changed" }, key)).status).toBe(409);
    for (const [bad, code, status] of [
      ["p1.invalid", "VALIDATION_ERROR", 400],
      [createReplayKey(policy.generation, policy.serverTimeMs - 31 * 86400000, randomUUID()), "REPLAY_EXPIRED", 409],
      [createReplayKey("0".repeat(32), policy.serverTimeMs, randomUUID()), "REPLAY_EXPIRED", 409],
    ] as const) {
      const response = await post(path, body, bad);
      expect(response.status).toBe(status);
      expect(response.data.error).toMatchObject({ code, details: { retryable: false } });
      expect((await mcp(bad)).payload.error).toMatchObject({ code, status });
    }
    expect(await h.db.kysely.selectFrom("tasks").select("id").where("title", "=", body.title).execute())
      .toEqual([{ id: taskId }]);
  });

  it.each(["legacy", "p1"])("#197 rejects keyless POSTs and commits one result per explicit operation (%s)", async format => {
    // appendFixture.post sends raw requests: no fixtureWrite defaults here.
    const { h, admin, projId, wsId, post } = await appendFixture();
    const config = await h.app.request("http://prood.test/api/v1/replay-policy");
    const policy = await config.json() as { generation: string; serverTimeMs: number };
    async function verify(path: string, body: object, field: string, event: string) {
      const missing = () => post(path, body);
      const rejected = [...await Promise.all([missing(), missing()]), await missing()];
      expect(rejected.map(r => r.status), path).toEqual([400, 400, 400]);
      const events = () => h.db.kysely.selectFrom("outbox_events").select("target_id")
        .where("event_type", "=", event).where("outcome", "=", "succeeded").execute();
      expect(await events()).toEqual([]);
      const key = format === "legacy" ? "first-" + field :
        createReplayKey(policy.generation, policy.serverTimeMs, randomUUID());
      const send = () => post(path, body, key);
      const responses = [...await Promise.all([send(), send()]), await send()];
      expect(responses.map(r => r.status).sort(), path).toEqual([200, 200, 201]);
      const ids = responses.map(r => (r.data[field] as { id: string }).id);
      expect(ids[0]).toBeTruthy();
      expect(new Set(ids).size).toBe(1);
      expect(await events()).toEqual([{ target_id: ids[0] }]);
      if (format === "p1") {
        const bad = await post(path, body, "p1.bad");
        expect(bad.status, path).toBe(400);
        expect(await events()).toEqual([{ target_id: ids[0] }]);
      }
      const next = await post(path, body, "next-" + field);
      expect(next.status, path).toBe(201);
      expect((next.data[field] as { id: string }).id).not.toBe(ids[0]);
      expect(await events()).toHaveLength(2);
      return ids[0]!;
    }
    const task = await verify(`projects/${projId}/tasks`, { title: "Review" }, "task", "task.created");
    await verify(`tasks/${task}/comments`, { body: "Review" }, "comment", "task.comment.created");
    await verify(`projects/${projId}/sections`, { name: "Review" }, "section", "project.section.created");
    await verify(`workspaces/${wsId}/notes`, { title: "Review", projectId: projId }, "note", "note.created");
    await verify(`tasks/${task}/approvals`, { approverUserId: admin.userId, note: "Review" },
      "approval", "task.approval.requested");
  });

  it("replays note edits, revision restores and deletes across HTTP and MCP", async () => {
    const { h, admin, wsId, post, invoke } = await appendFixture();
    const created = await post(`workspaces/${wsId}/notes`, { title: "Original" }, "note-create");
    const noteId = (created.data.note as { id: string }).id;
    async function race(tool: string, method: string, input: object, event: string, revisionId?: string) {
      const path = `http://prood.test/api/v1/notes/${noteId}` +
        (revisionId ? `/revisions/${revisionId}/restore` : "");
      const web = () => h.app.request(path, fixtureWrite(path, {
        method, body: JSON.stringify(input),
        headers: { origin: "http://prood.test", cookie: admin.jar.toHeader(),
          "content-type": "application/json", "Idempotency-Key": tool },
      }));
      const mcp = () => invoke(tool, { noteId, ...input, ...(revisionId ? { revisionId } : {}), idempotencyKey: tool });
      const [response, result] = await Promise.all([web(), mcp()]);
      expect(result.isError, JSON.stringify(result.payload.error)).toBe(false);
      expect(response.status, tool).toBe(200);
      expect([(await response.json()).idempotentReplay, result.payload.idempotentReplay].sort()).toEqual([false, true]);
      expect((await (await web()).json()).idempotentReplay).toBe(true);
      expect((await mcp()).payload.idempotentReplay).toBe(true);
      expect(await h.db.kysely.selectFrom("outbox_events").select("event_id")
        .where("event_type", "=", event).where("target_id", "=", noteId).execute()).toHaveLength(1);
    }
    await race("update_note", "PATCH", { expectedVersion: 1, title: "Updated" }, "note.updated");
    const revisions = await invoke("list_note_revisions", { noteId });
    const first = (revisions.payload.revisions as { id: string; version: number }[]).find(r => r.version === 1)!;
    await race("restore_note_revision", "POST", { expectedVersion: 2 }, "note.restored", first.id);
    await race("delete_note", "DELETE", { expectedVersion: 3 }, "note.deleted");
  });

  it("shares creation keys across HTTP and MCP for sections, views, notes and approvals", async () => {
    const { h, admin, projId, wsId, post, invoke } = await appendFixture();
    const project = { projectId: projId };
    const task = await post(`projects/${projId}/tasks`, { title: "Review" }, "review-task");
    const taskRef = (task.data.task as { id: string }).id;
    async function check(path: string, tool: string, ref: object, input: object,
      field: string, event: string, change: object) {
      const idempotencyKey = "shared-" + tool;
      const [web, mcp] = await Promise.all([
        post(path, input, idempotencyKey), invoke(tool, { ...ref, ...input, idempotencyKey }),
      ]);
      expect(mcp.isError, tool + JSON.stringify(mcp.payload.error ?? mcp.payload.message)).toBe(false);
      expect([web.data.idempotentReplay, mcp.payload.idempotentReplay].sort(), tool).toEqual([false, true]);
      expect(web.status).toBe(web.data.idempotentReplay ? 200 : 201);
      const id = (web.data[field] as { id: string }).id;
      expect(mcp.payload[field]).toMatchObject({ id });
      expect((await post(path, { ...input, ...change }, idempotencyKey)).status).toBe(409);
      const conflict = await invoke(tool, { ...ref, ...input, ...change, idempotencyKey });
      expect(conflict.payload.error).toMatchObject({ status: 409 });
      const events = await h.db.kysely.selectFrom("outbox_events").select("target_id")
        .where("event_type", "=", event).where("outcome", "=", "succeeded").execute();
      expect(events.map(row => row.target_id), tool).toEqual([id]);
    }
    await check(`projects/${projId}/sections`, "create_project_section", project, { name: "Inbox" },
      "section", "project.section.created", { name: "Other" });
    await check(`projects/${projId}/views`, "create_project_view", project, { name: "Triage", viewKind: "board", isDefault: true },
      "tab", "project.view_tab.created", { name: "Other" });
    await check(`workspaces/${wsId}/notes`, "create_note", { workspaceId: wsId }, { title: "Plan", ...project },
      "note", "note.created", { title: "Other" });
    await check(`tasks/${taskRef}/approvals`, "request_task_approval", { taskRef },
      { approverUserId: admin.userId, note: "Review" }, "approval", "task.approval.requested", { note: "Other" });
  });


  it("keeps unkeyed creates, copies and project template applications independent", async () => {
    const { projId, wsId, post, invoke } = await appendFixture();
    const ws = `workspaces/${wsId}`;
    const project = `projects/${projId}`;
    const create = async (path: string, body: object, field: string) => {
      const result = await post(path, body);
      expect(result.status, path + JSON.stringify(result.data.error)).toBe(201);
      const id = (result.data[field] as { id: string }).id;
      expect(id).toBeTruthy();
      return id;
    };
    const independent = async (path: string, body: object, field: string) => {
      const ids = await Promise.all([create(path, body, field), create(path, body, field)]);
      expect(ids[0], path).not.toBe(ids[1]);
      return ids[0];
    };
    const workspace = { name: "Separate" };
    await create("workspaces", workspace, "workspace");
    expect(await post("workspaces", workspace)).toMatchObject({ status: 409, data: { error: { messageKey: "error.workspaceSlugTaken" } } });
    await independent(ws + "/projects", { name: "Separate" }, "project");
    const source = await create(project + "/tasks", { title: "Source", idempotencyKey: "source-task" }, "task");
    await independent(`tasks/${source}/copy`, { title: "Another" }, "task");
    await independent(project + "/clone", { includeTasks: true }, "project");
    await independent(ws + "/task-templates", { name: "Reusable", payload: { title: "Child" } }, "template");
    const templateId = await independent(ws + "/project-templates",
      { name: "Reusable", sourceProjectId: projId, includeTasks: false }, "template");
    const name = "From template";
    const first = await create(ws + "/project-templates/" + templateId + "/apply", { name }, "project");
    const second = await invoke("apply_project_template", { workspaceId: wsId, templateId, name });
    expect(second.isError).toBe(false);
    const applied = (second.payload.project as { id: string }).id;
    expect(applied).toBeTruthy();
    expect(applied).not.toBe(first);
  });

  it("distinguishes duplicate names from separate portfolio, field, status and cycle operations", async () => {
    const { projId, wsId, post, invoke } = await appendFixture();
    const project = `projects/${projId}`;
    const ws = `workspaces/${wsId}`;
    const field = { name: "Cost", fieldType: "number" };
    const status = { name: "QA", category: "in_progress" };
    for (const [path, input] of [[project + "/statuses", status], [ws + "/custom-fields", field]] as const) {
      const results = await Promise.all([post(path, input), post(path, input)]);
      expect(results.map(r => r.status).sort(), path).toEqual([201, 409]);
    }
    const fields = project + "/custom-fields";
    const input = { ...field, name: "Local" };
    expect((await post(fields, input)).status).toBe(201);
    const duplicate = await invoke("create_custom_field", { ...input, projectId: projId });
    expect(duplicate.payload.error).toMatchObject({ status: 409 });
    const other = await invoke("create_custom_field", { ...input, name: "Other", projectId: projId });
    expect(other.isError).toBe(false);
    const cycle = { name: "Sprint", startsOn: "2026-12-01", endsOn: "2026-12-14", status: "active" };
    expect((await post(project + "/cycles", cycle)).status).toBe(201);
    const second = await invoke("create_project_cycle", { projectId: projId, ...cycle });
    expect(second.payload.error).toMatchObject({ status: 409 });
    const upcoming = await invoke("create_project_cycle", { projectId: projId, ...cycle, status: "upcoming" });
    expect(upcoming.isError).toBe(false);
    const portfolio = { name: "Annual", color: "green", projectIds: [projId] };
    const a = await post(ws + "/portfolios", portfolio);
    expect(a.status).toBe(201);
    const b = await invoke("create_portfolio", { workspaceId: wsId, ...portfolio });
    expect(b.payload.error).toMatchObject({ status: 409 });
    const next = await invoke("create_portfolio", { workspaceId: wsId, ...portfolio, name: "Next" });
    expect(next.isError).toBe(false);
    const nextId = (next.payload.portfolio as { id: string }).id;
    expect(nextId).toBeTruthy();
    expect(nextId).not.toBe((a.data.portfolio as { id: string }).id);
  });


  it("keeps separate messages, replies, invitations and CSV jobs even with identical input", async () => {
    const { h, admin, projId, wsId, post } = await appendFixture();
    const project = `projects/${projId}`;
    const separate = async (path: string, input: object, field: string) => {
      const pair = await Promise.all([post(path, input), post(path, input)]);
      const ids = pair.map(result => {
        expect(result.status, path + JSON.stringify(result.data.error)).toBe(201);
        const id = (result.data[field] as { id: string }).id;
        expect(id).toBeTruthy();
        return id;
      });
      expect(new Set(ids).size).toBe(2);
      return ids[0];
    };
    const id = await separate(project + "/messages", { title: "Update", body: "News" }, "message");
    await separate(project + "/messages/" + id + "/replies", { body: "Reply" }, "reply");
    await separate(`workspaces/${wsId}/invitations`, { email: "new@example.com" }, "invitation");
    await separate(project + "/csv-exports", { format: "csv" }, "exportJob");
    const schedule = () => post(project + "/schedules", {
      name: "Digest", kind: "cron_rule", cronExpr: "15 10 * * *", config: { eventLabel: "digest" },
    });
    const jobs = await Promise.all([schedule(), schedule()]);
    expect(jobs.map(job => job.status).sort()).toEqual([201, 409]);

    const upload = async () => {
      const res = await h.app.request("http://prood.test/api/v1/" + project + "/tasks/import-csv", {
        method: "POST", headers: { origin: "http://prood.test", cookie: admin.jar.toHeader(),
          "content-type": "text/csv; charset=utf-8", "x-prood-upload": "1" },
        body: "title\nSame row",
      });
      expect(res.status).toBe(201);
      const body = await res.json() as { importedCount: number; tasks: Array<{ id: string }> };
      expect(body.importedCount).toBe(1);
      return body.tasks[0]!.id;
    };
    const ids = await Promise.all([upload(), upload()]);
    expect(new Set(ids).size).toBe(2);
    const rows = await h.db.kysely.selectFrom("tasks").select("id")
      .where("project_id", "=", projId).where("title", "=", "Same row").execute();
    expect(rows.map(row => row.id).sort()).toEqual(ids.sort());
  });

  it("adds a workspace member only once under concurrent requests", async () => {
    const { h, wsId, post } = await appendFixture();
    const member = await signUpUser(h.app, "join@example.com", "Join");
    const add = () => post(`workspaces/${wsId}/members`, { userId: member.userId, role: "member" });
    const results = await Promise.all([add(), add()]);
    expect(results.map(r => r.status).sort()).toEqual([201, 409]);
    expect(results.find(r => r.status === 409)?.data.error).toMatchObject({ messageKey: "error.alreadyWorkspaceMember" });
    const members = await h.db.kysely.selectFrom("workspace_memberships").select("role")
      .where("workspace_id", "=", wsId).where("user_id", "=", member.userId).execute();
    expect(members).toEqual([{ role: "member" }]);
    const events = await h.db.kysely.selectFrom("outbox_events").select("event_id")
      .where("action", "=", "workspace.member.add").where("target_id", "=", member.userId)
      .where("outcome", "=", "succeeded").execute();
    expect(events).toHaveLength(1);
  });

  it("exposes symmetric MCP tools for startOn and task dependencies", async () => {
    const { h, projId, callTool, admin } = await setupMcpProject();
    const t1 = await callTool(2, "create_task", {
      projectRef: projId,
      title: "MCP Task 1",
      idempotencyKey: "mcp-t1",
      startOn: "2026-12-01",
      dueOn: "2026-12-03",
    });
    expect(t1.isError).toBe(false);
    const t1Id = (t1.payload.task as { id: string; startOn: string }).id;
    expect((t1.payload.task as { startOn: string }).startOn).toBe("2026-12-01");

    const t2 = await callTool(3, "create_task", {
      projectRef: projId,
      title: "MCP Task 2",
      idempotencyKey: "mcp-t2",
      startOn: "2026-12-04",
      dueOn: "2026-12-06",
    });
    const t2Id = (t2.payload.task as { id: string }).id;

    // update_task supports startOn & dueOn
    const upd = await callTool(4, "update_task", {
      taskId: t1Id,
      expectedVersion: (t1.payload.task as { version: number }).version,
      startOn: "2026-12-02",
      dueOn: "2026-12-04",
    });
    expect(upd.isError).toBe(false);
    expect((upd.payload.task as { startOn: string }).startOn).toBe("2026-12-02");

    // create_task_dependency + list_task_dependencies + delete_task_dependency
    const dependency = { taskRef: t1Id, targetTaskId: t2Id, type: "blocks", idempotencyKey: "dep-version-check" };
    const verifyBeforeCreate = await guardRejectedWrite(h.db, taskTargets);
    const absent = await callTool(50, "create_task_dependency", dependency);
    expect(absent.isError).toBe(true);
    expect(absent.payload.message).toContain("expectedVersion");
    await verifyBeforeCreate();
    const outdated = await callTool(51, "create_task_dependency", {
      ...dependency, expectedVersion: (t1.payload.task as { version: number }).version,
    });
    expect(outdated.isError).toBe(true);
    expect(outdated.payload.error).toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
    await verifyBeforeCreate();
    const createdDep = await callTool(5, "create_task_dependency", {
      taskRef: t1Id,
      expectedVersion: (upd.payload.task as { version: number }).version, targetTaskId: t2Id,
      type: "blocks",
      idempotencyKey: "mcp-dep-1",
    });
    expect(createdDep.isError).toBe(false);
    const depId = (createdDep.payload.dependency as { id: string }).id;

    const listed = await callTool(6, "list_task_dependencies", { taskRef: t2Id });
    expect(listed.isError).toBe(false);
    expect((listed.payload.blockers as Array<{ id: string }>)[0]!.id).toBe(depId);

    const target = { taskRef: t1Id, dependencyId: depId };
    const expectedVersion = (upd.payload.task as { version: number }).version;
    const verifyBeforeDelete = await guardRejectedWrite(h.db, taskTargets);
    const missing = await callTool(7, "delete_task_dependency", target);
    expect(missing.isError).toBe(true);
    expect(missing.payload.message).toContain("expectedVersion");
    await verifyBeforeDelete();
    const stale = await callTool(8, "delete_task_dependency", { ...target, expectedVersion: expectedVersion - 1 });
    expect(stale.isError).toBe(true);
    expect(JSON.stringify(stale.payload)).toContain("VERSION_CONFLICT");
    await verifyBeforeDelete();
    const remove = { ...target, expectedVersion, idempotencyKey: "remove-edge" };
    const deleted = await callTool(9, "delete_task_dependency", remove);
    expect((await callTool(52, "delete_task_dependency", remove)).payload)
      .toMatchObject({ deletedDependencyId: depId, idempotentReplay: true });
    expect(deleted.isError).toBe(false);

    // Distinct keys race for one edge, not for the same idempotency record.
    const http = (method: "POST" | "DELETE", edgeId?: string) => h.app.request(
      `http://prood.test/api/v1/tasks/${t1Id}/dependencies${edgeId ? "/" + edgeId : ""}`, {
        method,
        headers: {
          origin: "http://prood.test", cookie: admin.jar.toHeader(),
          "content-type": "application/json", "Idempotency-Key": "http-race-" + method,
        },
        body: JSON.stringify(edgeId ? { expectedVersion } : { expectedVersion, targetTaskId: t2Id, type: "blocks" }),
      });
    const events = (action: "created" | "deleted") => h.db.kysely.selectFrom("outbox_events")
      .select("target_id").where("event_type", "=", `task.dependency.${action}`)
      .where("outcome", "=", "succeeded").where("target_id", "!=", depId).execute();
    const [webAdd, toolAdd] = await Promise.all([
      http("POST"),
      callTool(10, "create_task_dependency", { ...dependency, expectedVersion, idempotencyKey: "tool-race-add" }),
    ]);
    expect(webAdd.status).toBe(toolAdd.isError ? 201 : 409);
    if (toolAdd.isError) expect(toolAdd.payload.error).toMatchObject({ status: 409 });
    const webBody = await webAdd.json() as TaskDependencyResponse;
    expect(toolAdd.isError ? toolAdd.payload : webBody).toMatchObject({ error: { code: "CONFLICT" } });
    const edge = (toolAdd.isError ? webBody.dependency : toolAdd.payload.dependency) as { id: string };
    expect(edge.id).not.toBe(depId);
    expect(await events("created")).toEqual([{ target_id: edge.id }]);
    const afterAdd = await callTool(11, "list_task_dependencies", { taskRef: t2Id });
    expect(afterAdd.payload.blockers).toMatchObject([{ id: edge.id, blockerTaskId: t1Id }]);

    const [webRemove, toolRemove] = await Promise.all([
      http("DELETE", edge.id),
      callTool(12, "delete_task_dependency", {
        taskRef: t1Id, dependencyId: edge.id, expectedVersion, idempotencyKey: "tool-race-remove",
      }),
    ]);
    expect(webRemove.status).toBe(toolRemove.isError ? 200 : 404);
    if (toolRemove.isError) expect(toolRemove.payload.error).toMatchObject({ status: 404 });
    const removeBody = await webRemove.json();
    expect(toolRemove.isError ? toolRemove.payload : removeBody).toMatchObject({ error: { code: "NOT_FOUND" } });
    expect(toolRemove.isError ? removeBody : toolRemove.payload).toMatchObject({ deletedDependencyId: edge.id });
    expect(await events("deleted")).toEqual([{ target_id: edge.id }]);
    const afterRemove = await callTool(13, "list_task_dependencies", { taskRef: t2Id });
    expect(afterRemove.payload.blockers).toEqual([]);
  });

  it("migrates cleanly from v16 to v17 and preserves start_on and task_dependencies across encrypted backup and restore", async () => {
    const driver = targetDriver();
    const keyMaterial = parseBackupKeyMaterial(randomBytes(32).toString("hex"));
    const idGen = createSystemIdGenerator();
    const wsId = idGen.next("wks");
    const prjId = idGen.next("prj");
    const t1Id = idGen.next("tsk");
    const t2Id = idGen.next("tsk");
    const depId = idGen.next("dep");
    const nowIso = "2026-12-02T09:00:00.000Z";

    if (driver === "sqlite") {
      const dir = mkdtempSync(join(tmpdir(), "prood-19-mig-sqlite-"));
      extraTempDirs.push(dir);
      const srcPath = join(dir, "src.sqlite");
      const dstPath = join(dir, "dst.sqlite");
      const bakPath = join(dir, "backup.proodbak");

      const srcDb = createSqliteDatabase({ filePath: srcPath });
      await srcDb.migrate({ targetVersion: 16 });
      const upgraded = await srcDb.migrate();
      expect(upgraded).toEqual({ appliedVersions: [17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });

      await srcDb.uow.run(async (repos) => {
        await repos.workspaces.create({ id: wsId, slug: "mig-19", name: "Mig 19", createdAt: nowIso });
        await repos.projects.create({
          id: prjId,
          workspaceId: wsId,
          kind: "general",
          visibility: "workspace",
          name: "Timeline Mig",
          description: "",
          createdAt: nowIso,
        });
        await repos.tasks.create({
          id: t1Id,
          workspaceId: wsId,
          projectId: prjId,
          parentTaskId: null,
          statusId: null,
          title: "Phase 1",
          description: "",
          assigneeId: null,
          createdBy: null,
          startOn: "2026-12-01",
          dueOn: "2026-12-04",
          position: 0,
          sortOrder: "a0",
          createdAt: nowIso,
        });
        await repos.tasks.create({
          id: t2Id,
          workspaceId: wsId,
          projectId: prjId,
          parentTaskId: null,
          statusId: null,
          title: "Phase 2",
          description: "",
          assigneeId: null,
          createdBy: null,
          startOn: "2026-12-05",
          dueOn: "2026-12-08",
          position: 1,
          sortOrder: "a1",
          createdAt: nowIso,
        });
        await repos.taskDependencies.create({
          id: depId,
          workspaceId: wsId,
          blockerTaskId: t1Id,
          blockedTaskId: t2Id,
          createdBy: null,
          createdAt: nowIso,
        });
      });

      await backupSqliteDatabase({
        sourcePath: srcPath,
        outputPath: bakPath,
        encryptionKey: keyMaterial,
        nextEpoch: idGen.next("epc"),
      });
      await srcDb.close();

      await restoreSqliteDatabase({
        inputPath: bakPath,
        targetPath: dstPath,
        decryptionKey: keyMaterial,
        overwrite: true,
      });

      const dstDb = createSqliteDatabase({ filePath: dstPath });
      try {
        await dstDb.uow.run(async (repos) => {
          const t1 = await repos.tasks.findById(t1Id);
          expect(t1?.startOn).toBe("2026-12-01");
          expect(t1?.dueOn).toBe("2026-12-04");
          const deps = await repos.taskDependencies.listActiveByWorkspace(wsId);
          expect(deps).toHaveLength(1);
          expect(deps[0]!.id).toBe(depId);
        });
      } finally {
        await dstDb.close();
      }
    } else {
      const databaseUrl = process.env.DATABASE_URL!;
      const srcSchema = `prood_19_src_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
      const dstSchema = `prood_19_dst_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
      extraSchemas.push(srcSchema, dstSchema);

      await createPostgresSchema(databaseUrl, srcSchema);
      await createPostgresSchema(databaseUrl, dstSchema);

      const srcDb = createPostgresDatabase({ connectionString: databaseUrl, schema: srcSchema });
      await srcDb.migrate({ targetVersion: 16 });
      const upgraded = await srcDb.migrate();
      expect(upgraded).toEqual({ appliedVersions: [17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });

      await srcDb.uow.run(async (repos) => {
        await repos.workspaces.create({ id: wsId, slug: "mig-19-pg", name: "Mig 19 PG", createdAt: nowIso });
        await repos.projects.create({
          id: prjId,
          workspaceId: wsId,
          kind: "general",
          visibility: "workspace",
          name: "Timeline Mig PG",
          description: "",
          createdAt: nowIso,
        });
        await repos.tasks.create({
          id: t1Id,
          workspaceId: wsId,
          projectId: prjId,
          parentTaskId: null,
          statusId: null,
          title: "Phase 1 PG",
          description: "",
          assigneeId: null,
          createdBy: null,
          startOn: "2026-12-01",
          dueOn: "2026-12-04",
          position: 0,
          sortOrder: "a0",
          createdAt: nowIso,
        });
        await repos.tasks.create({
          id: t2Id,
          workspaceId: wsId,
          projectId: prjId,
          parentTaskId: null,
          statusId: null,
          title: "Phase 2 PG",
          description: "",
          assigneeId: null,
          createdBy: null,
          startOn: "2026-12-05",
          dueOn: "2026-12-08",
          position: 1,
          sortOrder: "a1",
          createdAt: nowIso,
        });
        await repos.taskDependencies.create({
          id: depId,
          workspaceId: wsId,
          blockerTaskId: t1Id,
          blockedTaskId: t2Id,
          createdBy: null,
          createdAt: nowIso,
        });
      });

      const pgTmpDir = mkdtempSync(join(tmpdir(), "prood-19-pg-bak-"));
      const bakPath = join(pgTmpDir, "backup-pg.enc");
      const exported = await exportPostgresSchemaSnapshot({
        connectionString: databaseUrl,
        schema: srcSchema,
        outputPath: bakPath,
        encryptionKey: keyMaterial,
      });
      expect(exported.encrypted).toBe(true);
      await srcDb.close();

      try {
        const imported = await importPostgresSchemaSnapshot({
          connectionString: databaseUrl,
          schema: dstSchema,
          inputPath: bakPath,
          decryptionKey: keyMaterial,
        });
        expect(imported.encrypted).toBe(true);
        const dstDb = createPostgresDatabase({ connectionString: databaseUrl, schema: dstSchema });
        try {
          await dstDb.uow.run(async (repos) => {
            const t1 = await repos.tasks.findById(t1Id);
            expect(t1?.startOn).toBe("2026-12-01");
            expect(t1?.dueOn).toBe("2026-12-04");
            const deps = await repos.taskDependencies.listActiveByWorkspace(wsId);
            expect(deps).toHaveLength(1);
            expect(deps[0]!.id).toBe(depId);
          });
        } finally {
          await dstDb.close();
        }
      } finally {
        rmSync(pgTmpDir, { recursive: true, force: true });
      }
    }
  });
});
