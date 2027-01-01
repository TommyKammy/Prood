import { fixtureWrite } from "../fixture-submission.js";
import { grantTestClient } from "../grant-mcp.js";
import { runJournaledRestoreCli } from "../journaled-restore.js";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  createSystemIdGenerator,
  createWorkUseCases,
  type WorkUseCaseResult,
} from "@prood/application";
import {
  CONTRACT_VERSION,
  MCP_READ_SCOPE,
  type DbDriverKind,
  type MeResponse,
  type SearchNotesResponse,
  type TaskSearchResponse,
  type WorkspaceSearchResponse,
} from "@prood/contracts";
import {
  normalizeSearchText,
  type AuditActorContext,
  type NoteId,
  type ProjectId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createProodMcpServer } from "@prood/integration-mcp-sdk";
import {
  parseBackupKeyMaterial,
  type KyselyBackedDatabaseClient,
  type MigrationDefinition,
} from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
  exportPostgresSchemaSnapshot,
  importPostgresSchemaSnapshot,
  POSTGRES_MIGRATIONS,
} from "@prood/persistence-postgres";
import {
  backupSqliteDatabase,
  createSqliteDatabase,
  restoreSqliteDatabase,
  SQLITE_MIGRATIONS,
} from "@prood/persistence-sqlite";
import {
  createApp,
  createNodeAppListener,
  mountWebShellAssets,
} from "@prood/server";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const AUTH_SECRET = "prood-stage3-22-search-secret-at-least-32-chars";
const PASSWORD = "SearchPassword123!";
const baseMigrations: readonly MigrationDefinition[] =
  targetDb === "sqlite" ? SQLITE_MIGRATIONS : POSTGRES_MIGRATIONS;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

class CookieJar {
  private readonly cookies = new Map<string, string>();

  updateFrom(res: Response): void {
    for (const header of res.headers.getSetCookie()) {
      const first = header.split(";")[0];
      if (!first) continue;
      const eq = first.indexOf("=");
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
      if (value === "") this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }

  toHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }
}

interface DbHandle {
  db: KyselyBackedDatabaseClient;
  tempDir: string | null;
  pgSchema: string | null;
}

async function openIsolatedDb(options?: {
  targetVersion?: number;
  existing?: DbHandle;
}): Promise<DbHandle> {
  if (targetDb === "sqlite") {
    const tempDir = options?.existing?.tempDir ?? mkdtempSync(join(tmpdir(), "prood-22-sqlite-"));
    if (!options?.existing) {
      cleanups.push(() => rmSync(tempDir, { recursive: true, force: true }));
    }
    const migrations =
      options?.targetVersion !== undefined
        ? baseMigrations.filter((m) => m.version <= options.targetVersion!)
        : undefined;
    const db = createSqliteDatabase({
      filePath: join(tempDir, "search.sqlite"),
      ...(migrations ? { migrations } : {}),
    });
    cleanups.push(() => db.close());
    return { db, tempDir, pgSchema: null };
  }

  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL must be set when PROOD_TEST_DB=postgres");
  const schema =
    options?.existing?.pgSchema ??
    `prood_22_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
  if (!options?.existing) {
    await createPostgresSchema(url, schema);
    cleanups.push(() => dropPostgresSchema(url, schema).catch(() => undefined));
  }
  const migrations =
    options?.targetVersion !== undefined
      ? baseMigrations.filter((m) => m.version <= options.targetVersion!)
      : undefined;
  const db = createPostgresDatabase({
    connectionString: url,
    schema,
    ...(migrations ? { migrations } : {}),
  });
  cleanups.push(() => db.close());
  return { db, tempDir: null, pgSchema: schema };
}

interface Harness {
  db: KyselyBackedDatabaseClient;
  work: ReturnType<typeof createWorkUseCases>;
  actor: AuditActorContext;
  admin: { userId: UserId; jar: CookieJar };
  viewer: { userId: UserId; jar: CookieJar };
  privateMember: { userId: UserId; jar: CookieJar };
  workspaceId: WorkspaceId;
  publicProjectId: ProjectId;
  privateProjectId: ProjectId;
  devProjectId: ProjectId;
  sourcePath: string | null;
  pgSchema: string | null;
  ids: ReturnType<typeof createSystemIdGenerator>;
  clock: { now: () => Date };
  app: ReturnType<typeof createApp>;
  requestAs(
    jar: CookieJar,
    path: string,
    init?: { method?: string; json?: unknown },
  ): Promise<Response>;
}

function unwrap<T>(result: WorkUseCaseResult<T>): T {
  if (!result.ok) {
    throw new Error(JSON.stringify(result));
  }
  return result.data;
}

async function signUp(
  app: ReturnType<typeof createApp>,
  email: string,
  name: string,
): Promise<{ userId: UserId; jar: CookieJar }> {
  const res = await app.request("http://prood.test/api/auth/sign-up/email", {
    method: "POST",
    headers: { origin: "http://prood.test", "content-type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD, name }),
  });
  expect(res.status).toBe(200);
  const jar = new CookieJar();
  jar.updateFrom(res);
  const meRes = await app.request("http://prood.test/api/v1/me", {
    headers: { cookie: jar.toHeader() },
  });
  expect(meRes.status).toBe(200);
  const me = (await meRes.json()) as MeResponse;
  return { userId: me.user.id, jar };
}

async function createHarness(): Promise<Harness> {
  const handle = await openIsolatedDb();
  const db = handle.db;
  await db.migrate();
  const ids = createSystemIdGenerator();
  let tick = Date.parse("2026-12-03T09:00:00.000Z");
  const clock = {
    now: () => {
      tick += 1000;
      return new Date(tick);
    },
  };
  await db.uow.run(async (repos) => {
    await repos.instanceSettings.update({
      signupMode: "allowed_domains",
      allowedDomains: ["example.com"],
      updatedAt: clock.now().toISOString(),
    });
  });

  const auth = createBetterAuthAdapter({
    db,
    secret: AUTH_SECRET,
    baseURL: "http://prood.test",
    trustedOrigins: ["http://prood.test"],
  });
  const app = createApp({
    clock,
    dbHealth: { driver: targetDb as DbDriverKind, ping: async () => ({ ok: true }) },
    auth,
    uow: db.uow,
    idGenerator: ids,
    trustedOrigins: ["http://prood.test"],
  });
  const work = createWorkUseCases({ uow: db.uow, idGenerator: ids, clock });

  const admin = await signUp(app, "admin@example.com", "Admin");
  const viewer = await signUp(app, "viewer@example.com", "Viewer");
  const privateMember = await signUp(app, "private@example.com", "Private Member");
  await db.uow.run(async (repos) => {
    await repos.users.setInstanceAdmin(
      admin.userId,
      true,
      clock.now().toISOString(),
    );
  });

  const actor: AuditActorContext = {
    userId: admin.userId,
    actorType: "user",
    channel: "web",
  };
  const workspace = unwrap(
    await work.createWorkspace(actor, { name: "Search Contract WS" }),
  ).workspace;
  unwrap(
    await work.updateWorkspaceSettings(actor, workspace.id, {
      expectedUpdatedAt: unwrap(await work.getWorkspaceSettings(actor, workspace.id)).settings.updatedAt,
      devProjectsEnabled: true,
    }),
  );

  await db.uow.run(async (repos) => {
    const nowIso = clock.now().toISOString();
    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId: workspace.id,
      userId: viewer.userId,
      role: "viewer",
      createdAt: nowIso,
    });
    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId: workspace.id,
      userId: privateMember.userId,
      role: "member",
      createdAt: nowIso,
    });
  });

  const publicProject = unwrap(
    await work.createProject(actor, workspace.id, {
      name: "Public Search",
      visibility: "workspace",
      kind: "general",
    }),
  ).project;
  const privateProject = unwrap(
    await work.createProject(actor, workspace.id, {
      name: "Private Search",
      visibility: "private",
      kind: "general",
    }),
  ).project;
  await db.uow.run(async (repos) => {
    await repos.projects.upsertMembership({
      id: ids.next("mbr"),
      projectId: privateProject.id,
      userId: privateMember.userId,
      role: "member",
      createdAt: clock.now().toISOString(),
    });
  });
  const devProject = unwrap(
    await work.createProject(actor, workspace.id, {
      name: "Dev Search",
      visibility: "workspace",
      kind: "general",
    }),
  ).project;
  unwrap(
    await work.enableDevProject(actor, devProject.id, {
      prefix: "APP",
      startStatusId: devProject.statuses[0]!.id,
    }),
  );

  const requestAs = async (
    jar: CookieJar,
    path: string,
    init: { method?: string; json?: unknown } = {},
  ): Promise<Response> =>
    app.request(`http://prood.test${path}`, fixtureWrite(path, {
      method: init.method ?? "GET",
      headers: {
        origin: "http://prood.test",
        cookie: jar.toHeader(),
        ...(init.json !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : {}),
    }));

  return {
    db,
    work,
    actor,
    admin,
    viewer,
    privateMember,
    workspaceId: workspace.id,
    publicProjectId: publicProject.id,
    privateProjectId: privateProject.id,
    devProjectId: devProject.id,
    sourcePath: handle.tempDir ? join(handle.tempDir, "search.sqlite") : null,
    pgSchema: handle.pgSchema,
    ids,
    clock,
    app,
    requestAs,
  };
}

