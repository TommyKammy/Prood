import { fixtureWrite } from "../fixture-submission.js";
import { guardRejectedWrite, taskTargets } from "./rejected-write.js";
import { grantTestClient } from "../grant-mcp.js";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createRealtimeUseCases,
  createSystemIdGenerator,
  type McpTokenVerifier,
} from "@prood/application";
import {
  MCP_READ_SCOPE,
  MCP_REQUIRED_WHOAMI_SCOPE,
  MCP_WRITE_SCOPE,
  type CompleteProjectCycleResponse,
  type CreateWorkspaceResponse,
  type DecideTriageResponse,
  type DeleteProjectCycleResponse,
  type GithubWebhookDeliveryListResponse,
  type GithubWebhookReceiveResponse,
  type ProjectCycleListResponse,
  type ProjectCycleResponse,
  type ProjectGithubWebhookResponse,
  type ProjectResponse,
  type SimilarTasksResponse,
  type TaskGithubLinkListResponse,
  type TaskResponse,
  type TriageListResponse,
} from "@prood/contracts";
import type { TaskPublicId, UserId, WorkspaceId } from "@prood/domain";
import {
  createProodAccessKitEvaluator,
  type Rule,
} from "@prood/integration-accesskit";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createProodMcpServer } from "@prood/integration-mcp-sdk";
import { createAiSecretCipher } from "@prood/integration-llm";
import {
  parseBackupKeyMaterial,
  type KyselyBackedDatabaseClient,
} from "@prood/persistence-common";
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

const AUTH_SECRET = "test-secret-for-stage5b-pr40-dev-flow-001";
const WEBHOOK_CIPHER_KEY = "test-cipher-key-for-stage5b-pr40-32ch";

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

async function parseMcpJsonOrSse(
  res: Response,
): Promise<Record<string, unknown>> {
  const text = await res.text();
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    return JSON.parse(trimmed) as Record<string, unknown>;
  }
  const dataLine = trimmed.split("\n").find((line) => line.startsWith("data:"));
  if (!dataLine) {
    throw new Error(`Unexpected MCP response: ${text}`);
  }
  return JSON.parse(dataLine.slice(5).trim()) as Record<string, unknown>;
}

function targetDriver(): "sqlite" | "postgres" {
  return process.env.PROOD_TEST_DB === "postgres" ? "postgres" : "sqlite";
}

interface Harness {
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
  mcpScopes?: readonly string[];
}): Promise<Harness> {
  const driver = targetDriver();
  let currentMs = Date.parse("2026-12-08T03:00:00.000Z");
  const clock = { now: () => new Date(currentMs++) };

  let db: KyselyBackedDatabaseClient;
  let tempDir: string | null = null;
  let schemaName: string | null = null;

  if (driver === "sqlite") {
    tempDir = mkdtempSync(join(tmpdir(), "prood-5b-40-sqlite-"));
    db = createSqliteDatabase({ filePath: join(tempDir, "prood.sqlite") });
  } else {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required for PROOD_TEST_DB=postgres");
    }
    schemaName = `prood_5b_40_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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

  const grantedScopes = options?.mcpScopes ?? [
    MCP_REQUIRED_WHOAMI_SCOPE,
    MCP_READ_SCOPE,
    MCP_WRITE_SCOPE,
  ];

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
          clientId: "mcp-5b-40-client",
          scopes: [...grantedScopes],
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

  await grantTestClient(db.uow, "mcp-5b-40-client");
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
    aiSecretCipher: createAiSecretCipher(WEBHOOK_CIPHER_KEY),
    trustedOrigins: ["http://prood.test"],
    realtimeHub,
    routeRateLimit: false,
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

async function httpJson<T>(
  app: ReturnType<typeof createApp>,
  jar: CookieJar | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const res = await app.request(`http://prood.test${path}`, fixtureWrite(path, {
    method,
    headers: {
      origin: "http://prood.test",
      ...(jar && jar.toHeader() ? { cookie: jar.toHeader() } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }));
  if (jar) jar.updateFrom(res);
  return { status: res.status, data: (await res.json()) as T };
}

async function signUp(
  h: Harness,
  email: string,
  name: string,
  makeInstanceAdmin = false,
): Promise<{ jar: CookieJar; userId: UserId }> {
  const jar = new CookieJar();
  const up = await httpJson(h.app, jar, "POST", "/api/auth/sign-up/email", {
    email,
    password: "Password1234!",
    name,
  });
  expect(up.status).toBe(200);
  const me = await httpJson<{ user: { id: UserId } }>(
    h.app,
    jar,
    "GET",
    "/api/v1/me",
  );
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

async function addWorkspaceMember(
  h: Harness,
  workspaceId: WorkspaceId,
  userId: UserId,
  role: "admin" | "member" | "viewer",
): Promise<void> {
  await h.db.uow.run(async (repos) => {
    await repos.memberships.create({
      id: h.idGenerator.next("mbr"),
      workspaceId,
      userId,
      role,
      createdAt: h.clock.now().toISOString(),
    });
  });
}

async function initMcpSession(
  h: Harness,
  userId: UserId,
): Promise<{ sessionId: string; subject: string }> {
  const identities = await h.db.uow.run((repos) =>
    repos.users.listAuthIdentitiesForUser(userId),
  );
  const subject = identities[0]!.authSubject;
  const initRes = await h.app.request("http://prood.test/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer subject:${subject}`,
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
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    }),
  });
  expect(initRes.status).toBe(200);
  return { sessionId: initRes.headers.get("mcp-session-id")!, subject };
}

