import { fixtureWrite } from "../fixture-submission.js";
import { fieldTargets, guardRejectedWrite } from "./rejected-write.js";
import { grantTestClient } from "../grant-mcp.js";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createSystemIdGenerator,
  type McpTokenVerifier,
} from "@prood/application";
import {
  MCP_READ_SCOPE,
  MCP_REQUIRED_WHOAMI_SCOPE,
  MCP_WRITE_SCOPE,
  type CreateWorkspaceResponse,
  type WorkspaceCustomFieldResponse,
  type CustomFieldDefinitionListResponse,
  type CustomFieldDefinitionResponse,
  type ProjectResponse,
  type TaskCustomFieldValuesResponse,
  type TaskListResponse,
  type TaskResponse,
} from "@prood/contracts";
import {
  matchesTaskFilter,
  resolveTaskFilter,
  type CustomFieldId,
  type CustomFieldOptionId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { createProodAccessKitEvaluator, type Rule } from "@prood/integration-accesskit";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createProodMcpServer } from "@prood/integration-mcp-sdk";
import { parseBackupKeyMaterial, type KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import {
  backupSqliteDatabase,
  createSqliteDatabase,
  restoreSqliteDatabase,
} from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";

const AUTH_SECRET = "test-secret-for-stage5b-pr38-custom-fields-contracts";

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

async function parseMcpJsonOrSse(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return JSON.parse(trimmed) as Record<string, unknown>;
  }
  const dataLine = trimmed
    .split("\n")
    .find((line) => line.startsWith("data:"));
  if (!dataLine) {
    throw new Error(`Unexpected MCP response: ${text}`);
  }
  return JSON.parse(dataLine.slice(5).trim()) as Record<string, unknown>;
}

function targetDriver(): "sqlite" | "postgres" {
  return process.env.PROOD_TEST_DB === "postgres" ? "postgres" : "sqlite";
}