async function createTask(
  h: Harness,
  projectId: string,
  title: string,
  description = "",
): Promise<TaskPublicId> {
  return unwrap(
    await h.work.createTask(h.actor, projectId as never, {
      title,
      description,
    }),
  ).task.id;
}

async function createNote(
  h: Harness,
  input: {
    projectId: string | null;
    title: string;
    searchText: string;
    deletedAt?: string;
  },
): Promise<NoteId> {
  const id = h.ids.next("not");
  const nowIso = h.clock.now().toISOString();
  await h.db.uow.run(async (repos) => {
    await repos.notes.create({
      id,
      workspaceId: h.workspaceId,
      projectId: input.projectId as never,
      title: input.title,
      icon: null,
      docJson: JSON.stringify({ version: 1, id, title: input.title, blocks: [] }),
      searchText: input.searchText,
      createdBy: h.actor.userId,
      createdAt: nowIso,
    });
    if (input.deletedAt) {
      const deleted = await repos.notes.softDelete({
        id,
        updatedBy: h.actor.userId,
        deletedAt: input.deletedAt,
      });
      expect(deleted.ok).toBe(true);
    }
  });
  return id;
}

async function search(
  h: Harness,
  actor: AuditActorContext,
  input: {
    query: string;
    types?: string[];
    projectId?: string;
    limit?: number;
  },
): Promise<WorkspaceSearchResponse> {
  return unwrap(
    await h.work.searchWorkspace(actor, h.workspaceId, input),
  );
}

