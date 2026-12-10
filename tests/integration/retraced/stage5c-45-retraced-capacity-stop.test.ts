import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAuditBackpressureGuard,
  createSystemIdGenerator,
  resolveAuditBackpressurePolicyFromEnv,
  type AuthPort,
  type AuthSessionInfo,
} from "@prood/application";
import type {
  AuditBackpressureStatusResponse,
  DbDriverKind,
} from "@prood/contracts";
import type { ProjectId, UserId, WorkspaceId } from "@prood/domain";
import {
  createRetracedAuditLogPort,
  createRetracedClient,
  type RetracedFetch,
} from "@prood/integration-retraced";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";
import { createProodWorker } from "@prood/worker";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const RETRACED_URL =
  process.env.PROOD_RETRACED_URL ?? "http://127.0.0.1:13000/auditlog";
const RETRACED_PROJECT_ID =
  process.env.PROOD_RETRACED_PROJECT_ID ?? "prood";
const RETRACED_API_TOKEN =
  process.env.PROOD_RETRACED_API_TOKEN ?? "prood-retraced-token";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function createIsolatedDb(): Promise<KyselyBackedDatabaseClient> {
  if (targetDb === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-45-ret-sqlite-"));
    const db = createSqliteDatabase({
      filePath: join(dir, "prood.sqlite"),
      busyTimeoutMs: 15_000,
    });
    cleanups.push(async () => {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    await db.migrate();
    return db;
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL must be set when PROOD_TEST_DB=postgres");
  }
  const schema = `prood_45_ret_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 7)}`;
  await createPostgresSchema(connectionString, schema);
  const db = createPostgresDatabase({ connectionString, schema });
  cleanups.push(async () => {
    await db.close();
    await dropPostgresSchema(connectionString, schema);
  });
  await db.migrate();
  return db;
}

describe(`Stage 5C PR 45: Live Retraced v1.13.1 Capacity-Stop & Auto-Recovery [${targetDb}]`, () => {
  it("trips Capacity-Stop during a simulated Retraced outage, preserves containment ops, drains to real Retraced on recovery, and clears backpressure automatically", async () => {
    const db = await createIsolatedDb();
    const idGenerator = createSystemIdGenerator();
    const clock = { now: () => new Date() };

    let retracedOutage = true;
    const liveFetch: RetracedFetch = async (input, init) => {
      if (retracedOutage) {
        return new Response(JSON.stringify({ error: "service unavailable" }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      return fetch(input, init);
    };

    const retraced = createRetracedClient({
      baseUrl: RETRACED_URL,
      projectId: RETRACED_PROJECT_ID,
      apiToken: RETRACED_API_TOKEN,
      fetch: liveFetch,
    });

    let adminId!: UserId;
    let memberId!: UserId;
    let workspaceId!: WorkspaceId;
    let projectId!: ProjectId;

    await db.uow.run(async (repos) => {
      const createdAt = clock.now().toISOString();
      const admin = await repos.users.create({
        id: idGenerator.next("usr"),
        email: "retraced-bp-admin@example.com",
        displayName: "Retraced BP Admin",
        isInstanceAdmin: true,
        createdAt,
      });
      adminId = admin.id;
      await repos.users.linkAuthIdentity({
        authProvider: "better-auth",
        authSubject: "ba_ret_bp_admin",
        userId: admin.id,
        createdAt,
      });

      const member = await repos.users.create({
        id: idGenerator.next("usr"),
        email: "retraced-bp-member@example.com",
        displayName: "Retraced BP Member",
        isInstanceAdmin: false,
        createdAt,
      });
      memberId = member.id;

      const ws = await repos.workspaces.create({
        id: idGenerator.next("wks"),
        slug: `ret-bp-${Date.now().toString(36)}`,
        name: "Retraced BP Workspace",
        createdAt,
      });
      workspaceId = ws.id;
      await repos.memberships.create({
        id: idGenerator.next("mbr"),
        workspaceId: ws.id,
        userId: admin.id,
        role: "admin",
        createdAt,
      });
      await repos.memberships.create({
        id: idGenerator.next("mbr"),
        workspaceId: ws.id,
        userId: member.id,
        role: "member",
        createdAt,
      });

      const prj = await repos.projects.create({
        id: idGenerator.next("prj"),
        workspaceId: ws.id,
        kind: "general",
        visibility: "workspace",
        name: "Retraced BP Project",
        description: "",
        createdAt,
      });
      projectId = prj.id;
    });

    const adminSession: AuthSessionInfo = {
      sessionId: "sess_ret_bp",
      authProvider: "better-auth",
      authSubject: "ba_ret_bp_admin",
      email: "retraced-bp-admin@example.com",
      emailVerified: true,
      name: "Retraced BP Admin",
      expiresAt: "2026-12-30T00:00:00.000Z",
    };
    const auth: AuthPort = {
      async handler() {
        return new Response("Not Found", { status: 404 });
      },
      async getSession() {
        return adminSession;
      },
      async revokeUserSessions() {
        return;
      },
    };

    const policy = resolveAuditBackpressurePolicyFromEnv(
      {
        PROOD_AUDIT_BACKPRESSURE_MODE: "enforce",
        PROOD_AUDIT_BACKPRESSURE_MAX_PENDING: "2",
        PROOD_AUDIT_BACKPRESSURE_MAX_AGE_SECONDS: "1800",
        PROOD_AUDIT_BACKPRESSURE_MAX_FAILED: "10",
        PROOD_AUDIT_BACKPRESSURE_CACHE_TTL_MS: "0",
        PROOD_AUDIT_BACKPRESSURE_RETRY_AFTER_SECONDS: "20",
      },
      { retracedConfigured: true },
    );
    const auditBackpressure = createAuditBackpressureGuard({
      uow: db.uow,
      clock,
      policy,
    });

    const app = createApp({
      clock,
      dbHealth: db,
      auth,
      uow: db.uow,
      idGenerator,
      auditBackpressure,
      auditLog: createRetracedAuditLogPort(retraced),
      trustedOrigins: ["http://127.0.0.1"],
    });

    const worker = createProodWorker({
      uow: db.uow,
      clock,
      idGenerator,
      auditBackpressure,
      auditBackpressurePolicy: policy,
      retryBaseDelayMs: 0,
      maxRetryDelayMs: 0,
      outboxDispatcher: retraced.createOutboxDispatcher(),
    });

    // Seed 2 pending events while Retraced is down so delivery fails & stays queued
    const seededEventIds: string[] = [];
    await db.uow.run(async (repos) => {
      for (let i = 0; i < 2; i += 1) {
        const evtId = idGenerator.next("evt");
        seededEventIds.push(evtId);
        await repos.outbox.append({
          id: idGenerator.next("out"),
          eventId: evtId,
          schemaVersion: 1,
          workspaceId,
          projectId,
          eventType: "project.created",
          action: "project.create",
          outcome: "succeeded",
          actorUserId: adminId,
          actorType: "user",
          channel: "web",
          targetType: "project",
          targetId: projectId,
          reasonCode: null,
          payload: { workspaceId, projectId, marker: `ret-bp-${i}` },
          occurredAt: clock.now().toISOString(),
        });
      }
    });

    // Outbox attempt fails while retracedOutage=true, leaving pending >= 2
    await worker.runOutboxBatchOnce();
    const metricsDuringOutage = await worker.getMetrics();
    expect(metricsDuringOutage.outbox?.backpressureActive).toBe(true);
    expect(metricsDuringOutage.outbox?.backpressureReasons).toContain(
      "max_pending_exceeded",
    );

    // High-risk invite is blocked with 503 AUDIT_BACKPRESSURE
    const blockedInvite = await app.request(
      `/api/v1/workspaces/${workspaceId}/invitations`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://127.0.0.1",
        },
        body: JSON.stringify({ email: "blocked-invite@example.com" }),
      },
    );
    expect(blockedInvite.status).toBe(503);
    expect(blockedInvite.headers.get("retry-after")).toBe("20");

    // Disable user remains operational even during Retraced outage
    const disableRes = await app.request(
      `/api/v1/workspaces/${workspaceId}/members/${memberId}/disable`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://127.0.0.1",
        },
        body: "{}",
      },
    );
    expect(disableRes.status).toBe(200);

    // Restore live Retraced -> drain queued events into real Retraced v1.13.1
    retracedOutage = false;
    for (let i = 0; i < 10; i += 1) {
      const processed = await worker.runOutboxBatchOnce();
      if (processed === 0) break;
    }

    const statusAfterDrain = await app.request(
      "/api/v1/admin/audit-backpressure",
    );
    expect(statusAfterDrain.status).toBe(200);
    expect(
      ((await statusAfterDrain.json()) as AuditBackpressureStatusResponse).active,
    ).toBe(false);

    // High-risk invite immediately recovers
    const recoveredInvite = await app.request(
      `/api/v1/workspaces/${workspaceId}/invitations`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://127.0.0.1",
        },
        body: JSON.stringify({ email: "recovered-invite@example.com" }),
      },
    );
    expect(recoveredInvite.status).toBe(201);
  });
});
