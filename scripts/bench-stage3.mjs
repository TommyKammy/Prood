/**
 * Stage 3 Exit Benchmark Runner (`docs/benchmarks.md`, PR 22).
 *
 * Fixed dataset:
 *   - 2 workspaces
 *   - 4 projects (general + development, workspace + private visibility)
 *   - 1,000 tasks + 300 notes (Japanese / English / NFKC / deleted / private)
 *
 * Measures separately on SQLite (file + WAL) and PostgreSQL (isolated schema):
 *   1. Initial display latency (Cold first read on a fresh DB handle vs Warm p50/p95)
 *   2. Cross-entity search (Japanese partial match, NFKC, exact issue key, note body)
 *      with SQLite FTS5 / PostgreSQL pg_trgm + tsvector index usage evidence
 *   3. Nobita note save HTTP response (create / update p50/p95)
 *
 * Usage:
 *   node scripts/bench-stage3.mjs                       # SQLite only
 *   DATABASE_URL=... node scripts/bench-stage3.mjs      # PostgreSQL only
 *   PROOD_BENCH_BOTH=1 DATABASE_URL=... node scripts/bench-stage3.mjs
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
  createSystemIdGenerator,
  createWorkUseCases,
} = await load("packages/application/dist/index.js");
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

async function runBench(driver, pgUrl) {
  const tempDir = mkdtempSync(join(tmpdir(), `prood-bench-stage3-${driver}-`));
  const sqlitePath = join(tempDir, "bench.sqlite");
  const pgSchema = `bench_s3_${randomUUID().replaceAll("-", "").slice(0, 14)}`;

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
  const secret = "prood-stage3-benchmark-auth-secret-32chars";
  const nowIso = new Date().toISOString();
  const actor = {
    userId: ids.next("usr"),
    actorType: "user",
    channel: "web",
  };
  const makeWork = () =>
    createWorkUseCases({ uow: db.uow, idGenerator: ids, clock });
  let work = makeWork();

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
        email: "bench-stage3@example.test",
        displayName: "Stage 3 Bench Admin",
        createdAt: nowIso,
        isInstanceAdmin: true,
      });
      await repos.workspaces.create({
        id: ws1Id,
        name: "Stage 3 Bench WS 1",
        slug: "bench-stage3-ws-1",
        createdAt: nowIso,
      });
      await repos.workspaces.create({
        id: ws2Id,
        name: "Stage 3 Bench WS 2",
        slug: "bench-stage3-ws-2",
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
    unwrap(
      await work.updateWorkspaceSettings(actor, ws2Id, {
        devProjectsEnabled: false,
        timezone: "UTC",
      }),
    );

    const projectDefs = [
      { ws: ws1Id, name: "Stage3 Core Dev", visibility: "workspace", dev: "APP" },
      { ws: ws1Id, name: "Stage3 Private General", visibility: "private", dev: null },
      { ws: ws2Id, name: "Stage3 Platform", visibility: "workspace", dev: null },
      { ws: ws2Id, name: "Stage3 Roadmap Private", visibility: "private", dev: null },
    ];
    const projects = [];
    for (const def of projectDefs) {
      const project = unwrap(
        await work.createProject(actor, def.ws, {
          name: def.name,
          visibility: def.visibility,
          kind: "general",
        }),
      ).project;
      if (def.dev) {
        unwrap(
          await work.enableDevProject(actor, project.id, { prefix: def.dev }),
        );
      }
      projects.push(project);
    }

    // One keyed task (exact key benchmark) before bulk direct inserts.
    const keyedTask = unwrap(
      await work.createTask(actor, projects[0].id, {
        title: "Keyed exact search task",
        description: "APP key exact benchmark",
      }),
    ).task;

    const deletedTaskIds = [];
    const createdNotes = [];
    let taskSeq = 0;
    await db.uow.run(async (repos) => {
      for (let pIdx = 0; pIdx < projects.length; pIdx += 1) {
        const project = projects[pIdx];
        // Project 0 already has the keyed task; keep the fixed total at 1,000.
        const bulkTaskCount = pIdx === 0 ? 249 : 250;
        for (let i = 0; i < bulkTaskCount; i += 1) {
          taskSeq += 1;
          const taskId = ids.next("tsk");
          let title = `Bench English task ${taskSeq}`;
          let description = `body keyword task ${taskSeq}`;
          if (taskSeq % 10 === 0) {
            title = `日本語タスク ${taskSeq}`;
            description = `本文の日本語検索キーワード ${taskSeq}`;
          } else if (taskSeq % 37 === 0) {
            title = `ＡＢＣ全角タスク ${taskSeq}`;
            description = `NFKC 検索対象 ${taskSeq}`;
          }
          await repos.tasks.create({
            id: taskId,
            workspaceId: project.workspaceId,
            projectId: project.id,
            parentTaskId: null,
            statusId: null,
            title,
            description,
            assigneeId: null,
            createdBy: actor.userId,
            dueOn: null,
            position: i,
            createdAt: new Date(Date.parse(nowIso) + taskSeq * 1000).toISOString(),
          });
          if (taskSeq % 50 === 0) {
            deletedTaskIds.push(taskId);
          }
        }
      }

      for (let i = 0; i < 300; i += 1) {
        const project = projects[i % projects.length];
        const noteId = ids.next("not");
        const title =
          i % 9 === 0 ? `日本語ノート ${i}` : `Bench note ${i}`;
        const searchText =
          i % 9 === 0
            ? `ノート本文の検索キーワード ${i}`
            : `note body keyword ${i}`;
        await repos.notes.create({
          id: noteId,
          workspaceId: project.workspaceId,
          projectId: project.id,
          title,
          icon: null,
          docJson: JSON.stringify({
            version: 1,
            id: noteId,
            title,
            blocks: [],
          }),
          searchText,
          createdBy: actor.userId,
          createdAt: new Date(Date.parse(nowIso) + i * 1000).toISOString(),
        });
        createdNotes.push(noteId);
      }
      await repos.tasks.softDeleteSubtree(
        deletedTaskIds,
        new Date().toISOString(),
        "dlbatch000000000000000000000",
      );
    });

    // --- 1. Initial task display (Cold fresh handle + Warm p50/p95) ---
    await db.close();
    db = await openDb();
    work = makeWork();
    const coldStart = performance.now();
    const coldList = unwrap(
      await work.listProjectTasks(actor, projects[0].id, {
        includeSubtasks: true,
      }),
    );
    const initialTaskDisplayColdMs = Number(
      (performance.now() - coldStart).toFixed(2),
    );
    assert.ok(coldList.tasks.length >= 200);
    const displayWarm = [];
    for (let i = 0; i < 30; i += 1) {
      const t0 = performance.now();
      const res = unwrap(
        await work.listProjectTasks(actor, projects[0].id, {
          includeSubtasks: true,
        }),
      );
      assert.ok(res.tasks.length >= 200);
      displayWarm.push(performance.now() - t0);
    }

    // --- 2. Cross-entity search (Cold + Warm per query) ---
    async function measureSearch(query, options = {}) {
      await db.close();
      db = await openDb();
      work = makeWork();
      const coldStartAt = performance.now();
      const coldResult = unwrap(
        await work.searchWorkspace(actor, ws1Id, {
          query,
          limit: 20,
          ...options,
        }),
      );
      const coldMs = Number((performance.now() - coldStartAt).toFixed(2));
      const warm = [];
      for (let i = 0; i < 20; i += 1) {
        const t0 = performance.now();
        unwrap(
          await work.searchWorkspace(actor, ws1Id, {
            query,
            limit: 20,
            ...options,
          }),
        );
        warm.push(performance.now() - t0);
      }
      return { coldMs, warm, resultCount: coldResult.items.length };
    }

    const japanese = await measureSearch("日本語");
    const nfkc = await measureSearch("ＡＢＣ");
    const keyExact = await measureSearch(keyedTask.issueKey ?? "APP-1", {
      types: ["task"],
    });
    const noteBody = await measureSearch("ノート本文", { types: ["note"] });

    let indexEvidence;
    if (driver === "sqlite") {
      const plan = await db.kysely.executeQuery({
        sql: "EXPLAIN QUERY PLAN SELECT id FROM tasks WHERE rowid IN (SELECT rowid FROM tasks_fts WHERE tasks_fts MATCH ?)",
        parameters: ['"日本語"'],
        query: { kind: "RawNode", sqlFragments: [""], parameters: [] },
      });
      indexEvidence = {
        ftsTables: ["tasks_fts", "notes_fts"],
        taskPlan: plan.rows.map((row) => row.detail),
        ftsIndexUsed: plan.rows.some((row) =>
          String(row.detail).includes("tasks_fts"),
        ),
      };
    } else {
      const ext = await db.kysely.executeQuery({
        sql: "SELECT e.extname, n.nspname AS schema_name FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_trgm'",
        parameters: [],
        query: { kind: "RawNode", sqlFragments: [""], parameters: [] },
      });
      const indexes = await db.kysely.executeQuery({
        sql: "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND indexname LIKE '%_search_%' ORDER BY indexname",
        parameters: [],
        query: { kind: "RawNode", sqlFragments: [""], parameters: [] },
      });
      const plan = await db.kysely.transaction().execute(async (trx) => {
        await trx.executeQuery({
          sql: "SET LOCAL enable_seqscan = off",
          parameters: [],
          query: { kind: "RawNode", sqlFragments: [""], parameters: [] },
        });
        return trx.executeQuery({
          sql: "EXPLAIN SELECT id FROM tasks WHERE search_title_norm LIKE '%日本語%'",
          parameters: [],
          query: { kind: "RawNode", sqlFragments: [""], parameters: [] },
        });
      });
      indexEvidence = {
        pgTrgmSchema: ext.rows[0]?.schema_name ?? null,
        indexes: indexes.rows.map((row) => row.indexname),
        taskPlan: plan.rows.map((row) => row["QUERY PLAN"]),
        trgmIndexUsed: plan.rows.some((row) =>
          String(row["QUERY PLAN"]).includes("tasks_search_title_trgm_idx"),
        ),
      };
    }

    // --- 3. Nobita note save HTTP response (create / update) ---
    const httpServer = createServer();
    await new Promise((res) => httpServer.listen(0, "127.0.0.1", res));
    const address = httpServer.address();
    const port = address.port;
    const baseURL = `http://127.0.0.1:${port}`;
    const auth = createBetterAuthAdapter({
      db,
      baseURL,
      secret,
      mcpResource: `${baseURL}/mcp`,
      trustedOrigins: [baseURL],
      clock,
    });
    const app = createApp({
      clock,
      dbHealth: db,
      auth,
      uow: db.uow,
      idGenerator: ids,
      trustedOrigins: [baseURL],
    });
    mountWebShellAssets(app, resolve(root, "apps/web/dist"));
    httpServer.on("request", createNodeAppListener(app));

    const signUpRes = await fetch(`${baseURL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: baseURL },
      body: JSON.stringify({
        email: "bench-stage3-http@example.test",
        name: "Bench Stage3 HTTP",
        password: "BenchStage3Password!123",
      }),
    });
    assert.equal(signUpRes.status, 200);
    const cookieHeader = signUpRes.headers
      .getSetCookie()
      .map((cookie) => cookie.split(";")[0])
      .join("; ");
    const me = await (
      await fetch(`${baseURL}/api/v1/me`, {
        headers: { cookie: cookieHeader },
      })
    ).json();
    await db.uow.run((repos) =>
      repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: ws1Id,
        userId: me.user.id,
        role: "member",
        createdAt: new Date().toISOString(),
      }),
    );

    const createSamples = [];
    const updateSamples = [];
    const createdNoteIds = [];
    for (let i = 0; i < 20; i += 1) {
      const t0 = performance.now();
      const res = await fetch(
        `${baseURL}/api/v1/workspaces/${ws1Id}/notes`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: baseURL,
            cookie: cookieHeader,
            "idempotency-key": `bench-note-create-${i}-${randomUUID()}`,
          },
          body: JSON.stringify({
            projectId: projects[0].id,
            title: `Nobita save bench ${i}`,
            docJson: JSON.stringify({
              version: 1,
              id: `bench-note-${i}`,
              title: `Nobita save bench ${i}`,
              blocks: [
                {
                  id: `bench-block-${i}`,
                  type: "paragraph",
                  text: [{ text: "Nobita save benchmark body" }],
                  props: {},
                  children: [],
                },
              ],
            }),
          }),
        },
      );
      assert.equal(res.status, 201);
      const json = await res.json();
      createdNoteIds.push(json.note.id);
      createSamples.push(performance.now() - t0);
    }

    for (let i = 0; i < 20; i += 1) {
      const noteId = createdNoteIds[i % createdNoteIds.length];
      const t0 = performance.now();
      const res = await fetch(`${baseURL}/api/v1/notes/${noteId}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          origin: baseURL,
          cookie: cookieHeader,
          "idempotency-key": `bench-note-update-${i}-${randomUUID()}`,
        },
        body: JSON.stringify({
          title: `Nobita save bench updated ${i}`,
          expectedVersion: 1,
        }),
      });
      assert.equal(res.status, 200);
      await res.json();
      updateSamples.push(performance.now() - t0);
    }

    await shutdownServerResources({
      server: httpServer,
      closeDb: () => Promise.resolve(),
      timeoutMs: 3000,
    });

    return {
      driver,
      dataset: {
        workspaces: 2,
        projects: 4,
        tasks: 1000,
        notes: 300,
        keyedTask: keyedTask.issueKey,
        deletedTasks: deletedTaskIds.length,
      },
      initialTaskDisplayMs: {
        cold: initialTaskDisplayColdMs,
        warm: summary(displayWarm),
      },
      crossSearchMs: {
        japanesePartial: {
          cold: japanese.coldMs,
          warm: summary(japanese.warm),
          results: japanese.resultCount,
        },
        nfkcFullWidth: {
          cold: nfkc.coldMs,
          warm: summary(nfkc.warm),
          results: nfkc.resultCount,
        },
        exactIssueKey: {
          cold: keyExact.coldMs,
          warm: summary(keyExact.warm),
          results: keyExact.resultCount,
        },
        noteBody: {
          cold: noteBody.coldMs,
          warm: summary(noteBody.warm),
          results: noteBody.resultCount,
        },
      },
      indexEvidence,
      noteSaveHttpMs: {
        create: summary(createSamples),
        update: summary(updateSamples),
      },
    };
  } finally {
    await db.close().catch(() => undefined);
    if (driver === "postgres") {
      await pg.dropPostgresSchema(pgUrl, pgSchema).catch(() => undefined);
    }
    rmSync(tempDir, { recursive: true, force: true });
  }
}

const results = [];
if (process.env.PROOD_BENCH_BOTH === "1") {
  results.push(await runBench("sqlite", null));
  if (!process.env.DATABASE_URL) {
    throw new Error("DATABASE_URL is required when PROOD_BENCH_BOTH=1");
  }
  results.push(await runBench("postgres", process.env.DATABASE_URL));
} else if (process.env.DATABASE_URL) {
  results.push(await runBench("postgres", process.env.DATABASE_URL));
} else {
  results.push(await runBench("sqlite", null));
}

console.log(
  JSON.stringify(
    { measuredAt: new Date().toISOString(), results },
    null,
    2,
  ),
);
