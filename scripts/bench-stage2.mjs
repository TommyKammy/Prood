/**
 * Stage 2 Release Benchmark Runner (`docs/benchmarks.md`, PR 16).
 *
 * Seeds the fixed Stage 1–2 benchmark dataset:
 *   - 2 workspaces
 *   - 4 projects (general + development, mixed visibility)
 *   - 1,000 tasks across 5 statuses
 *
 * Measures separately on SQLite (file + WAL) and PostgreSQL (isolated schema when DATABASE_URL is set):
 *   1. Initial task display latency (Cold first read on fresh DB handle vs. Warm p50/p95)
 *   2. `start_task` latency (p50 / p95 over 50 distinct dev-project tasks)
 *   3. SSE 50-connection live write transaction latency (p50 / p95, 13a SLA <= 50 ms)
 *   4. Audit delivery delay (outbox commit -> worker HTTP dispatch ack, p50 / p95)
 *
 * Usage:
 *   node scripts/bench-stage2.mjs                       # SQLite only
 *   DATABASE_URL=... node scripts/bench-stage2.mjs      # PostgreSQL only
 *   PROOD_BENCH_BOTH=1 DATABASE_URL=... node scripts/bench-stage2.mjs
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const load = (rel) => import(pathToFileURL(join(root, rel)).href);

const {
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkUseCases,
} = await load("packages/application/dist/index.js");
const { createBetterAuthAdapter } = await load(
  "packages/integrations/better-auth/dist/index.js",
);
const { mapOutboxEventToRetraced } = await load(
  "packages/integrations/retraced/dist/index.js",
);
const pg = await load("packages/persistence/postgres/dist/index.js");
const sqlite = await load("packages/persistence/sqlite/dist/index.js");
const {
  createApp,
  createNodeAppListener,
  shutdownServerResources,
} = await load("apps/server/dist/index.js");
const { createProodWorker } = await load("apps/worker/dist/index.js");

function unwrap(res) {
  assert.equal(res.ok, true, JSON.stringify(res));
  return res.data;
}

function percentile(values, p) {
  assert.ok(values.length > 0, "Expected at least one sample");
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return Number(sorted[idx].toFixed(2));
}

async function runBackendBench(driver, pgUrl) {
  const tempDir = mkdtempSync(join(tmpdir(), `prood-bench-${driver}-`));
  const sqlitePath = join(tempDir, "bench.sqlite");
  const pgSchema = `bench_s2_${randomUUID().replaceAll("-", "").slice(0, 14)}`;

  const openDb = async () => {
    if (driver === "postgres") {
      return pg.createPostgresDatabase({
        connectionString: pgUrl,
        schema: pgSchema,
      });
    }
    return sqlite.createSqliteDatabase({ filePath: sqlitePath });
  };

  if (driver === "postgres") {
    await pg.createPostgresSchema(pgUrl, pgSchema);
  }

  let db = await openDb();
  const ids = createSystemIdGenerator();
  const clock = { now: () => new Date() };
  const secret = "prood-stage2-benchmark-auth-secret-32-chars";

  try {
    await db.migrate();

    const adminId = ids.next("usr");
    const ws1Id = ids.next("wks");
    const ws2Id = ids.next("wks");
    const createdAt = new Date().toISOString();
    const adminActor = {
      userId: adminId,
      actorType: "user",
      channel: "web",
    };
    const mcpActor = {
      userId: adminId,
      actorType: "user",
      channel: "mcp",
    };

    await db.uow.run(async (repos) => {
      await repos.users.create({
        id: adminId,
        email: "bench-admin@example.test",
        displayName: "Bench Admin",
        createdAt,
        isInstanceAdmin: true,
      });
      await repos.workspaces.create({
        id: ws1Id,
        name: "Bench Workspace 1",
        slug: "bench-ws-1",
        createdAt,
      });
      await repos.workspaces.create({
        id: ws2Id,
        name: "Bench Workspace 2",
        slug: "bench-ws-2",
        createdAt,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: ws1Id,
        userId: adminId,
        role: "admin",
        createdAt,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: ws2Id,
        userId: adminId,
        role: "admin",
        createdAt,
      });
      await repos.instanceSettings.update({
        signupMode: "allowed_domains",
        allowedDomains: ["example.test"],
        updatedAt: createdAt,
      });
    });

    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: ids,
      clock,
    });

    unwrap(
      await work.updateWorkspaceSettings(adminActor, ws1Id, {
        devProjectsEnabled: true,
        timezone: "UTC",
      }),
    );
    unwrap(
      await work.updateWorkspaceSettings(adminActor, ws2Id, {
        devProjectsEnabled: true,
        timezone: "UTC",
      }),
    );

    // 4 projects across 2 workspaces (general + development, mixed visibility)
    const projDefs = [
      { ws: ws1Id, name: "Core Dev", visibility: "workspace", dev: "DEV" },
      { ws: ws1Id, name: "Ops General", visibility: "private", dev: null },
      { ws: ws2Id, name: "Platform Dev", visibility: "workspace", dev: "PLT" },
      { ws: ws2Id, name: "Roadmap Private", visibility: "private", dev: null },
    ];
    const projects = [];
    for (const def of projDefs) {
      const { project } = unwrap(
        await work.createProject(adminActor, def.ws, {
          name: def.name,
          kind: "general",
          visibility: def.visibility,
        }),
      );
      // Ensure 5 statuses per project (3 defaults + 2 custom)
      const s4 = unwrap(
        await work.createProjectStatus(adminActor, project.id, {
          name: "In Review",
          category: "in_progress",
        }),
      ).status;
      const s5 = unwrap(
        await work.createProjectStatus(adminActor, project.id, {
          name: "QA",
          category: "in_progress",
        }),
      ).status;
      const allStatuses = [...project.statuses, s4, s5];
      if (def.dev) {
        unwrap(
          await work.enableDevProject(adminActor, project.id, {
            prefix: def.dev,
            startStatusId: allStatuses[1].id,
          }),
        );
      }
      projects.push({ ...project, statuses: allStatuses, devPrefix: def.dev });
    }

    // Seed 1,000 tasks (250 per project) across 5 statuses.
    const devTaskIds = [];
    const primaryProject = projects[0];
    for (let pIdx = 0; pIdx < projects.length; pIdx++) {
      const proj = projects[pIdx];
      for (let i = 0; i < 250; i++) {
        const statusId = proj.statuses[i % 5].id;
        const { task } = unwrap(
          await work.createTask(adminActor, proj.id, {
            title: `Bench Task P${pIdx + 1}-${i + 1}`,
            statusId,
          }),
        );
        if (pIdx === 0 && i % 5 === 0) {
          devTaskIds.push(task.id);
        }
      }
    }

    // --- 1. Initial Task Display Latency (Cold fresh connection + Warm) ---
    await db.close();
    db = await openDb();
    const coldWork = createWorkUseCases({
      uow: db.uow,
      idGenerator: ids,
      clock,
    });
    const coldStart = performance.now();
    const coldList = unwrap(
      await coldWork.listProjectTasks(adminActor, primaryProject.id, {
        includeSubtasks: true,
      }),
    );
    const initialTaskDisplayColdMs = Number(
      (performance.now() - coldStart).toFixed(2),
    );
    assert.equal(coldList.tasks.length, 250);

    const warmSamples = [];
    for (let i = 0; i < 30; i++) {
      const t0 = performance.now();
      const res = unwrap(
        await coldWork.listProjectTasks(adminActor, primaryProject.id, {
          includeSubtasks: true,
        }),
      );
      assert.equal(res.tasks.length, 250);
      warmSamples.push(performance.now() - t0);
    }

    // --- 2. MCP `start_task` Latency (p50 / p95 over 50 distinct tasks) ---
    const startTaskSamples = [];
    for (let i = 0; i < 50; i++) {
      const taskId = devTaskIds[i];
      const t0 = performance.now();
      const res = unwrap(
        await coldWork.startTask(mcpActor, taskId, { workspaceId: ws1Id }),
      );
      assert.equal(res.changed, true);
      startTaskSamples.push(performance.now() - t0);
    }

    // --- 3. SSE 50-Connection Live Write Transaction Latency (13a SLA <= 50 ms) ---
    const httpServer = createServer();
    await new Promise((res) => httpServer.listen(0, "127.0.0.1", res));
    const port = httpServer.address().port;
    const baseURL = `http://127.0.0.1:${port}`;
    const realtimeHub = createRealtimeHub();
    const shutdown = new AbortController();

    const auth = createBetterAuthAdapter({
      db,
      baseURL,
      secret,
      mcpResource: `${baseURL}/mcp`,
      trustedOrigins: [baseURL],
      clock,
    });
    const liveWork = createWorkUseCases({
      uow: db.uow,
      idGenerator: ids,
      clock,
      realtimeHub,
      auth,
    });
    const app = createApp({
      clock,
      dbHealth: db,
      auth,
      uow: db.uow,
      idGenerator: ids,
      trustedOrigins: [baseURL],
      realtimeHub,
      realtime: {
        pollIntervalMs: 100,
        heartbeatIntervalMs: 15_000,
        shutdownSignal: shutdown.signal,
      },
    });
    httpServer.on("request", createNodeAppListener(app));

    // Sign up an HTTP user and add to ws1 for 50 live SSE connections.
    const signUpRes = await fetch(`${baseURL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: baseURL },
      body: JSON.stringify({
        email: "sse-bench@example.test",
        name: "SSE Bench",
        password: "SseBenchPassword!123",
      }),
    });
    assert.equal(signUpRes.status, 200);
    const cookieHeader = signUpRes.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    const meRes = await fetch(`${baseURL}/api/v1/me`, {
      headers: { cookie: cookieHeader },
    });
    const sseUserId = (await meRes.json()).user.id;
    await db.uow.run((repos) =>
      repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: ws1Id,
        userId: sseUserId,
        role: "member",
        createdAt: new Date().toISOString(),
      }),
    );

    const sseControllers = [];
    const openSsePromises = [];
    for (let i = 0; i < 50; i++) {
      const ctrl = new AbortController();
      sseControllers.push(ctrl);
      openSsePromises.push(
        fetch(`${baseURL}/api/v1/workspaces/${ws1Id}/events`, {
          headers: { accept: "text/event-stream", cookie: cookieHeader },
          signal: ctrl.signal,
        }).then(async (res) => {
          assert.equal(res.status, 200);
          const reader = res.body.getReader();
          const { value } = await reader.read(); // Wait for initial ready frame
          assert.ok(value && value.byteLength > 0);
          // Drain stream asynchronously until aborted
          void (async () => {
            try {
              while (!(await reader.read()).done) {
                // drain
              }
            } catch {
              // aborted
            }
          })();
        }),
      );
    }
    await Promise.all(openSsePromises);

    const sseWriteSamples = [];
    const targetTask = devTaskIds[0];
    for (let i = 0; i < 40; i++) {
      const t0 = performance.now();
      unwrap(
        await liveWork.updateTask(adminActor, targetTask, {
          statusId: primaryProject.statuses[(i + 1) % 5].id,
        }),
      );
      sseWriteSamples.push(performance.now() - t0);
    }

    for (const ctrl of sseControllers) ctrl.abort();
    shutdown.abort();
    await shutdownServerResources({
      server: httpServer,
      closeDb: () => Promise.resolve(),
      timeoutMs: 3000,
    });

    // --- 4. Audit Delivery Delay (outbox commit -> Retraced HTTP sink ack) ---
    const sinkServer = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "ok" }));
      });
    });
    await new Promise((res) => sinkServer.listen(0, "127.0.0.1", res));
    const sinkUrl = `http://127.0.0.1:${sinkServer.address().port}/publisher/v1/project/bench/event`;

    // Mark historical seed outbox rows as delivered so we measure fresh commits cleanly.
    await db.kysely
      .updateTable("outbox_events")
      .set({ delivery_status: "delivered", delivered_at: new Date().toISOString() })
      .where("delivery_status", "!=", "delivered")
      .execute();

    const ackTimes = new Map();
    const auditWorker = createProodWorker({
      uow: db.uow,
      clock,
      idGenerator: ids,
      pollIntervalMs: 10,
      outboxDispatcher: async (event) => {
        const mapped = mapOutboxEventToRetraced(event);
        const res = await fetch(sinkUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(mapped),
        });
        assert.equal(res.status, 201);
        ackTimes.set(event.eventId, performance.now());
      },
    });

    const auditDelaySamples = [];
    for (let i = 0; i < 20; i++) {
      const commitStart = performance.now();
      unwrap(
        await coldWork.updateTask(adminActor, targetTask, {
          title: `Audit Delay Probe ${i + 1}`,
        }),
      );
      const pending = await db.kysely
        .selectFrom("outbox_events")
        .select("event_id")
        .where("delivery_status", "=", "pending")
        .execute();
      await auditWorker.runOutboxBatchOnce();
      for (const row of pending) {
        const acked = ackTimes.get(row.event_id);
        if (acked !== undefined) {
          auditDelaySamples.push(acked - commitStart);
        }
      }
    }

    await new Promise((res) => sinkServer.close(() => res()));

    return {
      driver,
      dataset: { workspaces: 2, projects: 4, statusesPerProject: 5, tasks: 1000 },
      initialTaskDisplayMs: {
        cold: initialTaskDisplayColdMs,
        warmP50: percentile(warmSamples, 50),
        warmP95: percentile(warmSamples, 95),
      },
      startTaskMs: {
        samples: startTaskSamples.length,
        p50: percentile(startTaskSamples, 50),
        p95: percentile(startTaskSamples, 95),
      },
      sse50WriteTxMs: {
        connections: 50,
        samples: sseWriteSamples.length,
        p50: percentile(sseWriteSamples, 50),
        p95: percentile(sseWriteSamples, 95),
        slaLimitMs: 50,
      },
      auditDeliveryDelayMs: {
        samples: auditDelaySamples.length,
        p50: percentile(auditDelaySamples, 50),
        p95: percentile(auditDelaySamples, 95),
      },
    };
  } finally {
    await db.close();
    if (driver === "postgres") {
      await pg.dropPostgresSchema(pgUrl, pgSchema);
    }
    rmSync(tempDir, { recursive: true, force: true });
  }
}

const results = [];
if (process.env.PROOD_BENCH_BOTH === "1") {
  results.push(await runBackendBench("sqlite", null));
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required when PROOD_BENCH_BOTH=1");
  }
  results.push(await runBackendBench("postgres", process.env.DATABASE_URL));
} else if (process.env.DATABASE_URL) {
  results.push(await runBackendBench("postgres", process.env.DATABASE_URL));
} else {
  results.push(await runBackendBench("sqlite", null));
}

console.log(JSON.stringify({ measuredAt: new Date().toISOString(), results }, null, 2));
