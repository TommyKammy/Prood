/**
 * Stage 4.5 Exit Benchmark Runner (`docs/benchmarks.md`, PR 32).
 *
 * Fixed dataset:
 *   - 2 workspaces
 *   - 4 projects (general + development, workspace + private visibility)
 *   - 20 sections (5 sections per project)
 *   - 1,000 tasks (250 tasks per project, distributed evenly across sections)
 *
 * Measures separately on SQLite (file + WAL) and optionally PostgreSQL:
 *   1. Cold List + Sections read (`uow` fresh DB handle)
 *   2. Warm List + Sections HTTP read (`GET /tasks` + `GET /sections`, n = 30, p50/p95)
 *   3. Cross-section task reorder (`POST /tasks/:id/reorder`, n = 20, p50/p95)
 *   4. Bulk edit 50 tasks (`POST /tasks/bulk` set section, n = 5, p50/p95)
 *
 * Usage:
 *   node scripts/bench-stage45.mjs                       # SQLite only
 *   DATABASE_URL=... node scripts/bench-stage45.mjs      # PostgreSQL only
 *   PROOD_BENCH_BOTH=1 DATABASE_URL=... node scripts/bench-stage45.mjs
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

const { createSystemIdGenerator, createWorkUseCases } = await load(
  "packages/application/dist/index.js",
);
const { createBetterAuthAdapter } = await load(
  "packages/integrations/better-auth/dist/index.js",
);
const pg = await load("packages/persistence/postgres/dist/index.js");
const sqlite = await load("packages/persistence/sqlite/dist/index.js");
const {
  createApp,
  createNodeAppListener,
  mountWebShellAssets,
  shutdownServerResources,
} = await load("apps/server/dist/index.js");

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

function summary(values) {
  return {
    samples: values.length,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
  };
}

class CookieJar {
  #cookies = new Map();
  absorb(res) {
    const raw = res.headers.getSetCookie?.() ?? [];
    for (const entry of raw) {
      const pair = entry.split(";")[0];
      const idx = pair.indexOf("=");
      if (idx > 0) this.#cookies.set(pair.slice(0, idx), pair.slice(idx + 1));
    }
  }
  header() {
    return Array.from(this.#cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
}

async function api(baseUrl, path, { method = "GET", json, jar } = {}) {
  const headers = { origin: baseUrl };
  if (jar) headers.cookie = jar.header();
  if (json !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: json !== undefined ? JSON.stringify(json) : undefined,
  });
  jar?.absorb(res);
  const body = await res.json();
  return { status: res.status, body };
}

async function runBench(driver, pgUrl) {
  const tempDir = mkdtempSync(join(tmpdir(), `prood-bench-stage45-${driver}-`));
  const sqlitePath = join(tempDir, "bench.sqlite");
  const pgSchema = `bench_s45_${randomUUID().replaceAll("-", "").slice(0, 14)}`;

  if (driver === "postgres") {
    await pg.createPostgresSchema(pgUrl, pgSchema);
  }

  const openDb = async () =>
    driver === "postgres"
      ? pg.createPostgresDatabase({ connectionString: pgUrl, schema: pgSchema })
      : sqlite.createSqliteDatabase({ filePath: sqlitePath });

  let db = await openDb();
  const ids = createSystemIdGenerator();
  const clock = { now: () => new Date() };
  const secret = "prood-stage45-benchmark-auth-secret-32c";
  const nowIso = new Date().toISOString();
  const actor = {
    userId: ids.next("usr"),
    actorType: "user",
    channel: "web",
  };
  const makeWork = () =>
    createWorkUseCases({ uow: db.uow, idGenerator: ids, clock });
  let work = makeWork();
  let httpServer = null;
  let app = null;

  try {
    await db.migrate();

    const ws1Id = ids.next("wks");
    const ws2Id = ids.next("wks");
    await db.uow.run(async (repos) => {
      await repos.instanceSettings.update({
        signupMode: "allowed_domains",
        allowedDomains: ["example.test"],
        updatedAt: nowIso,
      });
      await repos.users.create({
        id: actor.userId,
        email: "bench45-seed@example.test",
        displayName: "Stage 4.5 Bench Admin",
        createdAt: nowIso,
        isInstanceAdmin: true,
      });
      await repos.workspaces.create({
        id: ws1Id,
        name: "Bench45 WS 1",
        slug: `b45-ws1-${randomUUID().slice(0, 6)}`,
        createdAt: nowIso,
      });
      await repos.workspaces.create({
        id: ws2Id,
        name: "Bench45 WS 2",
        slug: `b45-ws2-${randomUUID().slice(0, 6)}`,
        createdAt: nowIso,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: ws1Id,
        userId: actor.userId,
        role: "admin",
        createdAt: nowIso,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: ws2Id,
        userId: actor.userId,
        role: "admin",
        createdAt: nowIso,
      });
    });

    unwrap(
      await work.updateWorkspaceSettings(actor, ws1Id, {
        devProjectsEnabled: true,
        timezone: "Asia/Tokyo",
      }),
    );

    const projectDefs = [
      { ws: ws1Id, dev: "APP", vis: "workspace", name: "Proj A" },
      { ws: ws1Id, dev: null, vis: "workspace", name: "Proj B" },
      { ws: ws2Id, dev: null, vis: "workspace", name: "Proj C" },
      { ws: ws2Id, dev: null, vis: "private", name: "Proj D" },
    ];

    const projects = [];
    const sectionsByProject = new Map();
    const tasksByProject = new Map();

    for (const def of projectDefs) {
      const p = unwrap(
        await work.createProject(actor, def.ws, {
          name: def.name,
          visibility: def.vis,
          kind: "general",
        }),
      ).project;
      if (def.dev) {
        unwrap(
          await work.enableDevProject(actor, p.id, { prefix: def.dev }),
        );
      }
      projects.push(p);

      const secs = [];
      for (let s = 1; s <= 5; s++) {
        const sec = unwrap(
          await work.createProjectSection(actor, p.id, {
            name: `Section ${s}`,
          }),
        ).section;
        secs.push(sec);
      }
      sectionsByProject.set(p.id, secs);

      const createdTasks = [];
      for (let i = 0; i < 250; i++) {
        const t = unwrap(
          await work.createTask(actor, p.id, {
            sectionId: secs[i % secs.length].id,
            title: `${def.name} Task ${i + 1}`,
          }),
        ).task;
        createdTasks.push(t);
      }
      tasksByProject.set(p.id, createdTasks);
    }

    const targetProject = projects[0];
    const targetSections = sectionsByProject.get(targetProject.id);
    const targetTasks = tasksByProject.get(targetProject.id);

    // 1. Cold List + Sections read on a fresh DB handle
    await db.close();
    db = await openDb();
    work = makeWork();
    const coldStart = performance.now();
    const [coldTasksRes, coldSecsRes] = await Promise.all([
      work.listProjectTasks(actor, targetProject.id, { includeSubtasks: true }),
      work.listProjectSections(actor, targetProject.id),
    ]);
    const coldMs = Number((performance.now() - coldStart).toFixed(2));
    assert.equal(unwrap(coldTasksRes).tasks.length, 250);
    assert.equal(unwrap(coldSecsRes).sections.length, 5);

    // 2. Start HTTP server + Better Auth session for HTTP endpoints
    httpServer = createServer();
    await new Promise((resListen) => httpServer.listen(0, "127.0.0.1", resListen));
    const port = httpServer.address().port;
    const baseURL = `http://127.0.0.1:${port}`;
    const auth = createBetterAuthAdapter({
      db,
      baseURL,
      secret,
      mcpResource: `${baseURL}/mcp`,
      trustedOrigins: [baseURL],
      clock,
    });
    app = createApp({
      clock,
      dbHealth: db,
      auth,
      uow: db.uow,
      idGenerator: ids,
      trustedOrigins: [baseURL],
    });
    mountWebShellAssets(app, resolve(root, "apps/web/dist"));
    httpServer.on("request", createNodeAppListener(app));

    const jar = new CookieJar();
    const signUpRes = await api(baseURL, "/api/auth/sign-up/email", {
      method: "POST",
      jar,
      json: {
        email: "bench45-http@example.test",
        name: "Bench 4.5 HTTP",
        password: "Bench45Password!123",
      },
    });
    assert.equal(signUpRes.status, 200);
    const me = await api(baseURL, "/api/v1/me", { jar });
    assert.equal(me.status, 200);
    await db.uow.run(async (repos) => {
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: ws1Id,
        userId: me.body.user.id,
        role: "admin",
        createdAt: new Date().toISOString(),
      });
    });

    // Warm HTTP List + Sections (n = 30)
    const warmSamples = [];
    for (let i = 0; i < 30; i++) {
      const t0 = performance.now();
      const [tRes, sRes] = await Promise.all([
        api(
          baseURL,
          `/api/v1/projects/${targetProject.id}/tasks?includeSubtasks=true`,
          { jar },
        ),
        api(baseURL, `/api/v1/projects/${targetProject.id}/sections`, { jar }),
      ]);
      const elapsed = performance.now() - t0;
      assert.equal(tRes.status, 200);
      assert.equal(sRes.status, 200);
      warmSamples.push(elapsed);
    }

    // Cross-section reorder (n = 20)
    const reorderSamples = [];
    for (let i = 0; i < 20; i++) {
      const taskToMove = targetTasks[i];
      const nextSec = targetSections[(i + 1) % targetSections.length];
      const t0 = performance.now();
      const res = await api(
        baseURL,
        `/api/v1/tasks/${taskToMove.id}/reorder`,
        {
          method: "POST",
          jar,
          json: { sectionId: nextSec.id },
        },
      );
      const elapsed = performance.now() - t0;
      assert.equal(res.status, 200);
      reorderSamples.push(elapsed);
    }

    // Bulk edit 50 tasks (n = 5)
    const bulkSamples = [];
    const batchIds = targetTasks.slice(50, 100).map((t) => t.id);
    for (let i = 0; i < 5; i++) {
      const sec = targetSections[i % targetSections.length];
      const t0 = performance.now();
      const res = await api(
        baseURL,
        `/api/v1/projects/${targetProject.id}/tasks/bulk`,
        {
          method: "POST",
          jar,
          json: {
            action: "setSection",
            taskIds: batchIds,
            sectionId: sec.id,
            idempotencyKey: randomUUID(),
          },
        },
      );
      const elapsed = performance.now() - t0;
      assert.equal(res.status, 200);
      bulkSamples.push(elapsed);
    }

    return {
      driver,
      dataset: {
        workspaces: 2,
        projects: 4,
        sections: 20,
        tasks: 1000,
      },
      initialSectionListColdMs: coldMs,
      initialSectionListWarmHttp: summary(warmSamples),
      crossSectionReorderHttp: summary(reorderSamples),
      bulkEdit50TasksHttp: summary(bulkSamples),
    };
  } finally {
    if (httpServer) {
      await shutdownServerResources({
        server: httpServer,
        closeDb: () => Promise.resolve(),
        timeoutMs: 3000,
      }).catch(() => {});
    }
    await db.close().catch(() => {});
    if (driver === "postgres") {
      await pg.dropPostgresSchema(pgUrl, pgSchema).catch(() => {});
    }
    rmSync(tempDir, { recursive: true, force: true });
  }
}

const pgUrl = process.env.DATABASE_URL;
const both = process.env.PROOD_BENCH_BOTH === "1";
const results = [];

if (both && pgUrl) {
  results.push(await runBench("sqlite", pgUrl));
  results.push(await runBench("postgres", pgUrl));
} else if (pgUrl) {
  results.push(await runBench("postgres", pgUrl));
} else {
  results.push(await runBench("sqlite", ""));
}

console.log(JSON.stringify({ stage: "4.5", results }, null, 2));