async function seedSearchDataset(h: Harness) {
  const exactTitleId = await createTask(h, h.publicProjectId, "Search Alpha");
  const prefixId = await createTask(
    h,
    h.publicProjectId,
    "Search Alpha Plus",
  );
  const titleMatchId = await createTask(
    h,
    h.publicProjectId,
    "Before Search Alpha After",
  );
  const bodyId = await createTask(
    h,
    h.publicProjectId,
    "Unrelated task",
    "contains Search Alpha in the body",
  );
  const japaneseTitleId = await createTask(
    h,
    h.publicProjectId,
    "日本語検索テスト",
  );
  const japaneseBodyId = await createTask(
    h,
    h.publicProjectId,
    "別のタスク",
    "本文に日本語検索があります",
  );
  const nfkcId = await createTask(h, h.publicProjectId, "ABC 全角テスト");
  const deletedId = await createTask(
    h,
    h.publicProjectId,
    "Search Alpha Deleted",
  );
  await h.db.uow.run(async (repos) => {
    await repos.tasks.softDeleteSubtree(
      [deletedId],
      h.clock.now().toISOString(),
      "dlbatch000000000000000000000",
    );
  });

  const devTaskId = unwrap(
    await h.work.createTask(h.actor, h.devProjectId as never, {
      title: "Deployment Runbook",
    }),
  ).task.id;
  const devKey = unwrap(
    await h.work.getTask(h.actor, devTaskId, {
      workspaceId: h.workspaceId,
    }),
  ).task.issueKey;
  expect(devKey).toMatch(/^APP-\d+$/);
  unwrap(
    await h.work.updateDevProjectSettings(h.actor, h.devProjectId as never, {
      expectedUpdatedAt: unwrap(await h.work.getProjectDevSettings(h.actor, h.devProjectId as never)).dev!.updatedAt,
      prefix: "NEW",
    }),
  );

  const privateTaskId = await createTask(
    h,
    h.privateProjectId,
    "秘密の検索対象タスク",
    "confidential body",
  );

  const japaneseNoteId = await createNote(h, {
    projectId: h.publicProjectId,
    title: "ノート検索メモ",
    searchText: "日本語ノート本文のキーワード",
  });
  const deletedNoteId = await createNote(h, {
    projectId: h.publicProjectId,
    title: "削除済みノート検索",
    searchText: "deleted note body",
    deletedAt: h.clock.now().toISOString(),
  });
  const privateNoteId = await createNote(h, {
    projectId: h.privateProjectId,
    title: "秘密のノート",
    searchText: "confidential note",
  });

  return {
    exactTitleId,
    prefixId,
    titleMatchId,
    bodyId,
    japaneseTitleId,
    japaneseBodyId,
    nfkcId,
    deletedId,
    devTaskId,
    devKey: devKey!,
    privateTaskId,
    japaneseNoteId,
    deletedNoteId,
    privateNoteId,
  };
}