interface Harness {
  evaluator?: ReturnType<typeof createProodAccessKitEvaluator>;
  driver: "sqlite" | "postgres";
  db: KyselyBackedDatabaseClient;
  app: ReturnType<typeof createApp>;
  idGenerator: ReturnType<typeof createSystemIdGenerator>;
  clock: { now: () => Date };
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

async function createHarness(options?: {
  accessKitMode?: "shadow" | "dual";
  extraDeniesForWorkspace?: (workspaceId: string) => readonly Rule[];
}): Promise<Harness> {
  const driver = targetDriver();
  let currentMs = Date.parse("2026-12-08T02:00:00.000Z");
  const clock = { now: () => new Date(currentMs++) };

  let db: KyselyBackedDatabaseClient;
  let tempDir: string | null = null;
  let schemaName: string | null = null;

  if (driver === "sqlite") {
    tempDir = mkdtempSync(join(tmpdir(), "prood-5b-38-sqlite-"));
    db = createSqliteDatabase({ filePath: join(tempDir, "prood.sqlite") });
  } else {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required for PROOD_TEST_DB=postgres");
    }
    schemaName = `prood_5b_38_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  const realtimeHub = createRealtimeHub();
  const authzEvaluator = options?.accessKitMode
    ? createProodAccessKitEvaluator({
        mode: options.accessKitMode,
        extraDeniesForWorkspace: options.extraDeniesForWorkspace,
        clock: clock.now,
      })
    : undefined;

  const tokenVerifier: McpTokenVerifier = {
    async verifyBearerToken(headers) {
      const authHeader = headers.get("authorization");
      if (!authHeader?.startsWith("Bearer subject:")) {
        return {
          ok: false,
          status: 401,
          error: "invalid_token",
          description: "Invalid token",
        };
      }
      const subject = authHeader.slice("Bearer subject:".length).trim();
      return {
        ok: true,
        token: {
          subject,
          clientId: "mcp-5b-38-client",
          scopes: [MCP_REQUIRED_WHOAMI_SCOPE, MCP_READ_SCOPE, MCP_WRITE_SCOPE],
          audience: "http://prood.test/mcp",
          expiresAt: Math.floor(clock.now().getTime() / 1000) + 3600,
          issuer: "http://prood.test",
          email: "mcp@example.com",
          emailVerified: true,
          name: "MCP User",
        },
      };
    },
    getProtectedResourceMetadata: () => ({}),
    getAuthorizationServerMetadata: async () => ({}),
  };

  await grantTestClient(db.uow, "mcp-5b-38-client");
  const mcpHandler = createProodMcpServer({
    resource: "http://prood.test/mcp",
    trustedOrigins: ["http://prood.test"],
    uow: db.uow,
    idGenerator,
    clock,
    tokenVerifier,
    realtimeHub,
    authzEvaluator,
  });

  const app = createApp({
    clock,
    dbHealth: { driver, ping: () => db.ping() },
    uow: db.uow,
    idGenerator,
    auth,
    mcpAuth: auth,
    mcpHandler,
    authzEvaluator,
    trustedOrigins: ["http://prood.test"],
    realtimeHub,
    routeRateLimit: false,
  });

  const harness: Harness = {
    ...(authzEvaluator && { evaluator: authzEvaluator }),
    driver,
    db,
    app,
    idGenerator,
    clock,
    async close() {
      await mcpHandler.close?.();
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

async function reqJson<T>(
  app: ReturnType<typeof createApp>,
  jar: CookieJar | null,
  path: string,
  options?: { method?: string; body?: unknown },
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {};
  if (jar) headers.cookie = jar.toHeader();
  if (options?.body !== undefined) {
    headers["content-type"] = "application/json";
  }
  const res = await app.request(path, fixtureWrite(path, {
    method: options?.method ?? "GET",
    headers,
    ...(options?.body !== undefined
      ? { body: JSON.stringify(options.body) }
      : {}),
  }));
  if (jar) jar.updateFrom(res);
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

async function bootstrapAndSignUp(
  h: Harness,
  email: string,
  name: string,
  makeInstanceAdmin = false,
): Promise<{ jar: CookieJar; userId: UserId }> {
  const jar = new CookieJar();
  const signUp = await reqJson<{ user?: unknown }>(
    h.app,
    jar,
    "/api/auth/sign-up/email",
    {
      method: "POST",
      body: { email, password: "Password123456!", name },
    },
  );
  expect(signUp.status).toBe(200);
  const me = await reqJson<{ user: { id: UserId } }>(h.app, jar, "/api/v1/me");
  expect(me.status).toBe(200);
  const userId = me.data.user.id;
  if (makeInstanceAdmin) {
    await h.db.kysely
      .updateTable("users")
      .set({ is_instance_admin: 1 })
      .where("id", "=", userId)
      .execute();
  }
  return { jar, userId };
}

describe("Stage 5B PR 38 — Custom Fields contracts", () => {
  it("upgrades v39 -> v40 idempotently and supports full-table backup/restore", async () => {
    const driver = targetDriver();
    if (driver === "sqlite") {
      const dir = mkdtempSync(join(tmpdir(), "prood-v40-upgrade-"));
      extraTempDirs.push(dir);
      const dbPath = join(dir, "upgrade.sqlite");
      const db = createSqliteDatabase({ filePath: dbPath });
      const pre = await db.migrate({ targetVersion: 39 });
      expect(pre.currentVersion).toBe(39);
      const upgraded = await db.migrate();
      expect(upgraded).toEqual({ appliedVersions: [40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });
      const rerun = await db.migrate();
      expect(rerun).toEqual({ appliedVersions: [], currentVersion: 90 });

      const outPath = join(dir, "bak.prood-backup");
      const key = parseBackupKeyMaterial(randomBytes(32).toString("hex"));
      const idGen = createSystemIdGenerator();
      const backup = await backupSqliteDatabase({
        sourcePath: dbPath,
        outputPath: outPath,
        encryptionKey: key,
        nextEpoch: idGen.next("epc"),
      });
      expect(backup.schemaVersion).toBe(90);
      await db.close();

      const restoredPath = join(dir, "restored.sqlite");
      const restored = await restoreSqliteDatabase({
        inputPath: outPath,
        targetPath: restoredPath,
        decryptionKey: key,
      });
      expect(restored.schemaVersion).toBe(90);
    } else {
      const url = process.env.DATABASE_URL!;
      const schema = `prood_v40_up_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
      extraSchemas.push(schema);
      await createPostgresSchema(url, schema);
      const db = createPostgresDatabase({ connectionString: url, schema });
      const pre = await db.migrate({ targetVersion: 39 });
      expect(pre.currentVersion).toBe(39);
      const upgraded = await db.migrate();
      expect(upgraded).toEqual({ appliedVersions: [40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });
      const rerun = await db.migrate();
      expect(rerun).toEqual({ appliedVersions: [], currentVersion: 90 });
      await db.close();
    }
  });

  it("Phase 18.2 guards detachment against new values, other editors, dependencies and stale restores", async () => {
    let hideTasks = false;
    let denyViews = false;
    const h = await createHarness({
      accessKitMode: "dual",
      extraDeniesForWorkspace: () => denyViews ? [{
        id: "deny_view_write", principalKinds: ["human", "service"], roles: [],
        action: "write", subjectType: "view_tab", conditions: [],
      }] : hideTasks ? [{
        id: "hide_usage_tasks", principalKinds: ["human", "service"], roles: [],
        action: "read", subjectType: "task", conditions: [],
      }] : [],
    });
    const admin = await bootstrapAndSignUp(h, "admin@example.com", "Admin", true);
    const member = await bootstrapAndSignUp(h, "member@example.com", "Member");
    const ws = await reqJson<CreateWorkspaceResponse>(h.app, admin.jar, "/api/v1/workspaces",
      { method: "POST", body: { name: "Detach", slug: `detach-${Date.now()}` } });
    const workspaceId = ws.data.workspace.id;
    await h.db.uow.run(async repos => {
      await repos.memberships.create({ id: h.idGenerator.next("mbr"), workspaceId, userId: member.userId,
        role: "member", createdAt: h.clock.now().toISOString() });
    });
    const project = (await reqJson<ProjectResponse>(h.app, admin.jar, `/api/v1/workspaces/${workspaceId}/projects`,
      { method: "POST", body: { name: "Detach", visibility: "workspace" } })).data.project;
    const base = `/api/v1/projects/${project.id}`;
    const fields = base + "/custom-fields";
    const create = async (body: object) => (await reqJson<CustomFieldDefinitionResponse>(h.app, admin.jar, fields,
      { method: "POST", body })).data.field;
    const preview = async (id: string) => (await reqJson<CustomFieldDefinitionListResponse>(h.app, admin.jar,
      fields + "?usageFor=" + id)).data.removal!;
    const detach = (id: string, guard: string, jar = admin.jar) => reqJson<CustomFieldDefinitionResponse>(
      h.app, jar, `${fields}/${id}?expectedVersion=1&removalGuard=${guard}`, { method: "DELETE" });
    const price = await create({ name: "Price", fieldType: "number" });
    const empty = await preview(price.id);
    expect(empty).toMatchObject({ level: "unused", blockers: [] });
    expect((await detach(price.id, empty.guard, member.jar)).status).toBe(403);
    const task = (await reqJson<TaskResponse>(h.app, admin.jar, base + "/tasks", {
      method: "POST", body: { title: "Test", customFields: { [price.id]: 0 } },
    })).data.task;
    const taskPath = `/api/v1/tasks/${task.id}`;
    expect((await detach(price.id, empty.guard)).status).toBe(409);
    const personal = await preview(price.id);
    expect(personal.level).toBe("personal");
    hideTasks = true;
    const restricted = (await reqJson<CustomFieldDefinitionListResponse>(h.app, admin.jar,
      fields + "?usageFor=" + price.id)).data;
    expect(restricted.usage?.visibleTasks).toBe(0);
    expect(restricted.removal?.level).toBe("shared");
    expect(JSON.stringify(restricted)).not.toContain(task.id);
    expect((await reqJson(h.app, admin.jar, fields + "/" + price.id + "?expectedVersion=" + price.version, { method: "DELETE" })).status).toBe(409);
    hideTasks = false;
    // Existing values from before migration 56 have no known editor.
    await h.db.kysely.updateTable("task_custom_field_values").set({ updated_by: null })
      .where("field_id", "=", price.id).execute();
    expect((await preview(price.id)).level).toBe("shared");
    expect((await reqJson(h.app, member.jar, taskPath + "/custom-fields", {
      method: "PUT", body: { expectedTaskVersion: task.version, values: { [price.id]: 1200 } },
    })).status).toBe(200);
    expect((await detach(price.id, personal.guard)).status).toBe(409);
    const shared = await preview(price.id);
    expect(shared.level).toBe("shared");
    expect(JSON.stringify(shared)).not.toContain(member.userId);
    const removed = await detach(price.id, shared.guard);
    expect(removed.status).toBe(200);
    const value = async () => (await reqJson<TaskResponse>(h.app, admin.jar, taskPath)).data.task.customFields?.[price.id];
    expect(await value()).toBeUndefined();
    const saveFilter = (id: string) => reqJson(h.app, admin.jar, base + "/views", {
      method: "POST", body: { name: "Filtered", viewKind: "list", filters: { cf: [id + ":__empty__"] } },
    });
    expect((await saveFilter(price.id)).status).toBe(400);
    const restore = (version: number, jar = admin.jar) => reqJson(h.app, jar, fields + "/" + price.id + "/restore", {
      method: "POST", body: { expectedVersion: version },
    });
    expect((await restore(1)).status).toBe(409);
    expect((await restore(removed.data.field.version, member.jar)).status).toBe(403);
    expect((await restore(removed.data.field.version)).status).toBe(200);
    expect(await value()).toBe(1200);
    const required = await create({ name: "Code", fieldType: "text", required: true });
    const route = await create({ name: "Type", fieldType: "single_select", options: [{ label: "Issue" }] });
    const filter = await create({ name: "Filter", fieldType: "text" });
    const before = await preview(route.id);
    expect((await reqJson(h.app, admin.jar, base + "/planning", { method: "PUT", body: {
      action: "form", name: "Intake", enabled: true, revision: 0, descriptionRequired: false, dueRequired: false,
      fieldId: route.id, fieldVersion: route.version,
    } })).status).toBe(200);
    expect((await detach(route.id, before.guard)).status).toBe(409);
    expect((await saveFilter(filter.id)).status).toBe(201);
    for (const [field, reason] of [[required, "required"], [route, "form"], [filter, "filter"]] as const) {
      const impact = await preview(field.id);
      expect(impact.blockers).toEqual([reason]);
      expect((await detach(field.id, impact.guard)).status).toBe(409);
    }

    const guarded = (id: string, guard: string, flag: string) => reqJson(h.app, admin.jar,
      fields + "/" + id + "?expectedVersion=1&removalGuard=" + guard + "&" + flag + "=1", { method: "DELETE" });
    const requiredImpact = await preview(required.id);
    expect(requiredImpact.canUndoRequired).toBe(true);
    expect((await guarded(required.id, requiredImpact.guard, "undoCreation")).status).toBe(200);
    const expired = await create({ name: "Expired", fieldType: "text", required: true });
    const recent = await preview(expired.id);
    const normalNow = h.clock.now;
    h.clock.now = () => new Date(normalNow().getTime() + 60_000);
    try {
      expect((await guarded(expired.id, recent.guard, "undoCreation")).status).toBe(409);
    } finally { h.clock.now = normalNow; }
    expect((await guarded(expired.id, recent.guard, "undoCreation")).status).toBe(200);
    expect((await guarded(route.id, (await preview(route.id)).guard, "undoCreation")).status).toBe(409);

    const old = await preview(filter.id);
    const linked = old.filterViews[0]!;
    const tabPath = base + "/views/" + linked.id;
    const other = price.id + ":1200";
    expect((await reqJson(h.app, admin.jar, tabPath, { method: "PATCH", body: {
      expectedVersion: linked.version, filters: { cf: [filter.id + ":__empty__", other] },
    } })).status).toBe(200);
    expect((await guarded(filter.id, old.guard, "clearViewFilters")).status).toBe(409);
    const fresh = await preview(filter.id);
    denyViews = true;
    expect((await preview(filter.id)).canClearFilters).toBe(false);
    expect((await guarded(filter.id, fresh.guard, "clearViewFilters")).status).toBe(403);
    denyViews = false;
    expect((await guarded(filter.id, fresh.guard, "clearViewFilters")).status).toBe(200);
    const views = await h.db.uow.run(repos => repos.projectViewTabs.listByProject(project.id));
    expect(views[0]?.filters.cf).toEqual([other]);
    expect(views[0]?.version).toBe(linked.version + 2);

    // A delegated form writes on behalf of the submitter. The publisher
    // cannot treat this value as their own trial after withdrawing the form.
    const form = await reqJson<{ editor: { form: { token: string } } }>(h.app, admin.jar, base + "/planning");
    const send = (key: string) => reqJson(h.app, member.jar, `/api/v1/workspaces/${workspaceId}/requests`, {
      method: "POST", body: { token: form.data.editor.form.token, key, title: "Request", requestType: "Issue",
        description: "Report", dueOn: null },
    });
    expect((await send("initial-request-182")).status).toBe(200);
    const writer = await h.db.kysely.selectFrom("task_custom_field_values").select("updated_by")
      .where("field_id", "=", route.id).executeTakeFirst();
    expect(writer?.updated_by).toBe(member.userId);
    expect((await preview(route.id)).level).toBe("shared");
    expect((await reqJson(h.app, admin.jar, base + "/planning", {
      method: "PUT", body: { action: "form", enabled: false },
    })).status).toBe(400);
    const stop = () => reqJson(h.app, admin.jar, base + "/planning", {
      method: "PUT", body: { action: "form", enabled: false, revision: 1 },
    });
    if (h.driver === "postgres") {
      // Pause the request with its form lock held and start unpublishing.
      // Count actual row-lock attempts so a retried deadlock cannot pass.
      const uow = h.db.uow;
      const run = uow.run.bind(uow);
      let reached!: () => void, release!: () => void, beforeProjectLock!: () => void;
      let saves = 0, submissions = 0;
      const attempting = new Promise<void>(resolve => { beforeProjectLock = resolve; });
      const locked = new Promise<void>(resolve => { reached = resolve; });
      const gate = new Promise<void>(resolve => { release = resolve; });
      uow.run = fn => run(async repos => {
        const lockProject = repos.projects.findByIdForUpdate.bind(repos.projects);
        repos.projects.findByIdForUpdate = id => {
          if (id === project.id) beforeProjectLock();
          return lockProject(id);
        };
        const planning = repos.portfolios.planning.bind(repos.portfolios);
        const savePlan = repos.portfolios.savePlan.bind(repos.portfolios);
        repos.portfolios.planning = async (...args) => {
          const rows = await planning(...args);
          if (args[2] && args[1] === "form") { submissions++; reached(); await gate; }
          return rows;
        };
        repos.portfolios.savePlan = args => { saves++; return savePlan(args); };
        return fn(repos);
      });
      try {
        const submission = send("concurrent-request-182");
        await Promise.race([locked, submission.then(() => { throw new Error("missing form lock"); })]);
        const unpublish = stop();
        await Promise.race([attempting, unpublish.then(() => { throw new Error("missing project lock"); })]);
        release();
        expect((await Promise.all([submission, unpublish])).map(r => r.status)).toEqual([200, 200]);
        expect([saves, submissions]).toEqual([1, 1]);
      } finally { release(); uow.run = run; }
    } else expect((await stop()).status).toBe(200);
    expect(await preview(route.id)).toMatchObject({ blockers: [], level: "shared" });
  });

  it("supports CRUD, options cleanup, soft-delete/restore, reorder, and concurrency guards", async () => {
    const h = await createHarness();
    const { jar: adminJar, userId: adminId } = await bootstrapAndSignUp(
      h,
      "admin@example.com",
      "Admin",
      true,
    );
    const ws = await reqJson<CreateWorkspaceResponse>(
      h.app,
      adminJar,
      "/api/v1/workspaces",
      { method: "POST", body: { name: "CF WS", slug: `cf-${Date.now()}` } },
    );
    const prj = await reqJson<ProjectResponse>(
      h.app,
      adminJar,
      `/api/v1/workspaces/${ws.data.workspace.id}/projects`,
      { method: "POST", body: { name: "CF Project", visibility: "workspace" } },
    );
    const projectId = prj.data.project.id;

    const projectFields = `/api/v1/projects/${projectId}/custom-fields`;
    const workspaceFields = `/api/v1/workspaces/${ws.data.workspace.id}/custom-fields`;
    const malformedOptions = [{ label: "First" }, { label: "Last", typo: "private-value" }];
    const rejectOptions = async (path: string, method: "POST" | "PATCH", input: object) => {
      const response = await reqJson(h.app, adminJar, path, {
        method, body: { ...input, options: malformedOptions },
      });
      expect(response.status).toBe(400);
      expect(response.data).toMatchObject({ error: { details: { fields: ["typo"] } } });
      expect(JSON.stringify(response.data)).not.toContain("private-value");
    };
    for (const path of [projectFields, workspaceFields]) {
      const before = await reqJson(h.app, adminJar, path, { method: "GET" });
      expect(before.status).toBe(200);
      await rejectOptions(path, "POST", { name: "Severity", fieldType: "single_select" });
      expect((await reqJson(h.app, adminJar, path, { method: "GET" })).data).toEqual(before.data);
    }
    const library = await reqJson<WorkspaceCustomFieldResponse>(h.app, adminJar, workspaceFields, {
      method: "POST", body: { name: "Library", fieldType: "single_select", options: [{ label: "Keep" }] },
    });
    expect(library.status).toBe(201);
    const impactPath = workspaceFields + "/" + library.data.field.id + "/impact";
    const impact = await reqJson(h.app, adminJar, impactPath, { method: "GET" });
    expect(impact.status).toBe(200);
    expect(impact.data).toMatchObject({ field: { id: library.data.field.id },
      linkedProjects: [], totalLinkedProjects: 0, totalValueCount: 0, automationRuleCount: 0 });
    const outsider = await bootstrapAndSignUp(h, "impact-outsider@example.com", "Outsider");
    const denied = await reqJson(h.app, outsider.jar, impactPath, { method: "GET" });
    expect(denied.status).toBe(403);
    expect(denied.data).not.toHaveProperty("field");
    const libraryBefore = await reqJson(h.app, adminJar, workspaceFields, { method: "GET" });
    await rejectOptions(workspaceFields + "/" + library.data.field.id, "PATCH", {
      name: "Not applied", expectedVersion: library.data.field.version,
    });
    expect((await reqJson(h.app, adminJar, workspaceFields, { method: "GET" })).data).toEqual(libraryBefore.data);
    const libraryId = library.data.field.id;
    const renamed = await reqJson<WorkspaceCustomFieldResponse>(h.app, adminJar, workspaceFields + "/" + libraryId, {
      method: "PATCH", body: { name: "Renamed library", expectedVersion: library.data.field.version },
    });
    expect(renamed.status).toBe(200);
    expect(renamed.data.field.name).toBe("Renamed library");
    const removedLibrary = await reqJson(h.app, adminJar,
      workspaceFields + "/" + libraryId + "?expectedVersion=" + renamed.data.field.version, { method: "DELETE" });
    expect(removedLibrary.status).toBe(200);
    const workspaceId = ws.data.workspace.id;
    const member = await bootstrapAndSignUp(h, "member-fields@example.com", "Member");
    await h.db.uow.run(async repos => {
      await repos.memberships.create({ id: h.idGenerator.next("mbr"), workspaceId, userId: member.userId,
        role: "member", createdAt: h.clock.now().toISOString() });
    });
    const rejectWrite = async (eventType: string, target: string, method: string, path: string, body?: object) => {
      const verify = await guardRejectedWrite(h.db, fieldTargets, {
        workspace_id: workspaceId, event_type: eventType, actor_user_id: member.userId,
        target_id: target, channel: "web", reason_code: "FORBIDDEN",
      });
      expect((await reqJson(h.app, member.jar, path, { method, body })).status).toBe(403);
      await verify();
    };
    await rejectWrite("project.custom_field.create", projectId, "POST", projectFields,
      { name: "Restricted", fieldType: "text" });
    // Create single_select field
    const created1 = await reqJson<CustomFieldDefinitionResponse>(
      h.app,
      adminJar,
      `/api/v1/projects/${projectId}/custom-fields`,
      {
        method: "POST",
        body: {
          name: "Severity",
          description: "Incident severity",
          fieldType: "single_select",
          options: [
            { label: "High", color: "red" },
            { label: "Low", color: "slate" },
          ],
        },
      },
    );
    expect(created1.status).toBe(201);
    const sevField = created1.data.field;
    expect(sevField.options).toHaveLength(2);
    const beforeEdit = await reqJson(h.app, adminJar, projectFields, { method: "GET" });
    await rejectOptions(projectFields + "/" + sevField.id, "PATCH", {
      name: "Not applied", expectedVersion: sevField.version,
    });
    expect((await reqJson(h.app, adminJar, projectFields, { method: "GET" })).data).toEqual(beforeEdit.data);
    const highOpt = sevField.options[0]!;
    const lowOpt = sevField.options[1]!;

    // Case-insensitive duplicate active name -> 409 CONFLICT
    const dup = await reqJson(
      h.app,
      adminJar,
      `/api/v1/projects/${projectId}/custom-fields`,
      {
        method: "POST",
        body: { name: "severity", fieldType: "text" },
      },
    );
    expect(dup.status).toBe(409);

    // Create second field (number)
    const created2 = await reqJson<CustomFieldDefinitionResponse>(
      h.app,
      adminJar,
      `/api/v1/projects/${projectId}/custom-fields`,
      { method: "POST", body: { name: "Points", fieldType: "number" } },
    );
    expect(created2.status).toBe(201);
    const pointsField = created2.data.field;

    // Reorder [points, severity]
    const orderPath = `/api/v1/projects/${projectId}/custom-fields/reorder`;
    const reorder = (expectedOrder?: string[]) => reqJson(h.app, adminJar, orderPath, {
      method: "PUT", body: { fieldIds: [pointsField.id, sevField.id], expectedOrder },
    });
    await rejectWrite("project.custom_field.reorder", projectId, "PUT", orderPath,
      { expectedOrder: [sevField.id, pointsField.id], fieldIds: [pointsField.id, sevField.id] });
    const verifyOrder = await guardRejectedWrite(h.db, fieldTargets);
    expect((await reorder()).status).toBe(400);
    await verifyOrder();
    expect((await reorder([pointsField.id, sevField.id])).status).toBe(409);
    await verifyOrder();
    const reordered = await reqJson<CustomFieldDefinitionListResponse>(
      h.app,
      adminJar,
      `/api/v1/projects/${projectId}/custom-fields/reorder`,
      { method: "PUT", body: { expectedOrder: [sevField.id, pointsField.id], fieldIds: [pointsField.id, sevField.id] } },
    );
    expect(reordered.status).toBe(200);
    expect(reordered.data.fields.map((f) => f.id)).toEqual([
      pointsField.id,
      sevField.id,
    ]);

    // Stale expectedVersion update -> 409
    const verifyEditField = await guardRejectedWrite(h.db, fieldTargets);
    expect((await reqJson(h.app, adminJar, `/api/v1/projects/${projectId}/custom-fields/${sevField.id}`,
      { method: "PATCH", body: { name: "Priority" } })).status).toBe(400);
    await verifyEditField();
    const stale = await reqJson(
      h.app,
      adminJar,
      `/api/v1/projects/${projectId}/custom-fields/${sevField.id}`,
      { method: "PATCH", body: { expectedVersion: 1, name: "Priority" } },
    );
    expect(stale.status).toBe(409);
    await verifyEditField();

    expect(stale.data).toMatchObject({ error: { code: "VERSION_CONFLICT", currentVersion: 2 } });

    // Assign Low option on task, then remove Low option -> cleans task value
    const taskRes = await reqJson<TaskResponse>(
      h.app,
      adminJar,
      `/api/v1/projects/${projectId}/tasks`,
      {
        method: "POST",
        body: {
          title: "Severity task",
          customFields: { [sevField.id]: lowOpt.id },
        },
      },
    );
    expect(taskRes.status).toBe(201);
    expect(taskRes.data.task.customFields).toEqual({ [sevField.id]: lowOpt.id });

    // Inject unknown option cfo_* -> 400
    const forgedOpt = await reqJson(
      h.app,
      adminJar,
      `/api/v1/projects/${projectId}/custom-fields/${sevField.id}`,
      {
        method: "PATCH",
        body: {
          expectedVersion: 2,
          options: [{ id: "cfo_01hqw4k0g5j9z0000000099999", label: "Fake" }],
        },
      },
    );
    expect(forgedOpt.status).toBe(400);

    // Valid option removal cleans existing task reference
    const updOpt = await reqJson<CustomFieldDefinitionResponse>(
      h.app,
      adminJar,
      `/api/v1/projects/${projectId}/custom-fields/${sevField.id}`,
      {
        method: "PATCH",
        body: {
          expectedVersion: 2,
          options: [{ id: highOpt.id, label: "High", color: "red" }],
        },
      },
    );
    expect(updOpt.status).toBe(200);
    const taskAfterOptRemove = await reqJson<TaskResponse>(
      h.app,
      adminJar,
      `/api/v1/tasks/${taskRes.data.task.id}`,
    );
    expect(taskAfterOptRemove.data.task.customFields).toBeUndefined();

    // Soft-delete severity -> reuse "Severity" name -> restore old fails with 409
    const fieldPath = `/api/v1/projects/${projectId}/custom-fields/${sevField.id}`;
    const events = (type: string) => h.db.kysely.selectFrom("outbox_events").select("target_id")
      .where("event_type", "=", type).where("target_id", "=", sevField.id).execute();
    for (const [query, status] of [["", 400], ["?expectedVersion=-1", 400], ["?expectedVersion=1", 409]] as const) {
      const verifyDeleteField = await guardRejectedWrite(h.db, fieldTargets);
      const rejected = await reqJson(h.app, adminJar, fieldPath + query, { method: "DELETE" });
      expect(rejected.status).toBe(status);
      if (status === 409) expect(rejected.data).toMatchObject({ error: { code: "VERSION_CONFLICT" } });
      await verifyDeleteField();
    }
    const verifyAmbiguous = await guardRejectedWrite(h.db, fieldTargets);
    const ambiguous = await reqJson(h.app, adminJar, fieldPath + "?expectedVersion=1", {
      method: "DELETE", body: { expectedVersion: updOpt.data.field.version },
    });
    expect(ambiguous.status).toBe(400);
    await verifyAmbiguous();
    expect(await events("project.custom_field.deleted")).toHaveLength(0);
    await rejectWrite("project.custom_field.update", projectId, "PATCH", fieldPath,
      { name: "Restricted", expectedVersion: updOpt.data.field.version });
    await rejectWrite("project.custom_field.delete", sevField.id, "DELETE",
      fieldPath + "?expectedVersion=" + updOpt.data.field.version);
    const del = await reqJson<CustomFieldDefinitionResponse>(
      h.app,
      adminJar,
      `/api/v1/projects/${projectId}/custom-fields/${sevField.id}?expectedVersion=${updOpt.data.field.version}`,
      { method: "DELETE" },
    );
    expect(del.status).toBe(200);
    expect(del.data.field.deletedAt).not.toBeNull();
    await rejectWrite("project.custom_field.restore", sevField.id, "POST", fieldPath + "/restore",
      { expectedVersion: del.data.field.version });

    for (const [body, status] of [[{}, 400], [{ expectedVersion: 0 }, 400], [{ expectedVersion: updOpt.data.field.version }, 409]] as const) {
      const verifyRestoreField = await guardRejectedWrite(h.db, fieldTargets);
      const rejected = await reqJson(h.app, adminJar, fieldPath + "/restore", { method: "POST", body });
      expect(rejected.status).toBe(status);
      if (status === 409) expect(rejected.data).toMatchObject({ error: { code: "VERSION_CONFLICT" } });
      await verifyRestoreField();
    }
    expect(await events("project.custom_field.restored")).toHaveLength(0);

    const reusedName = await reqJson<CustomFieldDefinitionResponse>(
      h.app,
      adminJar,
      `/api/v1/projects/${projectId}/custom-fields`,
      { method: "POST", body: { name: "Severity", fieldType: "text" } },
    );
    expect(reusedName.status).toBe(201);

    const restoreConflict = await reqJson(
      h.app,
      adminJar,
      `/api/v1/projects/${projectId}/custom-fields/${sevField.id}/restore`,
      { method: "POST", body: { expectedVersion: del.data.field.version } },
    );
    expect(restoreConflict.status).toBe(409);

    // Delete conflicting new field, then restore old succeeds
    await reqJson(
      h.app,
      adminJar,
      `/api/v1/projects/${projectId}/custom-fields/${reusedName.data.field.id}?expectedVersion=${reusedName.data.field.version}`,
      { method: "DELETE" },
    );
    const restored = await reqJson<CustomFieldDefinitionResponse>(
      h.app,
      adminJar,
      `/api/v1/projects/${projectId}/custom-fields/${sevField.id}/restore`,
      { method: "POST", body: { expectedVersion: del.data.field.version } },
    );
    expect(restored.status).toBe(200);
    expect(restored.data.field.deletedAt).toBeNull();
    const audits = await h.db.uow.run(repos => repos.outbox.listByWorkspace(workspaceId));
    for (const [eventType, targetId] of [
      ["workspace.custom_field.created", libraryId], ["workspace.custom_field.updated", libraryId],
      ["workspace.custom_field.deleted", libraryId],
      ["project.custom_field.created", sevField.id], ["project.custom_field.updated", sevField.id],
      ["project.custom_field.reordered", projectId], ["project.custom_field.deleted", sevField.id],
      ["project.custom_field.restored", sevField.id],
    ] as const) {
      expect(audits, eventType).toContainEqual(expect.objectContaining({
        eventType, targetId, actorUserId: adminId, outcome: "succeeded",
      }));
    }
  });

  it("enforces required fields, validates all 7 value types, checks SQL/memory filter parity, cleans moveTask, and enforces AccessKit Dual + MCP", async () => {
    const denyAdminForUser = new Set<UserId>();
    const h = await createHarness({
      accessKitMode: "dual",
      extraDeniesForWorkspace: () => [],
    });

    const admin = await bootstrapAndSignUp(h, "owner@example.com", "Owner", true);
    const outsider = await bootstrapAndSignUp(h, "outsider@example.com", "Outsider");
    const ws = await reqJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "/api/v1/workspaces",
      { method: "POST", body: { name: "CF Parity WS", slug: `cfp-${Date.now()}` } },
    );
    const wsId = ws.data.workspace.id;

    const member = await bootstrapAndSignUp(h, "member@example.com", "Member");
    await h.db.uow.run(async (repos) => {
      await repos.memberships.create({
        id: h.idGenerator.next("mbr"),
        workspaceId: wsId,
        userId: member.userId,
        role: "member",
        createdAt: h.clock.now().toISOString(),
      });
    });

    const prjA = await reqJson<ProjectResponse>(
      h.app,
      admin.jar,
      `/api/v1/workspaces/${wsId}/projects`,
      { method: "POST", body: { name: "Project A", visibility: "workspace" } },
    );
    const prjB = await reqJson<ProjectResponse>(
      h.app,
      admin.jar,
      `/api/v1/workspaces/${wsId}/projects`,
      { method: "POST", body: { name: "Project B", visibility: "workspace" } },
    );
    const projectA = prjA.data.project.id;
    const projectB = prjB.data.project.id;

    // Non-admin member cannot create custom fields (403)
    const memberCreate = await reqJson(
      h.app,
      member.jar,
      `/api/v1/projects/${projectA}/custom-fields`,
      { method: "POST", body: { name: "Blocked", fieldType: "text" } },
    );
    expect(memberCreate.status).toBe(403);

    // Create all 7 types (text required)
    const fText = (
      await reqJson<CustomFieldDefinitionResponse>(
        h.app,
        admin.jar,
        `/api/v1/projects/${projectA}/custom-fields`,
        { method: "POST", body: { name: "Summary", fieldType: "text", required: true } },
      )
    ).data.field;
    const fNum = (
      await reqJson<CustomFieldDefinitionResponse>(
        h.app,
        admin.jar,
        `/api/v1/projects/${projectA}/custom-fields`,
        { method: "POST", body: { name: "Score", fieldType: "number" } },
      )
    ).data.field;
    const fDate = (
      await reqJson<CustomFieldDefinitionResponse>(
        h.app,
        admin.jar,
        `/api/v1/projects/${projectA}/custom-fields`,
        { method: "POST", body: { name: "TargetDate", fieldType: "date" } },
      )
    ).data.field;
    const fBool = (
      await reqJson<CustomFieldDefinitionResponse>(
        h.app,
        admin.jar,
        `/api/v1/projects/${projectA}/custom-fields`,
        { method: "POST", body: { name: "Billable", fieldType: "boolean" } },
      )
    ).data.field;
    const fUser = (
      await reqJson<CustomFieldDefinitionResponse>(
        h.app,
        admin.jar,
        `/api/v1/projects/${projectA}/custom-fields`,
        { method: "POST", body: { name: "Reviewer", fieldType: "user" } },
      )
    ).data.field;
    const fSingle = (
      await reqJson<CustomFieldDefinitionResponse>(
        h.app,
        admin.jar,
        `/api/v1/projects/${projectA}/custom-fields`,
        {
          method: "POST",
          body: {
            name: "Env",
            fieldType: "single_select",
            options: [{ label: "Prod" }, { label: "Staging" }],
          },
        },
      )
    ).data.field;
    const fMulti = (
      await reqJson<CustomFieldDefinitionResponse>(
        h.app,
        admin.jar,
        `/api/v1/projects/${projectA}/custom-fields`,
        {
          method: "POST",
          body: {
            name: "Tags",
            fieldType: "multi_select",
            options: [{ label: "Backend" }, { label: "Security" }],
          },
        },
      )
    ).data.field;

    // Missing required field on createTask -> 400 and rolls back task insert
    const badCreate = await reqJson(
      h.app,
      admin.jar,
      `/api/v1/projects/${projectA}/tasks`,
      { method: "POST", body: { title: "Missing required" } },
    );
    expect(badCreate.status).toBe(400);
    const listAfterBad = await reqJson<TaskListResponse>(
      h.app,
      admin.jar,
      `/api/v1/projects/${projectA}/tasks`,
    );
    expect(listAfterBad.data.tasks).toHaveLength(0);

    // Cross-workspace user rejected -> 400
    const badUserCreate = await reqJson(
      h.app,
      admin.jar,
      `/api/v1/projects/${projectA}/tasks`,
      {
        method: "POST",
        body: {
          title: "Outsider user",
          customFields: { [fText.id]: "ok", [fUser.id]: outsider.userId },
        },
      },
    );
    expect(badUserCreate.status).toBe(400);

    const optProd = fSingle.options[0]!.id;
    const optBackend = fMulti.options[0]!.id;
    const optSec = fMulti.options[1]!.id;

    // Task 1: all 7 fields populated
    const t1 = (
      await reqJson<TaskResponse>(
        h.app,
        admin.jar,
        `/api/v1/projects/${projectA}/tasks`,
        {
          method: "POST",
          body: {
            title: "Task 1",
            customFields: {
              [fText.id]: "alpha",
              [fNum.id]: 0,
              [fDate.id]: "2026-12-20",
              [fBool.id]: true,
              [fUser.id]: member.userId,
              [fSingle.id]: optProd,
              [fMulti.id]: [optSec, optBackend],
            },
          },
        },
      )
    ).data.task;

    // Task 2: only required text field + negative number, empty tags
    const t2 = (
      await reqJson<TaskResponse>(
        h.app,
        admin.jar,
        `/api/v1/projects/${projectA}/tasks`,
        {
          method: "POST",
          body: {
            title: "Task 2",
            customFields: {
              [fText.id]: "beta",
              [fNum.id]: -3.5,
              [fBool.id]: false,
            },
          },
        },
      )
    ).data.task;

    // Subtask under t1 (inherits Project A)
    const sub1 = (
      await reqJson<TaskResponse>(
        h.app,
        admin.jar,
        `/api/v1/projects/${projectA}/tasks`,
        {
          method: "POST",
          body: {
            title: "Sub 1",
            parentTaskId: t1.id,
            inheritParentProject: true,
            customFields: { [fText.id]: "child-txt" },
          },
        },
      )
    ).data.task;

    // SEC-07 parity between getTask and listProjectTasks
    const fetchedT1 = await reqJson<TaskResponse>(
      h.app,
      admin.jar,
      `/api/v1/tasks/${t1.id}`,
    );
    const listedAll = await reqJson<TaskListResponse>(
      h.app,
      admin.jar,
      `/api/v1/projects/${projectA}/tasks`,
    );
    const listedT1 = listedAll.data.tasks.find((t) => t.id === t1.id)!;
    expect(fetchedT1.data.task.customFields).toEqual(listedT1.customFields);

    // SEC-06 SQL vs domain matchesTaskFilter parity across all types & __empty__
    const queries: Array<[string, Record<string, string | string[]>]> = [
      [`cf=${fNum.id}:0`, { [fNum.id]: "0" }],
      [`cf=${fNum.id}:-3.5`, { [fNum.id]: "-3.5" }],
      [`cf=${fBool.id}:true`, { [fBool.id]: "true" }],
      [`cf=${fUser.id}:${member.userId}`, { [fUser.id]: member.userId }],
      [`cf=${fSingle.id}:${optProd}`, { [fSingle.id]: optProd }],
      [`cf=${fMulti.id}:${optBackend}`, { [fMulti.id]: optBackend }],
      [`cf=${fMulti.id}:__empty__`, { [fMulti.id]: "__empty__" }],
      [
        `cf=${fText.id}:alpha&cf=${fDate.id}:2026-12-20`,
        { [fText.id]: "alpha", [fDate.id]: "2026-12-20" },
      ],
    ];
    for (const [qs] of queries) {
      const sqlRes = await reqJson<TaskListResponse>(
        h.app,
        admin.jar,
        `/api/v1/projects/${projectA}/tasks?${qs}`,
      );
      expect(sqlRes.status).toBe(200);
      const cfValues = new URLSearchParams(qs).getAll("cf");
      const baseFilter = resolveTaskFilter(
        { cf: cfValues },
        { now: h.clock.now(), timezone: "UTC", actorUserId: admin.userId },
      );
      expect(baseFilter.ok).toBe(true);
      const applied = sqlRes.data.filter?.customFields ?? [];
      expect(applied.length).toBeGreaterThan(0);
      const resolvedClauses = applied.map((c) => {
        const def = [fText, fNum, fDate, fBool, fUser, fSingle, fMulti].find(
          (d) => d.id === c.fieldId,
        )!;
        if (c.rawValue === "__empty__") {
          return { fieldId: def.id, fieldType: def.fieldType, isEmpty: true };
        }
        return {
          fieldId: def.id,
          fieldType: def.fieldType,
          ...(def.fieldType === "text" ? { textValue: c.rawValue } : {}),
          ...(def.fieldType === "number" ? { numberValue: Number(c.rawValue) } : {}),
          ...(def.fieldType === "date" ? { dateValue: c.rawValue } : {}),
          ...(def.fieldType === "user" ? { userValue: c.rawValue as UserId } : {}),
          ...(def.fieldType === "boolean" ? { boolValue: c.rawValue === "true" } : {}),
          ...(def.fieldType === "single_select" || def.fieldType === "multi_select"
            ? { optionId: c.rawValue as CustomFieldOptionId }
            : {}),
        };
      });
      if (baseFilter.ok) {
        const memIds = listedAll.data.tasks
          .filter((task) =>
            matchesTaskFilter(
              {
                statusId: task.statusId,
                sectionId: task.sectionId,
                assigneeId: task.assigneeId,
                createdBy: task.createdBy,
                dueOn: task.dueOn,
                completedAt: task.completedAt,
                parentTaskId: task.parentTaskId,
                deletedAt: null,
                customFields: task.customFields,
              },
              { ...baseFilter.filter, customFields: resolvedClauses },
            ),
          )
          .map((t) => t.id)
          .sort();
        expect(sqlRes.data.tasks.map((t) => t.id).sort()).toEqual(memIds);
      }
    }

    // The preview counts only non-empty values, including children, 0 and false.
    const usagePath = (id: string) => `/api/v1/projects/${projectA}/custom-fields?usageFor=${id}`;
    for (const [field, count] of [[fText, 3], [fNum, 2], [fBool, 2]] as const) {
      const preview = await reqJson<{ usage: { fieldId: string; visibleTasks: number } }>(
        h.app, admin.jar, usagePath(field.id),
      );
      expect(preview.status).toBe(200);
      expect(preview.data.usage).toEqual({ fieldId: field.id, visibleTasks: count });
    }
    expect((await reqJson(h.app, member.jar, usagePath(fText.id))).status).toBe(403);
    expect((await reqJson(h.app, admin.jar, usagePath("invalid"))).status).toBe(404);

    // Invalid cf filter -> 400
    const badFilter = await reqJson(
      h.app,
      admin.jar,
      `/api/v1/projects/${projectA}/tasks?cf=${fNum.id}:not-a-number`,
    );
    expect(badFilter.status).toBe(400);

    const retired = await reqJson(h.app, admin.jar,
      `/api/v1/projects/${projectA}/custom-fields/${fMulti.id}`, {
        method: "PATCH",
        body: { expectedVersion: fMulti.version, options: fMulti.options.map(({ id, label }) =>
          ({ id, label, archived: id === optBackend })) },
      });
    expect(retired.status).toBe(200);
    const fieldWrite = (input: object) => reqJson(h.app, admin.jar, `/api/v1/tasks/${t1.id}/custom-fields`,
      { method: "PUT", body: { ...input, values: { [fNum.id]: null } } });
    const verifyValue = await guardRejectedWrite(h.db, fieldTargets);
    expect((await fieldWrite({})).status).toBe(400);
    await verifyValue();
    expect((await fieldWrite({ expectedTaskVersion: t1.version + 1 })).status).toBe(409);
    await verifyValue();
    const retain = await reqJson<TaskCustomFieldValuesResponse>(
      h.app, admin.jar, `/api/v1/tasks/${t1.id}/custom-fields`,
      { method: "PUT", body: { expectedTaskVersion: t1.version, values: { [fMulti.id]: [optBackend] } } },
    );
    expect(retain.status).toBe(200);
    expect(retain.data.customFields[fMulti.id]).toEqual([optBackend]);
    const addRetired = await reqJson(
      h.app, admin.jar, `/api/v1/tasks/${t2.id}/custom-fields`,
      { method: "PUT", body: { expectedTaskVersion: t2.version, values: { [fMulti.id]: [optBackend] } } },
    );
    expect(addRetired.status).toBe(400);

    // Clear required field via PUT -> 400; valid clear on optional field -> 200
    const clearRequired = await reqJson(
      h.app,
      admin.jar,
      `/api/v1/tasks/${t1.id}/custom-fields`,
      { method: "PUT", body: { expectedTaskVersion: retain.data.taskVersion, values: { [fText.id]: null } } },
    );
    expect(clearRequired.status).toBe(400);

    const setValues = await reqJson<TaskCustomFieldValuesResponse>(
      h.app,
      admin.jar,
      `/api/v1/tasks/${t1.id}/custom-fields`,
      { method: "PUT", body: { expectedTaskVersion: retain.data.taskVersion, values: { [fNum.id]: null, [fBool.id]: false } } },
    );
    expect(setValues.status).toBe(200);
    expect(setValues.data.customFields[fBool.id]).toBe(false);
    expect(setValues.data.customFields[fNum.id]).toBeUndefined();

    // A rejected confirmation must roll back the parent and preserve the subtree.
    const checkMove = (customFieldGuard: string) => reqJson<{
      error: { details: { confirmation: string; tasks: number; values: number } };
    }>(h.app, admin.jar, `/api/v1/tasks/${t1.id}/move`, {
      method: "POST",
      body: { projectId: projectB, expectedVersion: setValues.data.taskVersion, customFieldGuard },
    });
    const evaluator = h.evaluator!;
    const evaluate = evaluator.evaluate.bind(evaluator);
    for (const action of ["read", "write"]) {
      evaluator.evaluate = input => input.resourceId === sub1.id && input.action === action
        ? { allowed: false, mode: "dual", matched: false, deniedByDualEnforcement: true,
            accessKitOutcome: "deny", reasonCode: "MANDATORY_DENY" }
        : evaluate(input);
      const events = () => h.db.kysely.selectFrom("outbox_events").selectAll().execute();
      const prior = await events();
      const verifyMove = await guardRejectedWrite(h.db, fieldTargets, {
        workspace_id: wsId, event_type: "task.move.denied", channel: "web",
        actor_user_id: admin.userId, target_id: t1.id, reason_code: "ACCESSKIT_DUAL_DENY",
      });
      const denied = await checkMove("check");
      expect(denied.status).toBe(403);
      await verifyMove();
      expect(JSON.stringify(denied.data)).not.toContain(sub1.id);
      const added = (await events()).filter(event => !prior.some(row => row.id === event.id));
      expect(added).toEqual([expect.objectContaining({
        event_type: "task.move.denied", target_id: t1.id, actor_user_id: admin.userId,
        outcome: "denied", reason_code: "ACCESSKIT_DUAL_DENY",
      })]);
      expect(added[0]!.payload_json).not.toContain(sub1.id);
      expect(JSON.parse(added[0]!.payload_json)).toMatchObject({ changedFields: ["projectId"] });
      evaluator.evaluate = evaluate;
      const current = await reqJson<TaskResponse>(h.app, admin.jar, "/api/v1/tasks/" + t1.id);
      expect(current.data.task).toMatchObject({ version: setValues.data.taskVersion, effectiveProjectId: projectA });
    }
    const preview = await checkMove("check");
    expect(preview.status).toBe(409);
    const impact = preview.data.error.details;
    expect(impact.tasks).toBe(2);
    expect(impact.values).toBeGreaterThanOrEqual(2);
    expect(impact.confirmation).toMatch(/^[a-f0-9]{64}$/);
    const childEdit = await reqJson(h.app, admin.jar, `/api/v1/tasks/${sub1.id}/custom-fields`, {
      method: "PUT", body: { expectedTaskVersion: sub1.version, values: { [fText.id]: "changed after preview" } },
    });
    expect(childEdit.status).toBe(200);
    expect((await h.db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.eventType === "task.custom_fields.updated" && e.targetId === sub1.id))
      .toEqual([expect.objectContaining({ actorUserId: admin.userId, outcome: "succeeded" })]);
    const recheck = await checkMove(impact.confirmation);
    expect(recheck.status).toBe(409);
    expect(recheck.data.error.details.confirmation).not.toBe(impact.confirmation);
    const unchanged = await reqJson<TaskResponse>(h.app, admin.jar, `/api/v1/tasks/${t1.id}`);
    expect(unchanged.data.task.effectiveProjectId).toBe(projectA);
    expect(unchanged.data.task.version).toBe(setValues.data.taskVersion);
    expect(unchanged.data.task.customFields?.[fBool.id]).toBe(false);

    // moveTask from Project A -> Project B clears old custom field values on parent & inherited subtask
    const moved = await reqJson<TaskResponse>(
      h.app,
      admin.jar,
      `/api/v1/tasks/${t1.id}/move`,
      {
        method: "POST",
        body: { projectId: projectB, expectedVersion: setValues.data.taskVersion, customFieldGuard: recheck.data.error.details.confirmation },
      },
    );
    expect(moved.status).toBe(200);
    expect(moved.data.task.effectiveProjectId).toBe(projectB);
    expect(moved.data.task.customFields).toBeUndefined();
    expect((await h.db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.eventType === "task.moved" && e.targetId === t1.id))
      .toEqual([expect.objectContaining({ actorUserId: admin.userId, outcome: "succeeded" })]);
    const movedSub = await reqJson<TaskResponse>(
      h.app,
      admin.jar,
      `/api/v1/tasks/${sub1.id}`,
    );
    expect(movedSub.data.task.customFields).toBeUndefined();

    // MCP end-to-end tool round-trip
    const identityRow = await h.db.kysely
      .selectFrom("auth_identities")
      .select(["auth_subject"])
      .where("user_id", "=", admin.userId)
      .executeTakeFirstOrThrow();
    const adminSubject = identityRow.auth_subject;
    const mcpInit = await h.app.request("/mcp", {
      method: "POST",
      headers: {
        authorization: `Bearer subject:${adminSubject}`,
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
          clientInfo: { name: "cf-test", version: "1.0.0" },
        },
      }),
    });
    expect(mcpInit.status).toBe(200);
    const sid = mcpInit.headers.get("mcp-session-id")!;
    expect(sid).toBeTruthy();

    const rawTool = async (id: number, name: string, args: Record<string, unknown>) => {
      const r = await h.app.request("/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer subject:${adminSubject}`,
          "mcp-session-id": sid,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      const json = await parseMcpJsonOrSse(r);
      const res = json.result as { content?: Array<{ text?: string }>; isError?: boolean };
      return res;
    };
    const callMcp = async (id: number, name: string, args: Record<string, unknown>) => {
      const res = await rawTool(id, name, args);
      expect(res?.isError, JSON.stringify(res)).not.toBe(true);
      return JSON.parse(res.content![0]!.text!) as Record<string, unknown>;
    };

    const mcpCreated = (await callMcp(2, "create_custom_field", {
      projectId: projectB,
      name: "MCP Field",
      fieldType: "number",
    })) as { field: { id: CustomFieldId; version: number } };
    const mcpListed = (await callMcp(3, "list_custom_fields", {
      projectId: projectB,
    })) as { fields: Array<{ id: string }> };
    expect(mcpListed.fields.some((f) => f.id === mcpCreated.field.id)).toBe(true);

    const taskVersion = (await reqJson<TaskResponse>(h.app, admin.jar, `/api/v1/tasks/${t1.id}`)).data.task.version;
    let probe = 100;
    for (const [tool, args, key, version] of [
      ["update_custom_field", { projectId: projectB, fieldId: mcpCreated.field.id, name: "Rejected" },
        "expectedVersion", mcpCreated.field.version],
      ["set_task_custom_fields", { taskRef: t1.id, values: { [mcpCreated.field.id]: 77 } },
        "expectedTaskVersion", taskVersion],
    ] as const) {
      const verify = await guardRejectedWrite(h.db, fieldTargets);
      const missing = await rawTool(probe++, tool, args);
      expect(missing.isError).toBe(true);
      expect(missing.content?.[0]?.text).toContain(key);
      await verify();
      const conflict = await rawTool(probe++, tool, { ...args, [key]: version + 1 });
      expect(conflict.isError).toBe(true);
      expect(JSON.parse(conflict.content![0]!.text!).error).toMatchObject({
        status: 409, code: "VERSION_CONFLICT", currentVersion: version,
      });
      await verify();
    }
    const mcpUpdated = (await callMcp(4, "update_custom_field", {
      projectId: projectB,
      fieldId: mcpCreated.field.id,
      expectedVersion: mcpCreated.field.version,
      name: "MCP Field Renamed",
    })) as { field: { name: string } };
    expect(mcpUpdated.field.name).toBe("MCP Field Renamed");

    const mcpSet = (await callMcp(5, "set_task_custom_fields", {
      taskRef: t1.id,
      expectedTaskVersion: taskVersion,
      values: { [mcpCreated.field.id]: 99 },
    })) as { customFields: Record<string, unknown> };
    expect(mcpSet.customFields[mcpCreated.field.id]).toBe(99);

    // MCP create_task with required custom field
    const reqFieldB = (
      await reqJson<CustomFieldDefinitionResponse>(
        h.app,
        admin.jar,
        `/api/v1/projects/${projectB}/custom-fields`,
        { method: "POST", body: { name: "ReqCode", fieldType: "text", required: true } },
      )
    ).data.field;
    const mcpCreatedTask = (await callMcp(6, "create_task", {
      projectRef: projectB,
      title: "Created via MCP with Req",
      idempotencyKey: "mcp-cf-req-1",
      customFields: { [reqFieldB.id]: "REQ-42" },
    })) as { task: { id: string; customFields?: Record<string, unknown> } };
    expect(mcpCreatedTask.task.customFields?.[reqFieldB.id]).toBe("REQ-42");

    // View tab cf filter persistence & validation
    const badTab = await reqJson(
      h.app,
      admin.jar,
      `/api/v1/projects/${projectB}/views`,
      {
        method: "POST",
        body: {
          name: "Bad CF Tab",
          viewKind: "list",
          filters: { cf: ["not-a-valid-cf"] },
        },
      },
    );
    expect(badTab.status).toBe(400);

    const savedTab = await reqJson<{ tab: { filters: { cf?: string[] } } }>(
      h.app,
      admin.jar,
      `/api/v1/projects/${projectB}/views`,
      {
        method: "POST",
        body: {
          name: "CF Filtered Tab",
          viewKind: "list",
          filters: { cf: [`${reqFieldB.id}:REQ-42`] },
        },
      },
    );
    expect(savedTab.status).toBe(201);
    expect(savedTab.data.tab.filters.cf).toEqual([`${reqFieldB.id}:REQ-42`]);

    // Completing a recurring task preserves completion and carries active custom fields even when new required fields exist
    const recurSetup = await reqJson(
      h.app,
      admin.jar,
      `/api/v1/tasks/${mcpCreatedTask.task.id}/recurrence`,
      {
        method: "PUT",
        body: {
          frequency: "daily",
          interval: 1,
          endMode: "never",
          enabled: true,
        },
      },
    );
    expect(recurSetup.status).toBe(200);

    // Add a SECOND required custom field after the recurring task already existed
    const reqFieldB2 = (
      await reqJson<CustomFieldDefinitionResponse>(
        h.app,
        admin.jar,
        `/api/v1/projects/${projectB}/custom-fields`,
        { method: "POST", body: { name: "LaterRequired", fieldType: "text", required: true } },
      )
    ).data.field;
    expect(reqFieldB2.id).toBeTruthy();

    const taskBeforeComplete = await reqJson<TaskResponse>(
      h.app,
      admin.jar,
      `/api/v1/tasks/${mcpCreatedTask.task.id}`,
    );
    const completedRes = await reqJson<TaskResponse>(
      h.app,
      admin.jar,
      `/api/v1/tasks/${mcpCreatedTask.task.id}`,
      {
        method: "PATCH",
        body: {
          completedAt: "2026-12-08T01:00:00.000Z",
          expectedVersion: taskBeforeComplete.data.task.version,
        },
      },
    );
    expect(completedRes.status).toBe(200);
    expect(completedRes.data.task.completedAt).toBe("2026-12-08T01:00:00.000Z");
    const spawnedOccurrence = completedRes.data.nextRecurringTask;
    expect(spawnedOccurrence).toBeTruthy();
    expect(spawnedOccurrence!.customFields?.[reqFieldB.id]).toBe("REQ-42");

    const projBTasksAfter = await reqJson<TaskListResponse>(
      h.app,
      admin.jar,
      `/api/v1/projects/${projectB}/tasks`,
    );
    expect(
      projBTasksAfter.data.tasks.find((item) => item.id === spawnedOccurrence!.id)
        ?.customFields?.[reqFieldB.id],
    ).toBe("REQ-42");

    // 1,000-char incompressible multibyte UTF-8 text (~3,000 bytes > PG B-tree entry limit) writes & filters cleanly
    const longMultibyte = Array.from({ length: 1000 }, (_, idx) =>
      String.fromCodePoint(0x4e00 + idx),
    ).join("");
    const longTask = await reqJson<TaskResponse>(
      h.app,
      admin.jar,
      `/api/v1/projects/${projectB}/tasks`,
      {
        method: "POST",
        body: {
          title: "Long Multibyte CF Task",
          customFields: {
            [reqFieldB.id]: longMultibyte,
            [reqFieldB2.id]: "ok",
          },
        },
      },
    );
    expect(longTask.status).toBe(201);
    expect(longTask.data.task.customFields?.[reqFieldB.id]).toBe(longMultibyte);

    const longFiltered = await reqJson<TaskListResponse>(
      h.app,
      admin.jar,
      `/api/v1/projects/${projectB}/tasks?cf=${encodeURIComponent(`${reqFieldB.id}:${longMultibyte}`)}`,
    );
    expect(longFiltered.status).toBe(200);
    expect(longFiltered.data.tasks.map((t) => t.id)).toEqual([longTask.data.task.id]);

    // Text filter preserves leading/trailing whitespace, while whitespace-only number filter returns 400
    const paddedTask = await reqJson<TaskResponse>(
      h.app,
      admin.jar,
      `/api/v1/projects/${projectB}/tasks`,
      {
        method: "POST",
        body: {
          title: "Padded Text Task",
          customFields: {
            [reqFieldB.id]: " padded value ",
            [reqFieldB2.id]: "ok",
          },
        },
      },
    );
    expect(paddedTask.status).toBe(201);
    const unpaddedTask = await reqJson<TaskResponse>(
      h.app,
      admin.jar,
      `/api/v1/projects/${projectB}/tasks`,
      {
        method: "POST",
        body: {
          title: "Unpadded Text Task",
          customFields: {
            [reqFieldB.id]: "padded value",
            [reqFieldB2.id]: "ok",
          },
        },
      },
    );
    expect(unpaddedTask.status).toBe(201);

    const paddedFiltered = await reqJson<TaskListResponse>(
      h.app,
      admin.jar,
      `/api/v1/projects/${projectB}/tasks?cf=${encodeURIComponent(`${reqFieldB.id}: padded value `)}`,
    );
    expect(paddedFiltered.status).toBe(200);
    expect(paddedFiltered.data.tasks.map((t) => t.id)).toEqual([
      paddedTask.data.task.id,
    ]);

    const whitespaceNumberFilter = await reqJson(
      h.app,
      admin.jar,
      `/api/v1/projects/${projectB}/tasks?cf=${encodeURIComponent(`${mcpCreated.field.id}:   `)}`,
    );
    expect(whitespaceNumberFilter.status).toBe(400);

    expect(t2.customFields?.[fNum.id]).toBe(-3.5);
    expect(denyAdminForUser.size).toBe(0);
  });

  it("enforces AccessKit Dual denies on custom field admin/write even when legacy role allows", async () => {
    let denyActive = false;
    const h = await createHarness({
      accessKitMode: "dual",
      extraDeniesForWorkspace: () =>
        denyActive
          ? [
              {
                id: "deny_project_admin_cf",
                principalKinds: ["human", "service"],
                roles: [],
                action: "admin",
                subjectType: "project",
                conditions: [],
              },
              {
                id: "deny_task_write_cf",
                principalKinds: ["human", "service"],
                roles: [],
                action: "write",
                subjectType: "task",
                conditions: [],
              },
            ]
          : [],
    });

    const admin = await bootstrapAndSignUp(h, "dual@example.com", "Dual Admin", true);
    const ws = await reqJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "/api/v1/workspaces",
      { method: "POST", body: { name: "Dual CF WS", slug: `dcf-${Date.now()}` } },
    );
    const prj = await reqJson<ProjectResponse>(
      h.app,
      admin.jar,
      `/api/v1/workspaces/${ws.data.workspace.id}/projects`,
      { method: "POST", body: { name: "Dual CF Project", visibility: "workspace" } },
    );
    const projectId = prj.data.project.id;

    // Seed one field and task before enabling deny
    const cf = (
      await reqJson<CustomFieldDefinitionResponse>(
        h.app,
        admin.jar,
        `/api/v1/projects/${projectId}/custom-fields`,
        { method: "POST", body: { name: "Tag", fieldType: "text" } },
      )
    ).data.field;
    const task = (
      await reqJson<TaskResponse>(
        h.app,
        admin.jar,
        `/api/v1/projects/${projectId}/tasks`,
        { method: "POST", body: { title: "Dual Task" } },
      )
    ).data.task;

    // Now enable explicit AccessKit deny for this workspace
    denyActive = true;

    const deniedCreate = await reqJson(
      h.app,
      admin.jar,
      `/api/v1/projects/${projectId}/custom-fields`,
      { method: "POST", body: { name: "ShouldDeny", fieldType: "text" } },
    );
    expect(deniedCreate.status).toBe(403);
    expect((await reqJson(h.app, admin.jar, `/api/v1/projects/${projectId}/custom-fields/${cf.id}`,
      { method: "DELETE" })).status).toBe(403);

    const verifyDeniedCustomFieldsPut = await guardRejectedWrite(h.db, [...fieldTargets], {
      workspace_id: ws.data.workspace.id, event_type: "task.custom_fields.update", channel: "web",
      actor_user_id: admin.userId, target_id: task.id, reason_code: "ACCESSKIT_DUAL_DENY",
    });
    const deniedTaskWrite = await reqJson(
      h.app,
      admin.jar,
      `/api/v1/tasks/${task.id}/custom-fields`,
      { method: "PUT", body: { expectedTaskVersion: task.version, values: { [cf.id]: "blocked" } } },
    );
    expect(deniedTaskWrite.status).toBe(403);
    await verifyDeniedCustomFieldsPut();
    const retained = await reqJson<TaskResponse>(h.app, admin.jar, `/api/v1/tasks/${task.id}`);
    expect(retained.data.task.version).toBe(task.version);
    expect(retained.data.task.customFields?.[cf.id]).toBeUndefined();
  });

  it.skipIf(targetDriver() !== "postgres")(
    "serializes custom-field value writes with concurrent option removal on PostgreSQL",
    async () => {
      const h = await createHarness();
      const admin = await bootstrapAndSignUp(
        h,
        "pg-admin@example.com",
        "PG Admin",
        true,
      );

      const ws = await reqJson<CreateWorkspaceResponse>(
        h.app,
        admin.jar,
        "/api/v1/workspaces",
        { method: "POST", body: { name: "PG Lock WS", slug: `pglock-${Date.now()}` } },
      );
      expect(ws.status).toBe(201);
      const prj = await reqJson<ProjectResponse>(
        h.app,
        admin.jar,
        `/api/v1/workspaces/${ws.data.workspace.id}/projects`,
        { method: "POST", body: { name: "PG Lock Project", visibility: "workspace" } },
      );
      expect(prj.status).toBe(201);
      const projectId = prj.data.project.id;

      const createdFieldRes = await reqJson<CustomFieldDefinitionResponse>(
        h.app,
        admin.jar,
        `/api/v1/projects/${projectId}/custom-fields`,
        {
          method: "POST",
          body: {
            name: "Tier",
            fieldType: "single_select",
            options: [
              { label: "Keep", color: "green" },
              { label: "RemoveMe", color: "red" },
            ],
          },
        },
      );
      expect(createdFieldRes.status).toBe(201);
      const createdField = createdFieldRes.data.field;
      const optKeep = createdField.options.find((o) => o.label === "Keep")!;
      const optRemove = createdField.options.find((o) => o.label === "RemoveMe")!;
      expect(optKeep).toBeTruthy();
      expect(optRemove).toBeTruthy();

      const tasks = await Promise.all(
        [1, 2, 3, 4].map(async (idx) => {
          const r = await reqJson<TaskResponse>(
            h.app,
            admin.jar,
            `/api/v1/projects/${projectId}/tasks`,
            { method: "POST", body: { title: `Race Task ${idx}` } },
          );
          expect(r.status).toBe(201);
          return r.data.task;
        }),
      );

      // Concurrently remove optRemove while 4 writers attempt to assign optRemove
      const outcomes = await Promise.all([
        reqJson<CustomFieldDefinitionResponse>(
          h.app,
          admin.jar,
          `/api/v1/projects/${projectId}/custom-fields/${createdField.id}`,
          {
            method: "PATCH",
            body: {
              expectedVersion: createdField.version,
              options: [{ id: optKeep.id, label: "Keep", color: "green" }],
            },
          },
        ),
        ...tasks.map((task) =>
          reqJson<TaskCustomFieldValuesResponse>(
            h.app,
            admin.jar,
            `/api/v1/tasks/${task.id}/custom-fields`,
            {
              method: "PUT",
              body: { expectedTaskVersion: task.version, values: { [createdField.id]: optRemove.id } },
            },
          ),
        ),
      ]);

      expect(outcomes[0].status).toBe(200);
      for (const writeOutcome of outcomes.slice(1)) {
        expect([200, 400]).toContain(writeOutcome.status);
      }

      // Invariant: after option removal and concurrent writes settle, zero rows or hydrated tasks retain optRemove.id
      const rowsAfter = await h.db.kysely
        .selectFrom("task_custom_field_values")
        .select(["task_id", "option_id"])
        .where("field_id", "=", createdField.id)
        .execute();
      expect(rowsAfter.some((r) => r.option_id === optRemove.id)).toBe(false);

      const tasksAfter = await reqJson<TaskListResponse>(
        h.app,
        admin.jar,
        `/api/v1/projects/${projectId}/tasks`,
      );
      for (const t of tasksAfter.data.tasks) {
        expect(t.customFields?.[createdField.id]).not.toBe(optRemove.id);
      }
    },
  );
});