async function callMcp(
  app: ReturnType<typeof createApp>,
  subject: string,
  sessionId: string,
  method: string,
  params: Record<string, unknown>,
  id = 2,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await app.request("http://prood.test/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer subject:${subject}`,
      "mcp-session-id": sessionId,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return { status: res.status, body: await parseMcpJsonOrSse(res) };
}

function unwrapMcpTextJson<T>(body: Record<string, unknown>): T {
  const result = body.result as
    | { content?: Array<{ type: string; text?: string }>; isError?: boolean }
    | undefined;
  if (!result || result.isError) {
    throw new Error(`MCP tool error: ${JSON.stringify(body)}`);
  }
  const text = result.content?.[0]?.text ?? "{}";
  return JSON.parse(text) as T;
}

function signGithubPayload(secret: string, bodyText: string): string {
  const digest = createHmac("sha256", secret)
    .update(Buffer.from(bodyText, "utf8"))
    .digest("hex");
  return `sha256=${digest}`;
}

const cycleTargets = [...taskTargets, "project_cycles", "project_sections", "issue_key_counters"] as const;
const webhookTargets = ["project_github_webhooks", "github_webhook_deliveries", "task_github_links"] as const;

describe(`Stage 5B PR 40 — Dev Flow contracts (${targetDriver()})`, () => {
  it("upgrades v41 -> v42 idempotently and supports SQLite backup/restore round-trip", async () => {
    const driver = targetDriver();
    const clock = { now: () => new Date("2026-12-08T03:00:00.000Z") };

    let db: KyselyBackedDatabaseClient;
    let srcDir: string | null = null;
    let schemaName: string | null = null;
    if (driver === "sqlite") {
      srcDir = mkdtempSync(join(tmpdir(), "prood-5b-40-upg-"));
      extraTempDirs.push(srcDir);
      db = createSqliteDatabase({ filePath: join(srcDir, "source.sqlite") });
    } else {
      const databaseUrl = process.env.DATABASE_URL!;
      schemaName = `prood_5b_40_upg_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
      extraSchemas.push(schemaName);
      await createPostgresSchema(databaseUrl, schemaName);
      db = createPostgresDatabase({ connectionString: databaseUrl, schema: schemaName });
    }

    try {
      const pre = await db.migrate({ targetVersion: 41 });
      expect(pre.currentVersion).toBe(41);

      const upgraded = await db.migrate();
      expect(upgraded).toEqual({ appliedVersions: [42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });
      const rerun = await db.migrate();
      expect(rerun).toEqual({ appliedVersions: [], currentVersion: 90 });

      if (driver === "sqlite" && srcDir) {
        const bakDir = mkdtempSync(join(tmpdir(), "prood-5b-40-bak-"));
        extraTempDirs.push(bakDir);
        const backupFile = join(bakDir, "backup.json");
        const keyMaterial = parseBackupKeyMaterial(randomBytes(32).toString("base64"));
        const bak = await backupSqliteDatabase({
          sourcePath: join(srcDir, "source.sqlite"),
          outputPath: backupFile,
          encryptionKey: keyMaterial,
          clock,
        });
        expect(bak.schemaVersion).toBe(90);

        const restoredPath = join(bakDir, "restored.sqlite");
        const res = await restoreSqliteDatabase({
          inputPath: backupFile,
          targetPath: restoredPath,
          decryptionKey: keyMaterial,
        });
        expect(res.schemaVersion).toBe(90);
      }
    } finally {
      await db.close();
    }
  });

  it("inventories all cycle and webhook denials without retaining submitted values", async () => {
    const h = await createHarness();
    const admin = await signUp(h, "inventory-admin@example.com", "Admin", true);
    const marker = "AuditInventoryMarker";
    const viewer = await signUp(h, "inventory-viewer@example.com", marker);
    const ws = (await httpJson<CreateWorkspaceResponse>(h.app, admin.jar, "POST", "/api/v1/workspaces",
      { name: "Inventory WS", slug: "inventory-ws" })).data.workspace;
    await addWorkspaceMember(h, ws.id, viewer.userId, "viewer");
    const project = (await httpJson<ProjectResponse>(h.app, admin.jar, "POST",
      `/api/v1/workspaces/${ws.id}/projects`, { name: "Inventory", visibility: "workspace" })).data.project;
    const base = `/api/v1/projects/${project.id}`;
    const cycle = { name: marker, status: "active", startsOn: "2026-12-01", endsOn: "2026-12-14" };
    const created = await httpJson<ProjectCycleResponse>(h.app, admin.jar, "POST", base + "/cycles", cycle);
    expect(created.status).toBe(201);
    const path = "/cycles/" + created.data.cycle.id;
    const requests = [
      ["project.cycle.create", "POST", "/cycles", cycle],
      ["project.cycle.update", "PATCH", path, { name: marker, expectedVersion: 1 }],
      ["project.cycle.complete", "POST", path + "/complete", { expectedVersion: 1 }],
      ["project.cycle.delete", "DELETE", path + "?expectedVersion=1"],
      ["project.github_webhook.update", "PUT", "/github-webhook",
        { repositoryFullName: "Acme/" + marker, secret: marker.repeat(3) }],
      ["project.github_webhook.delete", "DELETE", "/github-webhook?expectedVersion=1"],
    ] as const;
    const inventory = readFileSync("docs/audit-inventory.md", "utf8");
    for (const [action, method, suffix, body] of requests) {
      const verify = await guardRejectedWrite(h.db, [...cycleTargets, ...webhookTargets], {
        workspace_id: ws.id, event_type: action + ".denied", actor_user_id: viewer.userId,
        channel: "web", target_id: project.id, reason_code: "FORBIDDEN",
      });
      const response = await httpJson(h.app, viewer.jar, method, base + suffix, body);
      await verify();
      expect(response.status, action).toBe(403);
      const eventType = action + ".denied";
      expect(inventory).toContain("| `" + eventType + "` |");
      const rows = await h.db.kysely.selectFrom("outbox_events").selectAll()
        .where("event_type", "=", eventType).where("project_id", "=", project.id).execute();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ action, outcome: "denied", actor_user_id: viewer.userId, target_id: project.id });
      expect(JSON.stringify(rows)).not.toMatch(/AuditInventoryMarker|inventory-viewer@example\.com/);
    }

    const verifySuccess = async (action: string, target: string) => {
      const rows = await h.db.kysely.selectFrom("outbox_events")
        .select(["actor_user_id", "target_id", "event_type", "reason_code", "channel"])
        .where("workspace_id", "=", ws.id).where("project_id", "=", project.id)
        .where("action", "=", action).where("outcome", "=", "succeeded").execute();
      expect(rows).toEqual([{ actor_user_id: admin.userId, target_id: target, event_type: action + "d",
        reason_code: null, channel: "web" }]);
    };
    const current = created.data.cycle;
    await verifySuccess("project.cycle.create", current.id);
    const updated = await httpJson<ProjectCycleResponse>(h.app, admin.jar, "PATCH", base + path,
      { expectedVersion: current.version, name: "Renamed" });
    expect(updated.status).toBe(200);
    await verifySuccess("project.cycle.update", current.id);
    const completed = await httpJson<CompleteProjectCycleResponse>(h.app, admin.jar, "POST",
      base + path + "/complete", { expectedVersion: updated.data.cycle.version });
    expect(completed.status).toBe(200);
    await verifySuccess("project.cycle.complete", current.id);
    expect((await httpJson(h.app, admin.jar, "DELETE",
      base + path + "?expectedVersion=" + completed.data.cycle.version)).status).toBe(200);
    await verifySuccess("project.cycle.delete", current.id);
    const hook = await httpJson<ProjectGithubWebhookResponse>(h.app, admin.jar, "PUT", base + "/github-webhook",
      { repositoryFullName: "Acme/Fixture", enabled: false });
    expect(hook.status).toBe(200);
    const webhook = hook.data.webhook!;
    await verifySuccess("project.github_webhook.update", webhook.id);
    expect((await httpJson(h.app, admin.jar, "DELETE",
      base + "/github-webhook?expectedVersion=" + webhook.version)).status).toBe(200);
    await verifySuccess("project.github_webhook.delete", webhook.id);
  });

  it("creates and completes a cycle and decides triage through MCP with displayed versions", async () => {
    const h = await createHarness();
    const admin = await signUp(h, "mcp143@example.com", "Admin", true);
    const ws = (await httpJson<CreateWorkspaceResponse>(h.app, admin.jar, "POST", "/api/v1/workspaces",
      { name: "MCP WS", slug: "mcp-143" })).data.workspace;
    const prj = (await httpJson<ProjectResponse>(h.app, admin.jar, "POST",
      `/api/v1/workspaces/${ws.id}/projects`, { name: "MCP Project" })).data.project;
    const mcpSess = await initMcpSession(h, admin.userId);
    const invoke = async <T>(name: string, args: Record<string, unknown>) => {
      const response = await callMcp(h.app, mcpSess.subject, mcpSess.sessionId, "tools/call",
        { name, arguments: { projectId: prj.id, ...args } });
      return unwrapMcpTextJson<T>(response.body);
    };
    const conflict = async (name: string, args: Record<string, unknown>) => {
      const verify = await guardRejectedWrite(h.db, cycleTargets);
      const response = await callMcp(h.app, mcpSess.subject, mcpSess.sessionId, "tools/call",
        { name, arguments: { projectId: prj.id, ...args } });
      const result = response.body.result as { isError: boolean; content: { text: string }[] };
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0]!.text)).toMatchObject({ error: { status: 409, code: "VERSION_CONFLICT" } });
      await verify();
    };
    const pending = (await httpJson<TaskResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${prj.id}/tasks`,
      { title: "Pending", triageState: "pending" })).data.task;
    const missingVersion = async (name: string, args: Record<string, unknown>) => {
      const verify = await guardRejectedWrite(h.db, cycleTargets);
      const missing = await callMcp(h.app, mcpSess.subject, mcpSess.sessionId, "tools/call",
        { name, arguments: { projectId: prj.id, ...args } });
      expect(missing.body.result).toMatchObject({
        isError: true, content: [{ text: expect.stringContaining("expectedVersion") }],
      });
      await verify();
    };
    await missingVersion("decide_triage_task", { taskId: pending.id, decision: "accept" });
    await conflict("decide_triage_task", { taskId: pending.id, expectedVersion: pending.version + 1, decision: "decline" });
    const accepted = await invoke<DecideTriageResponse>("decide_triage_task", {
      taskId: pending.id, expectedVersion: pending.version, decision: "accept",
    });
    expect(accepted.task).toMatchObject({ id: pending.id, triageState: "accepted" });
    const { cycle } = await invoke<ProjectCycleResponse>("create_project_cycle", {
      name: "December", startsOn: "2026-12-01", endsOn: "2026-12-14", status: "active",
    });
    expect(cycle.status).toBe("active");
    const cyclePath = `/api/v1/projects/${prj.id}/cycles/${cycle.id}`;
    const rename = (expectedVersion?: number) => httpJson<ProjectCycleResponse>(h.app, admin.jar, "PATCH",
      cyclePath, { name: "Sprint", expectedVersion });
    const verifyMissingVersion = await guardRejectedWrite(h.db, cycleTargets);
    expect((await rename()).status).toBe(400);
    await verifyMissingVersion();
    const renamed = await rename(cycle.version);
    expect(renamed.status).toBe(200);
    expect(renamed.data.cycle).toMatchObject({ name: "Sprint", version: cycle.version + 1 });
    const verifyRename = await guardRejectedWrite(h.db, cycleTargets);
    expect((await rename(cycle.version)).status).toBe(409);
    await verifyRename();
    await missingVersion("complete_project_cycle", { cycleId: cycle.id });
    await conflict("complete_project_cycle", { cycleId: cycle.id, expectedVersion: cycle.version });
    const completed = await invoke<CompleteProjectCycleResponse>("complete_project_cycle", {
      cycleId: cycle.id, expectedVersion: renamed.data.cycle.version,
    });
    expect(completed.cycle).toMatchObject({ id: cycle.id, status: "completed" });
  });

  it("manages cycles, single active constraint, carry-over on completion, delete cleanup, and cross-project moveTask cleanup", async () => {
    const h = await createHarness();
    const admin = await signUp(h, "cyc-admin@example.com", "Admin", true);

    const ws = (
      await httpJson<CreateWorkspaceResponse>(h.app, admin.jar, "POST", "/api/v1/workspaces", {
        name: "Cycles WS",
        slug: `cycles-${Date.now()}`,
      })
    ).data.workspace;

    const prjA = (
      await httpJson<ProjectResponse>(h.app, admin.jar, "POST", `/api/v1/workspaces/${ws.id}/projects`, {
        name: "Project A",
      })
    ).data.project;
    const prjB = (
      await httpJson<ProjectResponse>(h.app, admin.jar, "POST", `/api/v1/workspaces/${ws.id}/projects`, {
        name: "Project B",
      })
    ).data.project;

    const todoA = prjA.statuses.find((s) => s.category === "todo")!;
    const doneA = prjA.statuses.find((s) => s.category === "done")!;

    const c1Res = await httpJson<ProjectCycleResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjA.id}/cycles`,
      {
        name: "Sprint 1",
        startsOn: "2026-12-01",
        endsOn: "2026-12-14",
        status: "active",
      },
    );
    expect(c1Res.status).toBe(201);
    const c1 = c1Res.data.cycle;
    expect(c1.number).toBe(1);
    expect(c1.status).toBe("active");

    // Second active cycle must be rejected (409)
    const c2ActiveConflict = await httpJson(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjA.id}/cycles`,
      {
        name: "Sprint 2",
        startsOn: "2026-12-15",
        endsOn: "2026-12-28",
        status: "active",
      },
    );
    expect(c2ActiveConflict.status).toBe(409);

    const c2 = (
      await httpJson<ProjectCycleResponse>(
        h.app,
        admin.jar,
        "POST",
        `/api/v1/projects/${prjA.id}/cycles`,
        {
          name: "Sprint 2",
          startsOn: "2026-12-15",
          endsOn: "2026-12-28",
          status: "upcoming",
        },
      )
    ).data.cycle;
    expect(c2.number).toBe(2);

    const tOpen = (
      await httpJson<TaskResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${prjA.id}/tasks`, {
        title: "Open Sprint Task",
        statusId: todoA.id,
        cycleId: c1.id,
      })
    ).data.task;
    const tDone = (
      await httpJson<TaskResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${prjA.id}/tasks`, {
        title: "Done Sprint Task",
        statusId: doneA.id,
        cycleId: c1.id,
      })
    ).data.task;
    expect(tOpen.cycleId).toBe(c1.id);
    expect(tDone.completedAt).toBeNull();
    expect((await httpJson<TaskResponse>(h.app, admin.jar, "PATCH", `/api/v1/tasks/${tDone.id}`, {
      expectedVersion: tDone.version, completedAt: "2026-12-05T00:00:00Z",
    })).status).toBe(200);

    const list1 = await httpJson<ProjectCycleListResponse>(
      h.app,
      admin.jar,
      "GET",
      `/api/v1/projects/${prjA.id}/cycles`,
    );
    const listedC1 = list1.data.cycles.find((c) => c.id === c1.id)!;
    expect(listedC1.totalTasks).toBe(2);
    expect(listedC1.completedTasks).toBe(1);
    expect(listedC1.completionPercent).toBe(50);

    // Complete c1 carrying incomplete tOpen -> c2
    const cycleUrl = `/api/v1/projects/${prjA.id}/cycles/${c1.id}`;
    for (const [expectedVersion, status] of [[undefined, 400], [c1.version + 1, 409]] as const) {
      const verifyComplete = await guardRejectedWrite(h.db, cycleTargets);
      expect((await httpJson(h.app, admin.jar, "POST", cycleUrl + "/complete", {
        expectedVersion, carryOverCycleId: c2.id,
      })).status).toBe(status);
      await verifyComplete();
    }
    const comp = await httpJson<CompleteProjectCycleResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prjA.id}/cycles/${c1.id}/complete`,
      {
        expectedVersion: c1.version,
        carryOverCycleId: c2.id,
      },
    );
    expect(comp.status).toBe(200);
    expect(comp.data.cycle.status).toBe("completed");
    expect(comp.data.carriedOverTaskIds).toEqual([tOpen.id]);

    const tOpenAfter = (
      await httpJson<TaskResponse>(h.app, admin.jar, "GET", `/api/v1/tasks/${tOpen.id}`)
    ).data.task;
    expect(tOpenAfter.cycleId).toBe(c2.id);

    const tDoneAfter = (
      await httpJson<TaskResponse>(h.app, admin.jar, "GET", `/api/v1/tasks/${tDone.id}`)
    ).data.task;
    expect(tDoneAfter.cycleId).toBe(c1.id);

    // Filter tasks by ?cycle=c2.id
    const filtered = await httpJson<{ tasks: Array<{ id: TaskPublicId }> }>(
      h.app,
      admin.jar,
      "GET",
      `/api/v1/projects/${prjA.id}/tasks?cycle=${c2.id}`,
    );
    expect(filtered.data.tasks.map((t) => t.id)).toEqual([tOpen.id]);

    // Cross-project moveTask clears source project's cycleId
    const moved = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/tasks/${tOpen.id}/move`,
      {
        projectId: prjB.id,
        expectedVersion: tOpenAfter.version,
      },
    );
    expect(moved.status).toBe(200);
    expect(moved.data.task.cycleId).toBeNull();

    // Delete cycle clears remaining tasks' cycleId
    const verifyDeleteCycle = await guardRejectedWrite(h.db, cycleTargets);
    expect((await httpJson(h.app, admin.jar, "DELETE", cycleUrl)).status).toBe(400);
    await verifyDeleteCycle();
    expect((await httpJson(h.app, admin.jar, "DELETE", cycleUrl + "?expectedVersion=" + c1.version)).status).toBe(409);
    await verifyDeleteCycle();
    const delC1 = await httpJson<DeleteProjectCycleResponse>(
      h.app,
      admin.jar,
      "DELETE",
      `/api/v1/projects/${prjA.id}/cycles/${c1.id}?expectedVersion=${comp.data.cycle.version}`,
    );
    expect(delC1.status).toBe(200);
    const tDoneCleared = (
      await httpJson<TaskResponse>(h.app, admin.jar, "GET", `/api/v1/tasks/${tDone.id}`)
    ).data.task;
    expect(tDoneCleared.cycleId).toBeNull();
  });

  it("handles Triage lifecycle, Draflow trigger on status transition, Similar Issues bilingual accuracy & AccessKit zero-leakage", async () => {
    const h = await createHarness({
      accessKitMode: "dual",
      extraDeniesForWorkspace: () => [
        {
          id: "deny_search_confidential_notes",
          principalKinds: ["human", "service"],
          roles: ["prj_member", "prj_viewer"],
          action: "search",
          subjectType: "project",
          conditions: [{ field: "visibility", op: "eq", value: "private" }],
        },
      ],
    });
    const admin = await signUp(h, "tr-admin@example.com", "Admin", true);
    const member = await signUp(h, "tr-member@example.com", "Member");

    const ws = (
      await httpJson<CreateWorkspaceResponse>(h.app, admin.jar, "POST", "/api/v1/workspaces", {
        name: "Triage & Similar WS",
        slug: `tr-${Date.now()}`,
      })
    ).data.workspace;
    await addWorkspaceMember(h, ws.id, member.userId, "member");

    const pubPrj = (
      await httpJson<ProjectResponse>(h.app, admin.jar, "POST", `/api/v1/workspaces/${ws.id}/projects`, {
        name: "Shared Dev",
        visibility: "workspace",
      })
    ).data.project;
    const privPrj = (
      await httpJson<ProjectResponse>(h.app, admin.jar, "POST", `/api/v1/workspaces/${ws.id}/projects`, {
        name: "Secret Security",
        visibility: "private",
      })
    ).data.project;

    const todoSt = pubPrj.statuses.find((s) => s.category === "todo")!;
    const progSt = pubPrj.statuses.find((s) => s.category === "in_progress")!;
    const doneSt = pubPrj.statuses.find((s) => s.category === "done")!;

    // Draflow subscription: on status change todoSt -> progSt, auto-assign admin
    await h.db.uow.run(async (repos) => {
      await repos.automation.save(
        {
          workspaceId: ws.id,
          project: pubPrj.id,
          rule: "triage-auto-assign",
          revision: 1,
          actor: admin.userId,
          delegation: 1,
          enabled: true,
          definition: {
            when: "status.changed",
            from: todoSt.id,
            to: progSt.id,
            ifUnassigned: true,
            apply: true,
            action: { field: "assigneeId", value: admin.userId },
          },
        },
        0,
      );
    });

    const existingCanon = (
      await httpJson<TaskResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${pubPrj.id}/tasks`, {
        title: "Safari OAuth token refresh fails under concurrency",
        description: "Multiple browser tabs invalidate auth cookie",
        statusId: todoSt.id,
      })
    ).data.task;

    // Private project task with almost identical title must NEVER leak to non-member!
    const secretTask = (
      await httpJson<TaskResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${privPrj.id}/tasks`, {
        title: "Safari OAuth token refresh private incident secret",
        description: "Confidential exploit details",
      })
    ).data.task;

    const tPending = (
      await httpJson<TaskResponse>(h.app, member.jar, "POST", `/api/v1/projects/${pubPrj.id}/tasks`, {
        title: "OAuth token refresh race condition on Safari tabs",
        description: "Tabs drop session concurrently",
        statusId: todoSt.id,
        triageState: "pending",
      })
    ).data.task;
    expect(tPending.triageState).toBe("pending");

    const tSnoozeDue = (
      await httpJson<TaskResponse>(h.app, member.jar, "POST", `/api/v1/projects/${pubPrj.id}/tasks`, {
        title: "タイムライン表示の開始日ソート不具合",
        statusId: todoSt.id,
        triageState: "pending",
      })
    ).data.task;

    // Triage accept with status transition + assignment -> fires Draflow & enqueues task_assigned email
    const observer = await signUp(h, "tr-observer@example.com", "Observer");
    await addWorkspaceMember(h, ws.id, observer.userId, "viewer");
    const verifyDeniedTriage = await guardRejectedWrite(h.db, cycleTargets, {
      workspace_id: ws.id, actor_user_id: observer.userId, event_type: "task.triage.decide.denied",
      target_id: pubPrj.id, reason_code: "FORBIDDEN", channel: "web",
    });
    expect((await httpJson(h.app, observer.jar, "POST",
      `/api/v1/projects/${pubPrj.id}/triage/${tPending.id}/decide`,
      { expectedVersion: tPending.version, decision: "accept" })).status).toBe(403);
    await verifyDeniedTriage();
    const verifyTriage = await guardRejectedWrite(h.db, cycleTargets);
    expect((await httpJson(h.app, admin.jar, "POST",
      `/api/v1/projects/${pubPrj.id}/triage/${tPending.id}/decide`,
      { decision: "accept" })).status).toBe(400);
    await verifyTriage();
    expect((await httpJson(h.app, admin.jar, "POST",
      `/api/v1/projects/${pubPrj.id}/triage/${tPending.id}/decide`,
      { expectedVersion: tPending.version + 1, decision: "accept" })).status).toBe(409);
    await verifyTriage();
    const accepted = await httpJson<DecideTriageResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${pubPrj.id}/triage/${tPending.id}/decide`,
      {
        expectedVersion: tPending.version,
        decision: "accept",
        statusId: progSt.id,
        assigneeId: member.userId,
      },
    );
    expect(accepted.status).toBe(200);
    expect((await h.db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.eventType === "task.triage.decided" && e.targetId === tPending.id))
      .toEqual([expect.objectContaining({ actorUserId: admin.userId, outcome: "succeeded" })]);
    expect(accepted.data.task.triageState).toBe("accepted");
    expect(accepted.data.task.statusId).toBe(progSt.id);
    expect(accepted.data.task.assigneeId).toBe(member.userId);

    const assignedNotifs = await h.db.kysely
      .selectFrom("email_notifications")
      .selectAll()
      .where("task_id", "=", tPending.id)
      .where("recipient_user_id", "=", member.userId)
      .where("kind", "=", "task_assigned")
      .execute();
    expect(assignedNotifs.length).toBeGreaterThanOrEqual(1);

    const routed = await h.db.uow.run((repos) =>
      repos.automation.routed(pubPrj.id, tPending.id, "triage-auto-assign"),
    );
    expect(routed.length).toBeGreaterThanOrEqual(1);

    // Inherited triage subtask (projectId is null on subtask) must appear in parent project's triage queue & counts
    const inheritedTriageChild = (
      await httpJson<TaskResponse>(
        h.app,
        admin.jar,
        "POST",
        `/api/v1/projects/${pubPrj.id}/tasks`,
        {
          title: "Inherited triage subtask",
          parentTaskId: existingCanon.id,
          triageState: "pending",
        },
      )
    ).data.task;
    expect(inheritedTriageChild.projectId).toBeNull();

    // Snooze tSnoozeDue to today -> still counts as pending queue when <= today!
    const snoozedToday = await httpJson<DecideTriageResponse>(
      h.app,
      member.jar,
      "POST",
      `/api/v1/projects/${pubPrj.id}/triage/${tSnoozeDue.id}/decide`,
      {
        expectedVersion: tSnoozeDue.version,
        decision: "snooze",
        snoozedUntil: "2026-12-08",
      },
    );
    expect(snoozedToday.status).toBe(200);

    const triageQueue = await httpJson<TriageListResponse>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/projects/${pubPrj.id}/triage?state=pending`,
    );
    const queueUrl = `/api/v1/projects/${pubPrj.id}/triage?state=pending&limit=1`;
    const firstPage = await httpJson<TriageListResponse>(h.app, member.jar, "GET", queueUrl);
    expect(firstPage.data.nextCursor).toBeTruthy();
    const secondPage = await httpJson<TriageListResponse>(
      h.app, member.jar, "GET", queueUrl + "&cursor=" + encodeURIComponent(firstPage.data.nextCursor!),
    );
    expect([...firstPage.data.tasks, ...secondPage.data.tasks].map(t => t.id))
      .toEqual(triageQueue.data.tasks.slice(0, 2).map(t => t.id));
    expect((await httpJson(h.app, member.jar, "GET", queueUrl + "&cursor=bad")).status).toBe(400);
    expect(triageQueue.data.tasks.map((t) => t.id)).toContain(tSnoozeDue.id);
    expect(triageQueue.data.tasks.map((t) => t.id)).toContain(
      inheritedTriageChild.id,
    );
    expect(triageQueue.data.counts.pending).toBeGreaterThanOrEqual(2);

    // Merge tSnoozeDue into existingCanon & mark completed
    const merged = await httpJson<DecideTriageResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${pubPrj.id}/triage/${tSnoozeDue.id}/decide`,
      {
        expectedVersion: snoozedToday.data.task.version,
        decision: "merge",
        duplicateOfTaskId: existingCanon.id,
        statusId: doneSt.id,
        markCompleted: true,
      },
    );
    expect(merged.status).toBe(200);
    expect(merged.data.task.triageState).toBe("merged");
    expect(merged.data.task.triageMergedIntoTaskId).toBe(existingCanon.id);
    expect(merged.data.task.completedAt).not.toBeNull();

    // Similar Issues: member searches workspace-wide -> sees pubPrj task, NEVER sees secretTask!
    const simMember = await httpJson<SimilarTasksResponse>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/tasks/${tPending.id}/similar?scope=workspace`,
    );
    expect(simMember.status).toBe(200);
    const returnedIds = simMember.data.items.map((i) => i.task.id);
    expect(returnedIds).toContain(existingCanon.id);
    expect(returnedIds).not.toContain(secretTask.id);
    const taskState = async () => ({
      tasks: await h.db.kysely.selectFrom("tasks").selectAll().orderBy("id").execute(),
      successes: await h.db.kysely.selectFrom("outbox_events").select("event_id")
        .where("outcome", "=", "succeeded").orderBy("event_id").execute(),
    });
    const beforePreview = await taskState();
    const findSimilar = () => httpJson<SimilarTasksResponse>(h.app, member.jar, "POST",
      `/api/v1/projects/${pubPrj.id}/similar-tasks`, { title: tPending.title, excludeTaskId: tPending.id });
    const [preview, repeated] = await Promise.all([findSimilar(), findSimilar()]);
    expect(preview.status).toBe(200);
    const matches = preview.data.items.map(item => item.task.id);
    expect(repeated.status).toBe(200);
    expect(repeated.data.items.map(item => item.task.id)).toEqual(matches);
    expect(matches).toContain(existingCanon.id);
    expect(matches).not.toContain(secretTask.id);
    expect(matches).not.toContain(tPending.id);
    expect(await taskState()).toEqual(beforePreview);
  });

  it("enforces GitHub Webhook HMAC-SHA256, 413 limit, replay/tamper 409, Draflow PR auto-transitions, triage creation, and FastMCP scopes", async () => {
    const h = await createHarness();
    const admin = await signUp(h, "gh-admin@example.com", "Admin", true);
    const member = await signUp(h, "gh-member@example.com", "Member");

    const ws = (
      await httpJson<CreateWorkspaceResponse>(h.app, admin.jar, "POST", "/api/v1/workspaces", {
        name: "GitHub Dev WS",
        slug: `gh-${Date.now()}`,
      })
    ).data.workspace;
    await addWorkspaceMember(h, ws.id, member.userId, "member");

    await httpJson(h.app, admin.jar, "PATCH", `/api/v1/workspaces/${ws.id}/settings`, {
      expectedUpdatedAt: (await httpJson<{settings: {updatedAt: string}}>(h.app, admin.jar, "GET", `/api/v1/workspaces/${ws.id}/settings`)).data.settings.updatedAt,
      devProjectsEnabled: true,
    });

    const prj = (
      await httpJson<ProjectResponse>(h.app, admin.jar, "POST", `/api/v1/workspaces/${ws.id}/projects`, {
        name: "Core App",
      })
    ).data.project;
    await httpJson(h.app, admin.jar, "POST", `/api/v1/projects/${prj.id}/dev-settings/enable`, {
      prefix: "ENG",
    });

    const todoSt = prj.statuses.find((s) => s.category === "todo")!;
    const progSt = prj.statuses.find((s) => s.category === "in_progress")!;
    const doneSt = prj.statuses.find((s) => s.category === "done")!;

    // Draflow rule firing when task transitions to progSt -> assign member
    await h.db.uow.run(async (repos) => {
      await repos.automation.save(
        {
          workspaceId: ws.id,
          project: prj.id,
          rule: "gh-pr-opened-assign",
          revision: 1,
          actor: admin.userId,
          delegation: 1,
          enabled: true,
          definition: {
            when: "status.changed",
            from: todoSt.id,
            to: progSt.id,
            apply: true,
            action: { field: "assigneeId", value: member.userId },
          },
        },
        0,
      );
    });

    const task = (
      await httpJson<TaskResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${prj.id}/tasks`, {
        title: "Implement webhook auto transition",
        statusId: todoSt.id,
      })
    ).data.task;
    expect(task.issueKey).toBe("ENG-1");

    // Non-admin member cannot configure webhook
    const memberForbidden = await httpJson(
      h.app,
      member.jar,
      "PUT",
      `/api/v1/projects/${prj.id}/github-webhook`,
      { repositoryFullName: "Acme/Prood" },
    );
    expect(memberForbidden.status).toBe(403);

    // Admin configures webhook
    const whRes = await httpJson<ProjectGithubWebhookResponse>(
      h.app,
      admin.jar,
      "PUT",
      `/api/v1/projects/${prj.id}/github-webhook`,
      {
        repositoryFullName: "Acme/Prood",
        enabled: true,
        prOpenedStatusId: progSt.id,
        prMergedStatusId: doneSt.id,
        issueClosedStatusId: doneSt.id,
        triageNewIssues: true,
      },
    );
    expect(whRes.status).toBe(200);
    const webhook = whRes.data.webhook!;
    for (const [expectedVersion, status] of [[undefined, 400], [webhook.version + 1, 409]] as const) {
      const verifyWebhook = await guardRejectedWrite(h.db, webhookTargets);
      expect((await httpJson(h.app, admin.jar, "PUT", `/api/v1/projects/${prj.id}/github-webhook`,
        { expectedVersion, repositoryFullName: "Acme/Prood", enabled: false })).status).toBe(status);
      await verifyWebhook();
    }
    const secret = whRes.data.generatedSecret!;
    expect(secret).toMatch(/^whsec_/);
    expect(webhook.repositoryFullName).toBe("acme/prood");
    expect("secretEncrypted" in webhook).toBe(false);

    // Raw DB must never store plaintext secret
    const dbWh = await h.db.uow.run((repos) =>
      repos.devFlow.findWebhookByProject(prj.id),
    );
    expect(dbWh?.secretEncrypted).not.toBe(secret);
    expect(dbWh?.secretEncrypted).not.toContain(secret.slice(6));

    // Invalid signature -> 401
    const prOpenPayload = JSON.stringify({
      action: "opened",
      repository: { full_name: "acme/prood" },
      pull_request: {
        number: 101,
        title: "ENG-1 Implement webhook transition",
        body: "Fixes ENG-1",
        state: "open",
        draft: false,
        merged: false,
        html_url: "https://github.com/acme/prood/pull/101",
        head: { ref: "feat/eng-1-webhook" },
      },
    });
    const badSignature = () => h.app.request(`http://prood.test${webhook.webhookPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-101-open",
        "x-hub-signature-256": signGithubPayload("wrong_secret_1234567", prOpenPayload),
      },
      body: prOpenPayload,
    });
    expect((await badSignature()).status).toBe(401);
    expect((await h.db.uow.run(r => r.outbox.listAll())).filter(e => e.eventType === "github.webhook.signature_invalid"))
      .toEqual([expect.objectContaining({ targetId: dbWh!.id, outcome: "denied", reasonCode: "INVALID_SIGNATURE" })]);

    // Oversized body (> 256 KiB) -> 413
    const hugeBody = "x".repeat(270_000);
    const hugeRes = await h.app.request(`http://prood.test${webhook.webhookPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-huge",
        "x-hub-signature-256": signGithubPayload(secret, hugeBody),
      },
      body: hugeBody,
    });
    expect(hugeRes.status).toBe(413);

    // Valid pull_request.opened -> transitions task to progSt, links PR, enqueues Draflow
    const openRes = await h.app.request(`http://prood.test${webhook.webhookPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-101-open",
        "x-hub-signature-256": signGithubPayload(secret, prOpenPayload),
      },
      body: prOpenPayload,
    });
    expect(openRes.status).toBe(200);
    const openJson = (await openRes.json()) as GithubWebhookReceiveResponse;
    expect(openJson.outcome).toBe("processed");
    expect(openJson.replayed).toBe(false);
    expect(openJson.transitionedTaskIds).toEqual([task.id]);

    const tInProgress = (
      await httpJson<TaskResponse>(h.app, admin.jar, "GET", `/api/v1/tasks/${task.id}`)
    ).data.task;
    expect(tInProgress.statusId).toBe(progSt.id);

    const draflowRouted = await h.db.uow.run((repos) =>
      repos.automation.routed(prj.id, task.id, "gh-pr-opened-assign"),
    );
    expect(draflowRouted.length).toBeGreaterThanOrEqual(1);

    // Replay same delivery_id + identical payload -> 200 replayed: true
    const replayRes = await h.app.request(`http://prood.test${webhook.webhookPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-101-open",
        "x-hub-signature-256": signGithubPayload(secret, prOpenPayload),
      },
      body: prOpenPayload,
    });
    expect(replayRes.status).toBe(200);
    expect(((await replayRes.json()) as GithubWebhookReceiveResponse).replayed).toBe(true);
    expect((await h.db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.eventType === "github.webhook.processed" && e.targetId === dbWh!.id))
      .toEqual([expect.objectContaining({ outcome: "succeeded" })]);

    const verifySignature = await guardRejectedWrite(h.db, [...taskTargets, "github_webhook_deliveries",
      "project_github_webhooks", "task_github_links"], {
      workspace_id: ws.id, actor_user_id: null, channel: "api", target_id: dbWh!.id,
      event_type: "github.webhook.signature_invalid", reason_code: "INVALID_SIGNATURE",
    });
    expect((await badSignature()).status).toBe(401);
    await verifySignature();

    // Same delivery_id + DIFFERENT payload -> 409 IDEMPOTENCY_CONFLICT
    const tamperedBody = JSON.stringify({
      action: "opened",
      repository: { full_name: "acme/prood" },
      pull_request: {
        number: 102,
        title: "ENG-1 Tampered",
        state: "open",
        html_url: "https://github.com/acme/prood/pull/102",
      },
    });
    const tamperRes = await h.app.request(`http://prood.test${webhook.webhookPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-101-open",
        "x-hub-signature-256": signGithubPayload(secret, tamperedBody),
      },
      body: tamperedBody,
    });
    expect(tamperRes.status).toBe(409);

    // Repository mismatch -> 200 ignored
    const mismatchPayload = JSON.stringify({
      action: "opened",
      repository: { full_name: "evil/fork" },
      pull_request: { number: 1, title: "ENG-1 spoofed", state: "open" },
    });
    const mismatchRes = await h.app.request(`http://prood.test${webhook.webhookPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-mismatch",
        "x-hub-signature-256": signGithubPayload(secret, mismatchPayload),
      },
      body: mismatchPayload,
    });
    expect(mismatchRes.status).toBe(200);
    expect(((await mismatchRes.json()) as GithubWebhookReceiveResponse).outcome).toBe("ignored");

    // PR merge updates the link and status independently of task completion.
    const prMergedPayload = JSON.stringify({
      action: "closed",
      repository: { full_name: "acme/prood" },
      pull_request: {
        number: 101,
        title: "ENG-1 Implement webhook transition",
        state: "closed",
        merged: true,
        html_url: "https://github.com/acme/prood/pull/101",
        head: { ref: "feat/eng-1-webhook" },
      },
    });
    const mergedRes = await h.app.request(`http://prood.test${webhook.webhookPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-101-merge",
        "x-hub-signature-256": signGithubPayload(secret, prMergedPayload),
      },
      body: prMergedPayload,
    });
    expect(mergedRes.status).toBe(200);

    const tDone = (
      await httpJson<TaskResponse>(h.app, admin.jar, "GET", `/api/v1/tasks/${task.id}`)
    ).data.task;
    expect(tDone.statusId).toBe(doneSt.id);
    expect(tDone.completedAt).toBeNull();

    const linksRes = await httpJson<TaskGithubLinkListResponse>(
      h.app,
      member.jar,
      "GET",
      `/api/v1/tasks/${task.id}/github-links`,
    );
    expect(linksRes.data.links).toHaveLength(1);
    expect(linksRes.data.links[0]!.state).toBe("merged");

    // issues.opened without issue key & triageNewIssues=true -> creates pending triage task ENG-2
    const issueOpenPayload = JSON.stringify({
      action: "opened",
      repository: { full_name: "acme/prood" },
      issue: {
        number: 77,
        title: "Dark mode contrast issue in Safari",
        body: "Needs triage",
        state: "open",
        html_url: "https://github.com/acme/prood/issues/77",
      },
    });
    const issueOpenRes = await h.app.request(`http://prood.test${webhook.webhookPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issues",
        "x-github-delivery": "deliv-issue-77",
        "x-hub-signature-256": signGithubPayload(secret, issueOpenPayload),
      },
      body: issueOpenPayload,
    });
    expect(issueOpenRes.status).toBe(200);
    const createdIssueTaskId = ((await issueOpenRes.json()) as GithubWebhookReceiveResponse)
      .createdTaskId!;
    expect(createdIssueTaskId).toMatch(/^tsk_/);

    // Closing GitHub issue #77 resolves existing task_github_links and transitions to doneSt
    const issueClosedPayload = JSON.stringify({
      action: "closed",
      repository: { full_name: "acme/prood" },
      issue: {
        number: 77,
        title: "Dark mode contrast issue in Safari",
        state: "closed",
        html_url: "https://github.com/acme/prood/issues/77",
      },
    });
    await h.app.request(`http://prood.test${webhook.webhookPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issues",
        "x-github-delivery": "deliv-issue-77-close",
        "x-hub-signature-256": signGithubPayload(secret, issueClosedPayload),
      },
      body: issueClosedPayload,
    });
    const t77 = (
      await httpJson<TaskResponse>(h.app, admin.jar, "GET", `/api/v1/tasks/${createdIssueTaskId}`)
    ).data.task;
    expect(t77.triageState).toBe("pending");
    expect(t77.statusId).toBe(doneSt.id);
    expect(t77.completedAt).toBeNull();

    // Reopening & editing imported issue #77 without Prood key refreshes existing task_github_links
    const issueReopenPayload = JSON.stringify({
      action: "reopened",
      repository: { full_name: "acme/prood" },
      issue: {
        number: 77,
        title: "Dark mode contrast regression in Safari (Reopened)",
        state: "open",
        html_url: "https://github.com/acme/prood/issues/77",
      },
    });
    const reopenRes = await h.app.request(`http://prood.test${webhook.webhookPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issues",
        "x-github-delivery": "deliv-issue-77-reopen",
        "x-hub-signature-256": signGithubPayload(secret, issueReopenPayload),
      },
      body: issueReopenPayload,
    });
    expect(reopenRes.status).toBe(200);
    const links77 = (
      await httpJson<TaskGithubLinkListResponse>(
        h.app,
        admin.jar,
        "GET",
        `/api/v1/tasks/${createdIssueTaskId}/github-links`,
      )
    ).data.links;
    expect(links77[0]?.state).toBe("open");
    expect(links77[0]?.title).toBe(
      "Dark mode contrast regression in Safari (Reopened)",
    );

    // Moving out of Done must not reopen an explicitly completed task.
    const explicitDate = "2026-12-05T00:00:00Z";
    const beforeTransition = (await httpJson<TaskResponse>(h.app, admin.jar, "GET", `/api/v1/tasks/${task.id}`)).data.task;
    expect((await httpJson<TaskResponse>(h.app, admin.jar, "PATCH", `/api/v1/tasks/${task.id}`, {
      expectedVersion: beforeTransition.version, completedAt: explicitDate,
    })).status).toBe(200);
    await httpJson<ProjectGithubWebhookResponse>(
      h.app,
      admin.jar,
      "PUT",
      `/api/v1/projects/${prj.id}/github-webhook`,
      {
        expectedVersion: webhook.version,
        repositoryFullName: "acme/prood",
        enabled: true,
        prMergedStatusId: todoSt.id,
        triageNewIssues: true,
      },
    );
    const prReopenDonePayload = JSON.stringify({
      action: "closed",
      repository: { full_name: "acme/prood" },
      pull_request: {
        number: 88,
        title: "ENG-1 follow-up non-done target",
        state: "closed",
        merged: true,
        html_url: "https://github.com/acme/prood/pull/88",
        head: { ref: "feat/eng-1-followup" },
      },
    });
    const clearDoneRes = await h.app.request(
      `http://prood.test${webhook.webhookPath}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "pull_request",
          "x-github-delivery": "deliv-pr-88",
          "x-hub-signature-256": signGithubPayload(secret, prReopenDonePayload),
        },
        body: prReopenDonePayload,
      },
    );
    expect(clearDoneRes.status).toBe(200);
    const eng1AfterReopen = (
      await httpJson<TaskResponse>(h.app, admin.jar, "GET", `/api/v1/tasks/${task.id}`)
    ).data.task;
    expect(eng1AfterReopen.statusId).toBe(todoSt.id);
    expect(eng1AfterReopen.completedAt).toBe(explicitDate);

    const deliveriesList = await httpJson<GithubWebhookDeliveryListResponse>(
      h.app,
      admin.jar,
      "GET",
      `/api/v1/projects/${prj.id}/github-webhook/deliveries`,
    );
    expect(deliveriesList.data.deliveries.length).toBeGreaterThanOrEqual(4);

    // Verify all 7 FastMCP tools work and NO webhook secret tool exists on MCP
    const mcpSess = await initMcpSession(h, admin.userId);
    const mcpListTools = await callMcp(h.app, mcpSess.subject, mcpSess.sessionId, "tools/list", {});
    const toolNames = ((mcpListTools.body.result as { tools: Array<{ name: string }> }).tools ?? []).map(
      (t) => t.name,
    );
    expect(toolNames).toContain("list_project_cycles");
    expect(toolNames).toContain("list_triage_tasks");
    expect(toolNames).toContain("find_similar_tasks");
    expect(toolNames).toContain("list_task_github_links");
    expect(toolNames.some((n) => n.includes("github_webhook"))).toBe(false);

    const mcpLinks = await callMcp(h.app, mcpSess.subject, mcpSess.sessionId, "tools/call", {
      name: "list_task_github_links",
      arguments: { taskRef: "ENG-1" },
    });
    expect(unwrapMcpTextJson<TaskGithubLinkListResponse>(mcpLinks.body).links).toHaveLength(2);

    const mcpTriage = await callMcp(h.app, mcpSess.subject, mcpSess.sessionId, "tools/call", {
      name: "list_triage_tasks",
      arguments: { projectId: prj.id, state: "pending" },
    });
    const page = unwrapMcpTextJson<TriageListResponse>(mcpTriage.body);
    expect(page.counts.pending).toBe(1);
    expect(page.nextCursor).toBeNull();
    const first = page.tasks[0]!;
    const after = await callMcp(h.app, mcpSess.subject, mcpSess.sessionId, "tools/call", {
      name: "list_triage_tasks",
      arguments: { projectId: prj.id, state: "pending", cursor: first.createdAt + "|" + first.id },
    });
    expect(unwrapMcpTextJson<TriageListResponse>(after.body).tasks).toEqual([]);

    const hookPath = `/api/v1/projects/${prj.id}/github-webhook`;
    const current = (await httpJson<ProjectGithubWebhookResponse>(h.app, admin.jar, "GET", hookPath)).data.webhook!;
    const remove = (query: string) => httpJson(h.app, admin.jar, "DELETE", hookPath + query);
    const verifyRemoveWebhook = await guardRejectedWrite(h.db, webhookTargets);
    expect((await remove("")).status).toBe(400);
    await verifyRemoveWebhook();
    expect((await remove("?expectedVersion=" + webhook.version)).status).toBe(409);
    await verifyRemoveWebhook();
    expect((await remove("?expectedVersion=" + current.version)).status).toBe(200);
    expect((await httpJson<ProjectGithubWebhookResponse>(h.app, admin.jar, "GET", hookPath)).data.webhook).toBeNull();
  });

  it("enforces task:list authorization before returning triage tasks under AccessKit dual enforcement", async () => {
    const h = await createHarness({
      accessKitMode: "dual",
      extraDeniesForWorkspace: () => [
        {
          id: "deny_task_list",
          principalKinds: ["human", "service"],
          roles: ["prj_admin", "prj_member", "prj_viewer"],
          action: "list",
          subjectType: "task",
          conditions: [],
        },
      ],
    });
    const admin = await signUp(h, "ak-triage-admin@example.com", "Admin", true);
    const ws = (
      await httpJson<CreateWorkspaceResponse>(h.app, admin.jar, "POST", "/api/v1/workspaces", {
        name: "AK Triage WS",
        slug: `ak-triage-${Date.now()}`,
      })
    ).data.workspace;
    const prj = (
      await httpJson<ProjectResponse>(h.app, admin.jar, "POST", `/api/v1/workspaces/${ws.id}/projects`, {
        name: "AK Project",
      })
    ).data.project;
    const denied = await httpJson(
      h.app,
      admin.jar,
      "GET",
      `/api/v1/projects/${prj.id}/triage?state=pending`,
    );
    expect([403, 404]).toContain(denied.status);
  });

  it("propagates triage sectionId to descendants, clears trashed task cycleId on delete, avoids spurious webhook recurrences, scopes similarity candidates, and emits Dev Flow SSE events", async () => {
    const h = await createHarness();
    const admin = await signUp(h, "df-round2-admin@example.com", "Admin", true);
    const outsider = await signUp(h, "df-round2-outsider@example.com", "Member");
    const ws = (
      await httpJson<CreateWorkspaceResponse>(h.app, admin.jar, "POST", "/api/v1/workspaces", {
        name: "Round2 WS",
        slug: `r2-${Date.now()}`,
      })
    ).data.workspace;
    await addWorkspaceMember(h, ws.id, outsider.userId, "member");
    await httpJson(h.app, admin.jar, "PATCH", `/api/v1/workspaces/${ws.id}/settings`, {
      expectedUpdatedAt: (await httpJson<{settings: {updatedAt: string}}>(h.app, admin.jar, "GET", `/api/v1/workspaces/${ws.id}/settings`)).data.settings.updatedAt,
      devProjectsEnabled: true,
    });

    const pubPrj = (
      await httpJson<ProjectResponse>(h.app, admin.jar, "POST", `/api/v1/workspaces/${ws.id}/projects`, {
        name: "Public Dev Flow",
        visibility: "workspace",
      })
    ).data.project;
    const privPrj = (
      await httpJson<ProjectResponse>(h.app, admin.jar, "POST", `/api/v1/workspaces/${ws.id}/projects`, {
        name: "Private Unrelated",
        visibility: "private",
      })
    ).data.project;
    await httpJson(h.app, admin.jar, "POST", `/api/v1/projects/${pubPrj.id}/dev-settings/enable`, {
      prefix: "R2D",
    });

    const rtUseCases = createRealtimeUseCases({
      uow: h.db.uow,
      clock: h.clock,
      idGenerator: h.idGenerator,
    });
    const adminActor = { actorType: "user" as const, userId: admin.userId, channel: "web" as const };
    const memberActor = { actorType: "user" as const, userId: outsider.userId, channel: "web" as const };
    const adminSub = await rtUseCases.openSubscription(adminActor, ws.id, {});
    const memberSub = await rtUseCases.openSubscription(memberActor, ws.id, {});
    expect(adminSub.ok && memberSub.ok).toBe(true);
    if (!adminSub.ok || !memberSub.ok) return;

    // 1. Trashed task in deleted cycle gets cycleId cleared upon restore
    const cyc = (
      await httpJson<ProjectCycleResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${pubPrj.id}/cycles`, {
        name: "Trash Cycle",
        startsOn: "2026-12-01",
        endsOn: "2026-12-14",
        status: "active",
      })
    ).data.cycle;
    const tTrashed = (
      await httpJson<TaskResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${pubPrj.id}/tasks`, {
        title: "Task to trash before cycle delete",
        cycleId: cyc.id,
      })
    ).data.task;
    await httpJson(h.app, admin.jar, "DELETE", `/api/v1/tasks/${tTrashed.id}?expectedVersion=${tTrashed.version}`);
    await httpJson(
      h.app,
      admin.jar,
      "DELETE",
      `/api/v1/projects/${pubPrj.id}/cycles/${cyc.id}?expectedVersion=${cyc.version}`,
    );
    const restoredTrashed = await httpJson(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${ws.id}/trash/task/${tTrashed.id}/restore`,
    );
    expect(restoredTrashed.status).toBe(200);
    const reloadedRestored = (
      await httpJson<TaskResponse>(h.app, admin.jar, "GET", `/api/v1/tasks/${tTrashed.id}`)
    ).data.task;
    expect(reloadedRestored.cycleId).toBeNull();

    // 2. Triage sectionId propagation to same-project subtasks
    const secRes = await httpJson<{ section: { id: string } }>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${pubPrj.id}/sections`,
      { name: "Backend Triage" },
    );
    const sectionId = secRes.data.section.id;
    const triageParent = (
      await httpJson<TaskResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${pubPrj.id}/tasks`, {
        title: "Parent triage task",
        triageState: "pending",
      })
    ).data.task;
    const triageChild = (
      await httpJson<TaskResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${pubPrj.id}/tasks`, {
        title: "Child subtask under triage",
        parentTaskId: triageParent.id,
      })
    ).data.task;
    await httpJson<DecideTriageResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${pubPrj.id}/triage/${triageParent.id}/decide`,
      {
        expectedVersion: triageParent.version,
        decision: "accept",
        sectionId,
      },
    );
    const reloadedChild = (
      await httpJson<TaskResponse>(h.app, admin.jar, "GET", `/api/v1/tasks/${triageChild.id}`)
    ).data.task;
    expect(reloadedChild.sectionId).toBe(sectionId);

    // 3. Similarity SQL pre-filter ignores 205 unrelated private inherited subtasks before LIMIT 200
    const privParent = (
      await httpJson<TaskResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${privPrj.id}/tasks`, {
        title: "Private root task",
      })
    ).data.task;
    const dupTarget = (
      await httpJson<TaskResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${pubPrj.id}/tasks`, {
        title: "PostgreSQL pool exhaustion during spikes",
      })
    ).data.task;
    // Update timestamps so inherited private children appear more recently updated
    for (let i = 0; i < 205; i += 1) {
      await httpJson<TaskResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${privPrj.id}/tasks`, {
        title: `Private noise subtask ${i}`,
        parentTaskId: privParent.id,
      });
    }
    const simProbe = (
      await httpJson<TaskResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${pubPrj.id}/tasks`, {
        title: "PostgreSQL connection pool exhaustion spikes",
      })
    ).data.task;
    const simCheck = await httpJson<SimilarTasksResponse>(
      h.app,
      outsider.jar,
      "GET",
      `/api/v1/tasks/${simProbe.id}/similar?scope=workspace`,
    );
    expect(simCheck.status).toBe(200);
    expect(simCheck.data.items.map((i) => i.task.id)).toContain(dupTarget.id);

    // 4. GitHub status transitions do not spawn recurring tasks
    const todoSt = pubPrj.statuses.find((s) => s.category === "todo")!;
    const doneSt = pubPrj.statuses.find((s) => s.category === "done")!;
    const whSetup = (
      await httpJson<ProjectGithubWebhookResponse>(
        h.app,
        admin.jar,
        "PUT",
        `/api/v1/projects/${pubPrj.id}/github-webhook`,
        {
          repositoryFullName: "acme/round2",
          enabled: true,
          prMergedStatusId: doneSt.id,
          triageNewIssues: false,
        },
      )
    ).data;
    const recTask = (
      await httpJson<TaskResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${pubPrj.id}/tasks`, {
        title: "Weekly dependency bump",
        statusId: todoSt.id,
        dueOn: "2026-12-08",
      })
    ).data.task;
    const recPutRes = await httpJson(
      h.app,
      admin.jar,
      "PUT",
      `/api/v1/tasks/${recTask.id}/recurrence`,
      {
        frequency: "daily",
        interval: 1,
        enabled: true,
      },
    );
    expect(recPutRes.status).toBe(200);
    const whSecret = whSetup.generatedSecret!;
    const recPrBody = JSON.stringify({
      action: "closed",
      repository: { full_name: "acme/round2" },
      pull_request: {
        number: 101,
        title: `${recTask.issueKey} Close weekly bump`,
        state: "closed",
        merged: true,
        html_url: "https://github.com/acme/round2/pull/101",
      },
    });
    const recSig = `sha256=${createHmac("sha256", whSecret)
      .update(Buffer.from(recPrBody, "utf8"))
      .digest("hex")}`;
    const whRecRes = await h.app.request(`http://prood.test${whSetup.webhook!.webhookPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-rec-101",
        "x-hub-signature-256": recSig,
      },
      body: recPrBody,
    });
    expect(whRecRes.status).toBe(200);
    const pubTasksAfter = await httpJson<{ tasks: Array<{ title: string; statusId: string | null }> }>(
      h.app,
      admin.jar,
      "GET",
      `/api/v1/projects/${pubPrj.id}/tasks`,
    );
    const bumpTasks = pubTasksAfter.data.tasks.filter((t) => t.title === "Weekly dependency bump");
    expect(bumpTasks).toHaveLength(1);
    expect(bumpTasks[0]?.statusId).toBe(doneSt.id);

    // Also create a private-project cycle event that outsider MUST NOT receive via SSE
    await httpJson<ProjectCycleResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${privPrj.id}/cycles`, {
      name: "Secret Cycle",
      startsOn: "2026-12-01",
      endsOn: "2026-12-14",
    });

    // Also test state-only triage decline + cycle carry-over + cycle delete emitting task.updated SSE!
    const stateOnlyTriage = (
      await httpJson<TaskResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${pubPrj.id}/tasks`, {
        title: "State-only triage decline task",
        triageState: "pending",
      })
    ).data.task;
    await httpJson<DecideTriageResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${pubPrj.id}/triage/${stateOnlyTriage.id}/decide`,
      {
        expectedVersion: stateOnlyTriage.version,
        decision: "decline",
      },
    );
    const cycSrc = (
      await httpJson<ProjectCycleResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${pubPrj.id}/cycles`, {
        name: "SSE Source Cycle",
        startsOn: "2026-12-01",
        endsOn: "2026-12-14",
        status: "active",
      })
    ).data.cycle;
    const cycDst = (
      await httpJson<ProjectCycleResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${pubPrj.id}/cycles`, {
        name: "SSE Dest Cycle",
        startsOn: "2026-12-15",
        endsOn: "2026-12-28",
        status: "upcoming",
      })
    ).data.cycle;
    const carriedTask = (
      await httpJson<TaskResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${pubPrj.id}/tasks`, {
        title: "Cycle SSE task",
        cycleId: cycSrc.id,
      })
    ).data.task;
    await httpJson<CompleteProjectCycleResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${pubPrj.id}/cycles/${cycSrc.id}/complete`,
      { expectedVersion: cycSrc.version, carryOverCycleId: cycDst.id },
    );
    await httpJson<DeleteProjectCycleResponse>(
      h.app,
      admin.jar,
      "DELETE",
      `/api/v1/projects/${pubPrj.id}/cycles/${cycDst.id}?expectedVersion=${cycDst.version}`,
    );

    // 5. SSE pollSubscription emits Dev Flow events & hydrated task updates only for readable projects
    async function drainPoll(
      subActor: typeof adminActor,
      startCursor: Parameters<typeof rtUseCases.pollSubscription>[2],
    ) {
      const items: Array<{
        eventType: string;
        projectId: string | null;
        task?: { id: string; cycleId: string | null; triageState: string; version: number };
      }> = [];
      let cursor = startCursor;
      for (let page = 0; page < 10; page += 1) {
        const res = await rtUseCases.pollSubscription(subActor, ws.id, cursor, {
          limit: 200,
        });
        expect(res.status).toBe("ok");
        if (res.status !== "ok") break;
        items.push(...res.items);
        cursor = res.nextCursor;
        if (!res.hasMore) break;
      }
      return items;
    }
    const [adminItems, memberItems] = await Promise.all([
      drainPoll(adminActor, adminSub.parsedCursor),
      drainPoll(memberActor, memberSub.parsedCursor),
    ]);
    const memberKinds = new Set(memberItems.map((i) => i.eventType));
    expect(memberKinds.has("project.cycle.created")).toBe(true);
    expect(memberKinds.has("task.triage.decided")).toBe(true);
    expect(memberKinds.has("github.webhook.processed")).toBe(true);
    expect(
      memberItems.some(
        (i) =>
          i.eventType === "task.updated" &&
          i.task?.id === stateOnlyTriage.id &&
          i.task.triageState === "declined",
      ),
    ).toBe(true);
    const carriedUpdates = memberItems.filter(
      (i) => i.eventType === "task.updated" && i.task?.id === carriedTask.id,
    );
    expect(carriedUpdates.some((i) => i.task?.cycleId === null)).toBe(true);
    expect(memberItems.some((i) => i.projectId === privPrj.id)).toBe(false);
    expect(adminItems.some((i) => i.projectId === privPrj.id)).toBe(true);
  });

  it("enforces task:read authorization before decideTriageTask under AccessKit dual enforcement", async () => {
    let activeDenies: Rule[] = [];
    const h = await createHarness({
      accessKitMode: "dual",
      extraDeniesForWorkspace: () => activeDenies,
    });
    const admin = await signUp(h, "ak-decide-admin@example.com", "Admin", true);
    const ws = (
      await httpJson<CreateWorkspaceResponse>(h.app, admin.jar, "POST", "/api/v1/workspaces", {
        name: "AK Decide WS",
        slug: `ak-decide-${Date.now()}`,
      })
    ).data.workspace;
    const prj = (
      await httpJson<ProjectResponse>(h.app, admin.jar, "POST", `/api/v1/workspaces/${ws.id}/projects`, {
        name: "AK Decide Project",
        visibility: "workspace",
      })
    ).data.project;
    const created = (
      await httpJson<TaskResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${prj.id}/tasks`, {
        title: "Protected triage task",
        triageState: "pending",
      })
    ).data.task;

    activeDenies = [
      {
        id: "deny_task_read_on_decide",
        principalKinds: ["human", "service"],
        roles: [],
        action: "read",
        subjectType: "task",
        conditions: [],
      },
    ];
    const denied = await httpJson(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prj.id}/triage/${created.id}/decide`,
      {
        expectedVersion: created.version,
        decision: "accept",
      },
    );
    expect(denied.status).toBe(404);
    const row = await h.db.kysely
      .selectFrom("tasks")
      .select(["triage_state"])
      .where("id", "=", created.id)
      .executeTakeFirstOrThrow();
    expect(row.triage_state).toBe("pending");
  });
});