describe(`Stage 3 PR 22 search / FTS contracts (${targetDb})`, () => {
  it("upgrades v19 -> v20 and backfills NFKC search columns on both tasks and notes", async () => {
    const base = await openIsolatedDb({ targetVersion: 19 });
    await base.db.migrate();
    const ids = createSystemIdGenerator();
    const workspaceId = ids.next("wks");
    const projectId = ids.next("prj");
    const taskId = ids.next("tsk");
    const noteId = ids.next("not");
    const nowIso = "2026-12-03T00:00:00.000Z";
    await base.db.kysely
      .insertInto("workspaces")
      .values({
        id: workspaceId,
        slug: `v19-ws-${Date.now().toString(36)}`,
        name: "V19 WS",
        created_at: nowIso,
        updated_at: nowIso,
      })
      .execute();
    await base.db.kysely
      .insertInto("projects")
      .values({
        id: projectId,
        workspace_id: workspaceId,
        kind: "general",
        visibility: "workspace",
        name: "V19 Project",
        description: "",
        created_at: nowIso,
        updated_at: nowIso,
      })
      .execute();
    await base.db.kysely
      .insertInto("tasks")
      .values({
        id: taskId,
        workspace_id: workspaceId,
        project_id: projectId,
        parent_task_id: null,
        status_id: null,
        title: "旧バージョンのＡＢＣタスク",
        description: "本文キーワード",
        assignee_id: null,
        created_by: null,
        due_on: null,
        completed_at: null,
        position: 0,
        created_at: nowIso,
        updated_at: nowIso,
      })
      .execute();
    await base.db.kysely
      .insertInto("notes")
      .values({
        id: noteId,
        workspace_id: workspaceId,
        project_id: projectId,
        title: "旧ノート ＦＴＳ",
        icon: null,
        doc_json: "{}",
        search_text: "旧ノート本文",
        version: 1,
        created_by: null,
        updated_by: null,
        created_at: nowIso,
        updated_at: nowIso,
        deleted_at: null,
      })
      .execute();

    const upgraded = await openIsolatedDb({ existing: base });
    const result = await upgraded.db.migrate();
    expect(result.appliedVersions).toContain(20);

    const rows = await upgraded.db.uow.run(async (repos) => ({
      task: await repos.tasks.findById(taskId),
      note: await repos.notes.findById(noteId),
      tasks: await repos.tasks.searchInWorkspace({
        workspaceId,
        allowedProjectIds: [projectId],
        query: "ＡＢＣ",
        limit: 10,
      }),
      notes: await repos.notes.searchVisible({
        workspaceId,
        allowedProjectIds: [projectId],
        query: "ｆｔｓ",
        limit: 10,
      }),
    }));
    expect(rows.task?.title).toBe("旧バージョンのＡＢＣタスク");
    expect(rows.task?.id).toBe(taskId);
    expect(rows.note?.id).toBe(noteId);
    expect(rows.tasks.map((task) => task.id)).toEqual([taskId]);
    expect(rows.notes.map((note) => note.id)).toEqual([noteId]);

    const stored = await upgraded.db.uow.run(async (repos) => ({
      task: await repos.tasks.findById(taskId),
    }));
    expect(normalizeSearchText(stored.task!.title)).toBe(
      "旧バージョンのabcタスク",
    );
  });

  it("creates SQLite FTS5 external-content tables/triggers or PostgreSQL pg_trgm + tsvector indexes", async () => {
    const h = await createHarness();
    const data = await seedSearchDataset(h);

    if (targetDb === "sqlite") {
      const objects = await h.db.kysely.executeQuery<{
        name: string;
        type: string;
        sql: string;
      }>({
        sql: "SELECT name, type, sql FROM sqlite_master WHERE name IN ('tasks_fts','notes_fts','tasks_fts_ai','tasks_fts_ad','tasks_fts_au','notes_fts_ai','notes_fts_ad','notes_fts_au') ORDER BY name",
        parameters: [],
        query: { kind: "RawNode", sqlFragments: [""], parameters: [] },
      } as never);
      expect(objects.rows.map((row) => row.name)).toEqual([
        "notes_fts",
        "notes_fts_ad",
        "notes_fts_ai",
        "notes_fts_au",
        "tasks_fts",
        "tasks_fts_ad",
        "tasks_fts_ai",
        "tasks_fts_au",
      ]);
      const virtualTableSql = objects.rows
        .filter((row) => row.type === "table")
        .map((row) => row.sql)
        .join("\n");
      expect(virtualTableSql).toContain("content='tasks'");
      expect(virtualTableSql).toContain("content='notes'");
      expect(virtualTableSql).toContain("tokenize='trigram'");

      const taskPlan = await h.db.kysely.executeQuery<{ detail: string }>({
        sql: "EXPLAIN QUERY PLAN SELECT id FROM tasks WHERE rowid IN (SELECT rowid FROM tasks_fts WHERE tasks_fts MATCH ?)",
        parameters: ["\"日本語\""],
        query: { kind: "RawNode", sqlFragments: [""], parameters: [] },
      } as never);
      expect(
        taskPlan.rows.map((row) => row.detail).join("\n"),
      ).toContain("tasks_fts");
    } else {
      const extension = await h.db.kysely.executeQuery<{
        extname: string;
        schema_name: string;
      }>({
        sql: "SELECT e.extname, n.nspname AS schema_name FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace WHERE e.extname = 'pg_trgm'",
        parameters: [],
        query: { kind: "RawNode", sqlFragments: [""], parameters: [] },
      } as never);
      expect(extension.rows[0]?.extname).toBe("pg_trgm");

      const indexes = await h.db.kysely.executeQuery<{
        indexname: string;
        indexdef: string;
      }>({
        sql: "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = ANY($1::text[]) ORDER BY indexname",
        parameters: [
          [
            "tasks_search_title_trgm_idx",
            "tasks_search_body_trgm_idx",
            "notes_search_title_trgm_idx",
            "notes_search_body_trgm_idx",
            "tasks_search_tsv_idx",
            "notes_search_tsv_idx",
          ],
        ],
        query: { kind: "RawNode", sqlFragments: [""], parameters: [] },
      } as never);
      expect(indexes.rows.map((row) => row.indexname)).toEqual([
        "notes_search_body_trgm_idx",
        "notes_search_title_trgm_idx",
        "notes_search_tsv_idx",
        "tasks_search_body_trgm_idx",
        "tasks_search_title_trgm_idx",
        "tasks_search_tsv_idx",
      ]);
      const defs = indexes.rows.map((row) => row.indexdef).join("\n");
      expect(defs).toContain("gin_trgm_ops");
      expect(defs).toContain("to_tsvector");

      await h.db.kysely.transaction().execute(async (trx) => {
        await trx.executeQuery({
          sql: "SET LOCAL enable_seqscan = off",
          parameters: [],
          query: { kind: "RawNode", sqlFragments: [""], parameters: [] },
        } as never);
        const trgmPlan = await trx.executeQuery<{ "QUERY PLAN": string }>({
          sql: "EXPLAIN SELECT id FROM tasks WHERE search_title_norm LIKE '%search alpha%'",
          parameters: [],
          query: { kind: "RawNode", sqlFragments: [""], parameters: [] },
        } as never);
        expect(
          trgmPlan.rows.map((row) => row["QUERY PLAN"]).join("\n"),
        ).toMatch(/tasks_search_title_trgm_idx|Bitmap Index Scan/);
        const tsvPlan = await trx.executeQuery<{ "QUERY PLAN": string }>({
          sql: "EXPLAIN SELECT id FROM tasks WHERE to_tsvector('simple', left(search_title_norm || ' ' || search_body_norm, 131072)) @@ plainto_tsquery('simple', 'search')",
          parameters: [],
          query: { kind: "RawNode", sqlFragments: [""], parameters: [] },
        } as never);
        expect(
          tsvPlan.rows.map((row) => row["QUERY PLAN"]).join("\n"),
        ).toContain("tasks_search_tsv_idx");
      });
    }

    expect(data.exactTitleId).toMatch(/^tsk_/);
  });

  it("returns deterministic cross-entity ranking for exact ID/key/title/prefix/body and NFKC", async () => {
    const h = await createHarness();
    const data = await seedSearchDataset(h);

    const byTitle = await search(h, h.actor, { query: "Search Alpha" });
    const activeMatches = byTitle.items.filter(
      (item) => item.entityType === "task",
    );
    expect(activeMatches.map((item) => item.matchField)).toEqual([
      "title_exact",
      "title_prefix",
      "title_match",
      "body_match",
    ]);
    expect(activeMatches.map((item) => item.id)).toEqual([
      data.exactTitleId,
      data.prefixId,
      data.titleMatchId,
      data.bodyId,
    ]);
    expect(
      activeMatches.some((item) => item.id === data.deletedId),
    ).toBe(false);

    const byId = await search(h, h.actor, { query: data.titleMatchId });
    expect(byId.items[0]?.id).toBe(data.titleMatchId);
    expect(byId.items[0]?.matchField).toBe("exact_id");

    const byOldKey = await search(h, h.actor, { query: data.devKey });
    expect(byOldKey.items[0]?.id).toBe(data.devTaskId);
    expect(byOldKey.items[0]?.matchField).toBe("exact_key");
    expect(byOldKey.items[0]?.issueKey).toMatch(/^NEW-\d+$/);

    // Full-width NFKC issue key resolves as exact_key with highest rank.
    const fullWidthKey = data.devKey.replace(/[A-Z0-9-]/g, (ch) =>
      String.fromCharCode(ch.charCodeAt(0) + 0xfee0),
    );
    const byFullWidthKey = await search(h, h.actor, { query: fullWidthKey });
    expect(byFullWidthKey.items[0]?.id).toBe(data.devTaskId);
    expect(byFullWidthKey.items[0]?.matchField).toBe("exact_key");

    const byNfkc = await search(h, h.actor, { query: "ＡＢＣ" });
    expect(byNfkc.items.some((item) => item.id === data.nfkcId)).toBe(true);
    expect(
      byNfkc.items.find((item) => item.id === data.nfkcId)?.matchField,
    ).toBe("title_prefix");

    const shortJapanese = await search(h, h.actor, { query: "日本" });
    expect(shortJapanese.items.some((item) => item.id === data.japaneseTitleId)).toBe(
      true,
    );
    expect(shortJapanese.items.some((item) => item.id === data.japaneseBodyId)).toBe(
      true,
    );
    const longJapanese = await search(h, h.actor, { query: "日本語" });
    expect(longJapanese.items.some((item) => item.id === data.japaneseTitleId)).toBe(
      true,
    );
    expect(longJapanese.items.some((item) => item.id === data.japaneseBodyId)).toBe(
      true,
    );

    const noteSearch = await search(h, h.actor, {
      query: "日本語ノート",
      types: ["note"],
    });
    expect(noteSearch.items.map((item) => item.id)).toEqual([
      data.japaneseNoteId,
    ]);
    expect(noteSearch.items[0]?.entityType).toBe("note");

    const taskOnly = await search(h, h.actor, {
      query: "検索",
      types: ["task"],
    });
    expect(taskOnly.items.every((item) => item.entityType === "task")).toBe(true);
    const noNotes = await search(h, h.actor, { query: "ノート検索" });
    expect(noNotes.items.some((item) => item.id === data.deletedNoteId)).toBe(
      false,
    );
  });

  it("ranks older title_exact tasks and notes ahead of >200 newer body-only matches", async () => {
    const h = await createHarness();
    const token = "tierburst";
    const oldTs = "2026-11-01T00:00:00.000Z";
    const oldTaskId = h.ids.next("tsk");
    const oldNoteId = h.ids.next("not");

    await h.db.uow.run(async (repos) => {
      await repos.tasks.create({
        id: oldTaskId,
        workspaceId: h.workspaceId,
        projectId: h.publicProjectId as ProjectId,
        parentTaskId: null,
        statusId: null,
        title: token,
        description: "legacy exact title task",
        assigneeId: null,
        createdBy: h.admin.userId,
        dueOn: null,
        position: 0,
        createdAt: oldTs,
      });
      await repos.notes.create({
        id: oldNoteId,
        workspaceId: h.workspaceId,
        projectId: h.publicProjectId as ProjectId,
        title: token,
        icon: null,
        docJson: "{}",
        searchText: "legacy exact title note",
        createdBy: h.admin.userId,
        createdAt: oldTs,
      });

      for (let i = 0; i < 210; i += 1) {
        const ts = new Date(Date.parse("2026-12-01T00:00:00.000Z") + i * 1000).toISOString();
        await repos.tasks.create({
          id: h.ids.next("tsk"),
          workspaceId: h.workspaceId,
          projectId: h.publicProjectId as ProjectId,
          parentTaskId: null,
          statusId: null,
          title: `Noise task ${i}`,
          description: `body mentions ${token} item ${i}`,
          assigneeId: null,
          createdBy: h.admin.userId,
          dueOn: null,
          position: i + 1,
          createdAt: ts,
        });
        await repos.notes.create({
          id: h.ids.next("not"),
          workspaceId: h.workspaceId,
          projectId: h.publicProjectId as ProjectId,
          title: `Noise note ${i}`,
          icon: null,
          docJson: "{}",
          searchText: `body mentions ${token} note ${i}`,
          createdBy: h.admin.userId,
          createdAt: ts,
        });
      }
    });

    const cross = await search(h, h.actor, { query: token, limit: 5 });
    expect(cross.items.slice(0, 2).map((item) => item.id)).toEqual([
      oldTaskId,
      oldNoteId,
    ]);
    expect(cross.items.slice(0, 2).map((item) => item.matchField)).toEqual([
      "title_exact",
      "title_exact",
    ]);

    const notesOnly = await h.work.searchWorkspaceNotes(h.actor, h.workspaceId, {
      query: token,
      limit: 5,
    });
    expect(notesOnly.ok).toBe(true);
    if (!notesOnly.ok) throw new Error("expected ok");
    expect(notesOnly.data.notes[0]?.id).toBe(oldNoteId);
  });

  it("paginates authorized project hits and rechecks access and relative dates on every search", async () => {
    const h = await createHarness();
    const url = `/api/v1/workspaces/${h.workspaceId}/search`;
    const member = h.privateMember.jar;
    const projects = url + "?q=Search&types=project&limit=2";
    const first = await (await h.requestAs(member, projects)).json() as WorkspaceSearchResponse;
    expect(first.items).toHaveLength(2);
    expect(first.nextOffset).toBe(2);
    const second = await (await h.requestAs(member, projects + "&offset=2")).json() as WorkspaceSearchResponse;
    expect(second.nextOffset).toBeUndefined();
    expect(new Set([...first.items, ...second.items].map(item => item.id))).toEqual(
      new Set([h.publicProjectId, h.privateProjectId, h.devProjectId]),
    );
    await h.db.uow.run(repos => repos.projects.deleteMembership(h.privateProjectId, h.privateMember.userId));
    const restricted = await (await h.requestAs(member, projects)).json() as WorkspaceSearchResponse;
    expect(restricted.items.map(item => item.id)).not.toContain(h.privateProjectId);
    expect(restricted.nextOffset).toBeUndefined();
    expect((await h.requestAs(member, projects + "&offset=-1")).status).toBe(400);
    expect((await h.requestAs(member, url + "?due=invalid")).status).toBe(400);

    const ids = [];
    for (const dueOn of ["2026-12-03", "2026-12-10"]) {
      const { task } = unwrap(await h.work.createTask(h.actor, h.publicProjectId, {
        title: "Weekly", dueOn, assigneeId: h.admin.userId,
      }));
      ids.push(task.id);
    }
    const saved = url + "?assignee=me&due=this_week&completion=incomplete";
    const hits = async () => ((await (await h.requestAs(h.admin.jar, saved)).json()) as WorkspaceSearchResponse)
      .items.map(item => item.id);
    expect(await hits()).toEqual([ids[0]]);
    h.clock.now = () => new Date("2026-12-10T09:00:00Z");
    expect(await hits()).toEqual([ids[1]]);
  });

  it("isolates private/deleted data, restores Trash rows, and records denied project audit", async () => {
    const h = await createHarness();
    const data = await seedSearchDataset(h);
    const viewerActor: AuditActorContext = {
      userId: h.viewer.userId,
      actorType: "user",
      channel: "web",
    };
    const privateActor: AuditActorContext = {
      userId: h.privateMember.userId,
      actorType: "user",
      channel: "web",
    };

    const viewerPrivate = await search(h, viewerActor, { query: "秘密" });
    expect(viewerPrivate.items).toEqual([]);
    const memberPrivate = await search(h, privateActor, { query: "秘密" });
    expect(
      memberPrivate.items.map((item) => item.id).sort(),
    ).toEqual([data.privateNoteId, data.privateTaskId].sort());

    const denied = await h.app.request(
      `http://prood.test/api/v1/workspaces/${h.workspaceId}/search?q=${encodeURIComponent("秘密")}&projectId=${h.privateProjectId}`,
      { headers: { cookie: h.viewer.jar.toHeader() } },
    );
    expect(denied.status).toBe(404);
    const searchDenials = () => h.db.kysely.selectFrom("outbox_events")
      .select(["action", "actor_user_id", "target_id", "outcome", "reason_code"])
      .where("event_type", "=", "workspace.search.denied").execute();
    const receipt = {
      action: "workspace.search", actor_user_id: h.viewer.userId, target_id: h.privateProjectId,
      outcome: "denied", reason_code: "FORBIDDEN",
    };
    expect(await searchDenials()).toEqual([receipt]);
    const deniedEmptyQuery = await h.app.request(
      `http://prood.test/api/v1/workspaces/${h.workspaceId}/search?q=&projectId=${h.privateProjectId}`,
      { headers: { cookie: h.viewer.jar.toHeader() } },
    );
    expect(deniedEmptyQuery.status).toBe(404);
    expect(await searchDenials()).toEqual([receipt, receipt]);

    const restoredTask = await h.db.uow.run((repos) =>
      repos.tasks.restoreByIds(
        [data.deletedId],
        h.clock.now().toISOString(),
      ),
    );
    expect(restoredTask).toBe(1);
    const afterTaskRestore = await search(h, h.actor, { query: "Search Alpha Deleted" });
    expect(afterTaskRestore.items[0]?.id).toBe(data.deletedId);

    const restoredNote = await h.db.uow.run((repos) =>
      repos.notes.restoreById(data.deletedNoteId, h.clock.now().toISOString()),
    );
    expect(restoredNote?.id).toBe(data.deletedNoteId);
    const afterNoteRestore = await search(h, h.actor, {
      query: "deleted note body",
      types: ["note"],
    });
    expect(afterNoteRestore.items[0]?.id).toBe(data.deletedNoteId);
  });

  it("exposes REST cross-search and note-search limits with private boundary 404s", async () => {
    const h = await createHarness();
    const data = await seedSearchDataset(h);

    const cross = await h.requestAs(
      h.admin.jar,
      `/api/v1/workspaces/${h.workspaceId}/search?q=${encodeURIComponent("Search Alpha")}&limit=2`,
    );
    expect(cross.status).toBe(200);
    const crossBody = (await cross.json()) as WorkspaceSearchResponse;
    expect(crossBody.contractVersion).toBe(CONTRACT_VERSION);
    expect(crossBody.items).toHaveLength(2);
    expect(crossBody.items[0]?.matchField).toBe("title_exact");

    const notesOnly = await h.requestAs(
      h.admin.jar,
      `/api/v1/workspaces/${h.workspaceId}/search?q=${encodeURIComponent("日本語ノート")}&types=note`,
    );
    expect(notesOnly.status).toBe(200);
    const notesOnlyBody = (await notesOnly.json()) as WorkspaceSearchResponse;
    expect(notesOnlyBody.items.map((item) => item.id)).toEqual([
      data.japaneseNoteId,
    ]);

    const noteSearch = await h.requestAs(
      h.viewer.jar,
      `/api/v1/workspaces/${h.workspaceId}/notes/search?q=${encodeURIComponent("日本語")}&limit=1`,
    );
    expect(noteSearch.status).toBe(200);
    const noteSearchBody = (await noteSearch.json()) as SearchNotesResponse;
    expect(noteSearchBody.notes).toHaveLength(1);
    expect(noteSearchBody.notes[0]?.id).toBe(data.japaneseNoteId);

    // Fractional or non-positive limits are rejected cleanly with 400 (never SQL errors).
    const fractionalNotesSearch = await h.requestAs(
      h.viewer.jar,
      `/api/v1/workspaces/${h.workspaceId}/notes/search?q=${encodeURIComponent("日本語")}&limit=1.5`,
    );
    expect(fractionalNotesSearch.status).toBe(400);
    const fractionalNotesList = await h.requestAs(
      h.viewer.jar,
      `/api/v1/workspaces/${h.workspaceId}/notes?q=${encodeURIComponent("日本語")}&limit=1.5`,
    );
    expect(fractionalNotesList.status).toBe(400);
    const zeroNotesSearch = await h.requestAs(
      h.viewer.jar,
      `/api/v1/workspaces/${h.workspaceId}/notes/search?q=${encodeURIComponent("日本語")}&limit=0`,
    );
    expect(zeroNotesSearch.status).toBe(400);

    // Large notes (120k distinct 10-char words, ~1.3 MB within the 2 MiB limit)
    // must not fail PostgreSQL's 1 MiB tsvector ceiling and remain searchable
    // at the tail via the full-length pg_trgm / FTS5 indexes.
    const distinctWords: string[] = [];
    for (let i = 0; i < 120_000; i += 1) {
      distinctWords.push(`w${String(i).padStart(9, "0")}`);
    }
    const tailNeedle = "large_note_tail_sentinel_xyz";
    const largeSearchText = `${distinctWords.join(" ")} ${tailNeedle}`;
    const largeNoteId = h.ids.next("not");
    await h.db.uow.run((repos) =>
      repos.notes.create({
        id: largeNoteId,
        workspaceId: h.workspaceId,
        projectId: h.publicProjectId as ProjectId,
        title: "Large Supported Note",
        icon: null,
        docJson: "{}",
        searchText: largeSearchText,
        createdBy: h.admin.userId,
        createdAt: h.clock.now().toISOString(),
      }),
    );
    const largeHit = await search(h, h.actor, {
      query: tailNeedle,
      types: ["note"],
    });
    expect(largeHit.items.map((item) => item.id)).toEqual([largeNoteId]);

    const denied = await h.requestAs(
      h.viewer.jar,
      `/api/v1/workspaces/${h.workspaceId}/search?q=${encodeURIComponent("秘密")}&projectId=${h.privateProjectId}`,
    );
    expect(denied.status).toBe(404);

    const legacyTasks = await h.requestAs(
      h.admin.jar,
      `/api/v1/workspaces/${h.workspaceId}/tasks/search?q=${encodeURIComponent("Search Alpha")}`,
    );
    expect(legacyTasks.status).toBe(200);
    const legacyBody = (await legacyTasks.json()) as TaskSearchResponse;
    expect(legacyBody.items[0]?.matchKind).toBe("text");
    expect(legacyBody.items.some((item) => item.task.id === data.exactTitleId)).toBe(
      true,
    );
  });

  it("lists and executes MCP search_workspace and search_notes with the read scope", async () => {
    const h = await createHarness();
    const data = await seedSearchDataset(h);
    const server = await startMcpServer(h);
    const jar = await signIn(server.baseURL, h.admin.jar);
    const token = await issueOAuthAccessToken(server, jar, MCP_READ_SCOPE);
    const client = await connectMcpClient(server, token.accessToken);

    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name)).toContain("search_workspace");
    expect(listed.tools.map((tool) => tool.name)).toContain("search_notes");

    const workspaceSearch = parseToolSuccess<WorkspaceSearchResponse>(
      await client.callTool({
        name: "search_workspace",
        arguments: {
          workspaceId: h.workspaceId,
          query: "Search Alpha",
          types: ["task"],
          limit: 5,
        },
      }),
    );
    expect(workspaceSearch.items.map((item) => item.id)).toContain(
      data.exactTitleId,
    );
    expect(workspaceSearch.items[0]?.matchField).toBe("title_exact");

    const noteSearch = parseToolSuccess<SearchNotesResponse>(
      await client.callTool({
        name: "search_notes",
        arguments: {
          workspaceId: h.workspaceId,
          query: "日本語ノート",
          limit: 5,
        },
      }),
    );
    expect(noteSearch.notes.map((note) => note.id)).toEqual([
      data.japaneseNoteId,
    ]);
  });

  it("keeps full-text search and new writes working after encrypted backup, restore, and restore finalize", async () => {
    const h = await createHarness();
    const data = await seedSearchDataset(h);
    const key = parseBackupKeyMaterial(randomBytes(32).toString("hex"));

    if (targetDb === "sqlite") {
      expect(h.sourcePath).toBeTruthy();
      const dir = mkdtempSync(join(tmpdir(), "prood-22-backup-"));
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const backupPath = join(dir, "backup.proodbak");
      const restoredPath = join(dir, "restored.sqlite");
      await backupSqliteDatabase({
        sourcePath: h.sourcePath!,
        outputPath: backupPath,
        encryptionKey: key,
      });
      await restoreSqliteDatabase({
        inputPath: backupPath,
        targetPath: restoredPath,
        decryptionKey: key,
      });
      const restored = createSqliteDatabase({ filePath: restoredPath });
      cleanups.push(() => restored.close());
      const exit = await runJournaledRestoreCli(["restore", "finalize"], {
        source: h.db,
        db: restored,
        writeLine: () => undefined,
      });
      expect(exit).toBe(0);
      const found = await restored.uow.run((repos) =>
        repos.tasks.searchInWorkspace({
          workspaceId: h.workspaceId,
          allowedProjectIds: [h.publicProjectId as never],
          query: "Search Alpha",
          limit: 5,
        }),
      );
      expect(found.map((task) => task.id)).toContain(data.exactTitleId);
      const newId = h.ids.next("tsk");
      await restored.uow.run(async (repos) => {
        await repos.tasks.create({
          id: newId,
          workspaceId: h.workspaceId,
          projectId: h.publicProjectId as never,
          parentTaskId: null,
          statusId: null,
          title: "復元後の新規タスク",
          description: "本文",
          assigneeId: null,
          createdBy: null,
          dueOn: null,
          position: 0,
          createdAt: h.clock.now().toISOString(),
        });
      });
      const afterWrite = await restored.uow.run((repos) =>
        repos.tasks.searchInWorkspace({
          workspaceId: h.workspaceId,
          allowedProjectIds: [h.publicProjectId as never],
          query: "復元後",
          limit: 5,
        }),
      );
      expect(afterWrite.map((task) => task.id)).toContain(newId);
      return;
    }

    const url = process.env.DATABASE_URL!;
    const dir = mkdtempSync(join(tmpdir(), "prood-22-backup-pg-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const snapshotPath = join(dir, "snapshot.proodbak");
    const dstSchema = `prood_22_dst_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
    await createPostgresSchema(url, dstSchema);
    cleanups.push(() => dropPostgresSchema(url, dstSchema).catch(() => undefined));
    await exportPostgresSchemaSnapshot({
      connectionString: url,
      schema: h.pgSchema!,
      outputPath: snapshotPath,
      encryptionKey: key,
    });
    const restored = createPostgresDatabase({ connectionString: url, schema: dstSchema });
    cleanups.push(() => restored.close());
    await restored.migrate();
    await importPostgresSchemaSnapshot({
      connectionString: url,
      schema: dstSchema,
      inputPath: snapshotPath,
      decryptionKey: key,
    });
    const exit = await runJournaledRestoreCli(["restore", "finalize"], {
      source: h.db,
      db: restored,
      writeLine: () => undefined,
    });
    expect(exit).toBe(0);
    const found = await restored.uow.run((repos) =>
      repos.tasks.searchInWorkspace({
        workspaceId: h.workspaceId,
        allowedProjectIds: [h.publicProjectId as never],
        query: "Search Alpha",
        limit: 5,
      }),
    );
    expect(found.map((task) => task.id)).toContain(data.exactTitleId);
    const newId = h.ids.next("tsk");
    await restored.uow.run(async (repos) => {
      await repos.tasks.create({
        id: newId,
        workspaceId: h.workspaceId,
        projectId: h.publicProjectId as never,
        parentTaskId: null,
        statusId: null,
        title: "復元後の新規タスク",
        description: "本文",
        assigneeId: null,
        createdBy: null,
        dueOn: null,
        position: 0,
        createdAt: h.clock.now().toISOString(),
      });
    });
    const afterWrite = await restored.uow.run((repos) =>
      repos.tasks.searchInWorkspace({
        workspaceId: h.workspaceId,
        allowedProjectIds: [h.publicProjectId as never],
        query: "復元後",
        limit: 5,
      }),
    );
    expect(afterWrite.map((task) => task.id)).toContain(newId);
  });
});

function createPkcePair() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

interface McpTestServer {
  db: Harness["db"];
  baseURL: string;
  mcpResource: string;
  httpServer: HttpServer;
}

async function startMcpServer(h: Harness): Promise<McpTestServer> {
  const httpServer: HttpServer = createServer();
  await new Promise<void>((resolveListen) =>
    httpServer.listen(0, "127.0.0.1", () => resolveListen()),
  );
  cleanups.push(
    () =>
      new Promise<void>((resolveClose) =>
        httpServer.close(() => resolveClose()),
      ),
  );
  const address = httpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("failed to bind ephemeral MCP port");
  }
  const baseURL = `http://127.0.0.1:${address.port}`;
  const mcpResource = `${baseURL}/mcp`;
  const clock = { now: () => new Date() };
  const auth = createBetterAuthAdapter({
    db: h.db,
    secret: AUTH_SECRET,
    baseURL,
    trustedOrigins: [baseURL],
    mcpResource,
  });
  const mcpHandler = createProodMcpServer({
    resource: mcpResource,
    tokenVerifier: auth,
    uow: h.db.uow,
    idGenerator: h.ids,
    clock,
    trustedOrigins: [baseURL],
  });
  cleanups.push(async () => {
    await mcpHandler.close?.();
  });
  const app = createApp({
    clock,
    dbHealth: h.db,
    auth,
    uow: h.db.uow,
    idGenerator: h.ids,
    mcpAuth: auth,
    mcpHandler,
    trustedOrigins: [baseURL],
  });
  mountWebShellAssets(app, resolve(process.cwd(), "apps/web/dist"));
  httpServer.on("request", createNodeAppListener(app));
  return { db: h.db, baseURL, mcpResource, httpServer };
}

async function signIn(baseURL: string, _existing: CookieJar): Promise<CookieJar> {
  const jar = new CookieJar();
  const res = await fetch(`${baseURL}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { origin: baseURL, "content-type": "application/json" },
    body: JSON.stringify({ email: "admin@example.com", password: PASSWORD }),
  });
  expect(res.status).toBe(200);
  jar.updateFrom(res);
  return jar;
}

async function issueOAuthAccessToken(
  server: McpTestServer,
  jar: CookieJar,
  scope: string,
): Promise<{ accessToken: string }> {
  const redirectUri = "http://127.0.0.1:49152/callback";
  const asRes = await fetch(
    `${server.baseURL}/.well-known/oauth-authorization-server`,
  );
  expect(asRes.status).toBe(200);
  const asMeta = (await asRes.json()) as {
    authorization_endpoint: string;
    token_endpoint: string;
    registration_endpoint: string;
  };
  const regRes = await fetch(asMeta.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Prood PR22 Search Client",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope,
    }),
  });
  expect(regRes.status).toBe(201);
  const clientReg = (await regRes.json()) as { client_id: string };
  await grantTestClient(server.db.uow, clientReg.client_id);
  const { verifier, challenge } = createPkcePair();
  const state = randomBytes(12).toString("hex");
  const authUrl = new URL(asMeta.authorization_endpoint);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", clientReg.client_id);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("scope", scope);
  authUrl.searchParams.set("resource", server.mcpResource);
  authUrl.searchParams.set("state", state);
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");

  const authRes = await fetch(authUrl.toString(), {
    method: "GET",
    headers: { accept: "text/html", cookie: jar.toHeader() },
    redirect: "manual",
  });
  jar.updateFrom(authRes);
  let location = authRes.headers.get("location");
  if (authRes.status === 200) {
    const json = (await authRes.json()) as { url?: string };
    location = json.url ?? null;
  }
  expect(location).toBeTruthy();
  const redirectTarget = new URL(location!, server.baseURL);
  let code = redirectTarget.searchParams.get("code");
  if (!code) {
    const consentRes = await fetch(`${server.baseURL}/api/auth/oauth2/consent`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: server.baseURL,
        cookie: jar.toHeader(),
      },
      body: JSON.stringify({
        accept: true,
        oauth_query: redirectTarget.search.replace(/^\?/, ""),
      }),
    });
    expect(consentRes.status).toBe(200);
    jar.updateFrom(consentRes);
    const consentJson = (await consentRes.json()) as { url: string };
    code = new URL(consentJson.url).searchParams.get("code");
  }
  expect(code).toBeTruthy();
  const tokenRes = await fetch(asMeta.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code!,
      redirect_uri: redirectUri,
      client_id: clientReg.client_id,
      code_verifier: verifier,
      resource: server.mcpResource,
    }).toString(),
  });
  expect(tokenRes.status).toBe(200);
  const tokenJson = (await tokenRes.json()) as { access_token: string };
  return { accessToken: tokenJson.access_token };
}

async function connectMcpClient(server: McpTestServer, accessToken: string) {
  const client = new Client({ name: "prood-pr22-search", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(server.mcpResource), {
    requestInit: { headers: { authorization: `Bearer ${accessToken}` } },
  });
  await client.connect(transport);
  cleanups.push(() => client.close());
  return client;
}

function readToolText(result: unknown): string {
  const record =
    result && typeof result === "object"
      ? (result as { content?: unknown })
      : {};
  const items = Array.isArray(record.content)
    ? (record.content as Array<{ type: string; text?: string }>)
    : [];
  const textItem = items.find((item) => item.type === "text");
  expect(textItem?.text).toBeTruthy();
  return textItem!.text!;
}

function parseToolSuccess<T>(result: unknown): T {
  const record =
    result && typeof result === "object"
      ? (result as { isError?: unknown })
      : {};
  expect(record.isError).not.toBe(true);
  return JSON.parse(readToolText(result)) as T;
}
