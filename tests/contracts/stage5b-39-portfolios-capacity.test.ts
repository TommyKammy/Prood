import { fixtureWrite } from "../fixture-submission.js";
import { guardRejectedWrite, taskTargets } from "./rejected-write.js";
import { grantTestClient } from "../grant-mcp.js";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aggregateInvestmentCosts } from "@prood/domain";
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
  type InvestmentQueueResponse,
  type InvestmentWorkflowResponse,
  type InvestmentResponse,
  type PlanningResponse,
  type PortfolioListResponse,
  type PortfolioResponse,
  type PortfolioRollupResponse,
  type ProjectDashboardSummaryResponse,
  type ProjectResponse,
  type TaskListResponse,
  type TaskSearchResponse,
  type MyTasksResponse,
  type TaskResponse,
  type UserCapacityListResponse,
  type UserCapacityResponse,
  type WorkspaceWorkloadResponse,
} from "@prood/contracts";
import { newInvestmentPlan } from "@prood/domain";
import type { PortfolioId, ProjectId, UserId } from "@prood/domain";
import {
  createProodAccessKitEvaluator,
  type Rule,
} from "@prood/integration-accesskit";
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
} from "@prood/persistence-postgres";
import {
  backupSqliteDatabase,
  createSqliteDatabase,
  restoreSqliteDatabase,
} from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";

const AUTH_SECRET = "test-secret-for-stage5b-pr39-portfolios-capacity";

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
  let currentMs = Date.parse("2026-12-08T02:00:00.000Z");
  const clock = { now: () => new Date(currentMs++) };

  let db: KyselyBackedDatabaseClient;
  let tempDir: string | null = null;
  let schemaName: string | null = null;

  if (driver === "sqlite") {
    tempDir = mkdtempSync(join(tmpdir(), "prood-5b-39-sqlite-"));
    db = createSqliteDatabase({ filePath: join(tempDir, "prood.sqlite") });
  } else {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required for PROOD_TEST_DB=postgres");
    }
    schemaName = `prood_5b_39_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
          clientId: "mcp-5b-39-client",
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

  await grantTestClient(db.uow, "mcp-5b-39-client");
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

async function initMcpSession(
  h: Harness,
  userId: UserId,
): Promise<{ subject: string; sessionId: string }> {
  const identityRow = await h.db.kysely
    .selectFrom("auth_identities")
    .select(["auth_subject"])
    .where("user_id", "=", userId)
    .executeTakeFirstOrThrow();
  const subject = identityRow.auth_subject;
  const initRes = await h.app.request("/mcp", {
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
        clientInfo: { name: "pr39-test", version: "1.0.0" },
      },
    }),
  });
  expect(initRes.status).toBe(200);
  const sessionId = initRes.headers.get("mcp-session-id")!;
  expect(sessionId).toBeTruthy();
  return { subject, sessionId };
}

async function callMcp(
  app: ReturnType<typeof createApp>,
  subject: string,
  sessionId: string,
  method: string,
  params: Record<string, unknown>,
  id = 2,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await app.request("/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer subject:${subject}`,
      "mcp-session-id": sessionId,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  const body = await parseMcpJsonOrSse(res);
  return { status: res.status, body };
}

function unwrapMcpTextJson<T>(mcpBody: Record<string, unknown>): T {
  const result = mcpBody.result as { content?: Array<{ text?: string }> };
  const raw = result?.content?.[0]?.text;
  if (!raw) {
    throw new Error(`Missing MCP text result: ${JSON.stringify(mcpBody)}`);
  }
  return JSON.parse(raw) as T;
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

async function addWorkspaceMember(
  h: Harness,
  workspaceId: string,
  userId: UserId,
  role: "admin" | "member" | "viewer",
): Promise<void> {
  await h.db.uow.run(async (repos) => {
    await repos.memberships.create({
      id: h.idGenerator.next("mbr"),
      workspaceId: workspaceId as never,
      userId,
      role,
      createdAt: h.clock.now().toISOString(),
    });
  });
}

// A rejected plan or membership change must also preserve linked projects and review history.
const portfolioTargets = [
  "portfolios", "portfolio_projects", "projects", "project_planning", "portfolio_briefings",
  "investment_comparisons", "investment_workflows", "personal_lists", "user_capacities",
] as const;

describe("Stage 5B PR 39 — Portfolios & Capacity contracts", () => {
  it("upgrades v40 -> v41 idempotently and supports SQLite backup/restore round-trip", async () => {
    const driver = targetDriver();
    if (driver === "sqlite") {
      const dir = mkdtempSync(join(tmpdir(), "prood-v41-upgrade-"));
      extraTempDirs.push(dir);
      const dbPath = join(dir, "upgrade.sqlite");
      const db = createSqliteDatabase({ filePath: dbPath });
      const pre = await db.migrate({ targetVersion: 40 });
      expect(pre.currentVersion).toBe(40);
      const upgraded = await db.migrate();
      expect(upgraded).toEqual({ appliedVersions: [41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });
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
      const schema = `prood_v41_up_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
      extraSchemas.push(schema);
      await createPostgresSchema(url, schema);
      const db = createPostgresDatabase({ connectionString: url, schema });
      const pre = await db.migrate({ targetVersion: 40 });
      expect(pre.currentVersion).toBe(40);
      const upgraded = await db.migrate();
      expect(upgraded).toEqual({ appliedVersions: [41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });
      const rerun = await db.migrate();
      expect(rerun).toEqual({ appliedVersions: [], currentVersion: 90 });
      await db.close();
    }
  });

  it("supports portfolio CRUD, optimistic concurrency, duplicate active names, and preserves hidden private project links", async () => {
    const h = await createHarness();
    const admin = await bootstrapAndSignUp(h, "admin@example.com", "Admin", true);
    const member = await bootstrapAndSignUp(h, "member@example.com", "Member");
    const viewer = await bootstrapAndSignUp(h, "viewer@example.com", "Viewer");
    const outsider = await bootstrapAndSignUp(h, "outsider@example.com", "Outsider");

    const ws = await reqJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "/api/v1/workspaces",
      { method: "POST", body: { name: "Portfolio WS", slug: `pf-${Date.now()}` } },
    );
    const wsId = ws.data.workspace.id;
    await addWorkspaceMember(h, wsId, member.userId, "member");
    await addWorkspaceMember(h, wsId, viewer.userId, "viewer");

    const wsPrj1 = (
      await reqJson<ProjectResponse>(h.app, admin.jar, `/api/v1/workspaces/${wsId}/projects`, {
        method: "POST",
        body: { name: "Public Initiative A", visibility: "workspace" },
      })
    ).data.project;
    const wsPrj2 = (
      await reqJson<ProjectResponse>(h.app, admin.jar, `/api/v1/workspaces/${wsId}/projects`, {
        method: "POST",
        body: { name: "Public Initiative B", visibility: "workspace" },
      })
    ).data.project;
    const privatePrj = (
      await reqJson<ProjectResponse>(h.app, admin.jar, `/api/v1/workspaces/${wsId}/projects`, {
        method: "POST",
        body: { name: "Secret Exec Project", visibility: "private" },
      })
    ).data.project;

    // Viewer cannot create
    const verifyDeniedPortfoliosPost = await guardRejectedWrite(h.db, portfolioTargets, {
      workspace_id: wsId, event_type: "portfolio.create", channel: "web",
      actor_user_id: viewer.userId, target_id: wsId, reason_code: "FORBIDDEN",
    });
    const viewerCreate = await reqJson<{ error: { code: string } }>(
      h.app,
      viewer.jar,
      `/api/v1/workspaces/${wsId}/portfolios`,
      { method: "POST", body: { name: "Viewer Denied" } },
    );
    expect(viewerCreate.status).toBe(403);
    await verifyDeniedPortfoliosPost();
    expect(await h.db.uow.run(repos => repos.outbox.listByWorkspace(wsId))).toContainEqual(
      expect.objectContaining({ eventType: "portfolio.create", actorUserId: viewer.userId,
        targetId: wsId, outcome: "denied", reasonCode: "FORBIDDEN" }));

    // Outsider cannot read (anti-existence 404)
    const outsiderList = await reqJson<{ error: { code: string } }>(
      h.app,
      outsider.jar,
      `/api/v1/workspaces/${wsId}/portfolios`,
    );
    expect(outsiderList.status).toBe(404);

    // Admin creates portfolio linking Public A + Secret Exec Private
    const created = await reqJson<PortfolioResponse>(
      h.app,
      admin.jar,
      `/api/v1/workspaces/${wsId}/portfolios`,
      {
        method: "POST",
        body: {
          name: "Company Goals",
          description: "Strategic milestones",
          color: "indigo",
          projectIds: [wsPrj1.id, privatePrj.id],
        },
      },
    );
    expect(created.status).toBe(201);
    const ptf = created.data.portfolio;
    expect(ptf.id).toMatch(/^ptf_/);
    expect(ptf.projectIds).toEqual([wsPrj1.id, privatePrj.id]);
    expect(ptf.version).toBe(2);

    // Case-insensitive duplicate active name -> 409
    const dup = await reqJson<{ error: { code: string } }>(
      h.app,
      admin.jar,
      `/api/v1/workspaces/${wsId}/portfolios`,
      { method: "POST", body: { name: "  company goals " } },
    );
    expect(dup.status).toBe(409);

    // Member cannot see privatePrj in listPortfolios or rollup
    const memberList = await reqJson<PortfolioListResponse>(
      h.app,
      member.jar,
      `/api/v1/workspaces/${wsId}/portfolios`,
    );
    expect(memberList.status).toBe(200);
    expect(memberList.data.portfolios[0]?.projectIds).toEqual([wsPrj1.id]);

    const memberRollup = await reqJson<PortfolioRollupResponse>(
      h.app,
      member.jar,
      `/api/v1/workspaces/${wsId}/portfolios/${ptf.id}/rollup`,
    );
    expect(memberRollup.status).toBe(200);
    expect(memberRollup.data.projects.map((p) => p.projectId)).toEqual([wsPrj1.id]);

    expect(memberRollup.data.totals.projectCount).toBe(1);
    expect((await reqJson(h.app, admin.jar, `/api/v1/projects/${privatePrj.id}/tasks`, {
      method: "POST", body: { title: "Private rollup task" },
    })).status).toBe(201);
    const rollupPath = `/api/v1/workspaces/${wsId}/portfolios/${ptf.id}/rollup`;
    const full = await reqJson<PortfolioRollupResponse>(h.app, admin.jar, rollupPath);
    expect(full.data.totals).toMatchObject({ projectCount: 2, totalTasks: 1, openTasks: 1 });
    const filtered = await reqJson<PortfolioRollupResponse>(h.app, member.jar, rollupPath);
    expect(filtered.data.totals).toEqual(memberRollup.data.totals);
    expect(filtered.data.portfolio.projectIds).toEqual([wsPrj1.id]);

    // #199 5S: compare the same mixed-visibility portfolio through both channels.
    for (const [user, expected] of [[admin, full.data], [member, filtered.data]] as const) {
      const session = await initMcpSession(h, user.userId);
      const read = async <T>(name: string, args: Record<string, unknown>) => {
        const result = await callMcp(h.app, session.subject, session.sessionId, "tools/call",
          { name, arguments: { workspaceId: wsId, ...args } });
        expect(result.status).toBe(200);
        return unwrapMcpTextJson<T>(result.body);
      };
      const listed = await read<PortfolioListResponse>("list_portfolios", {});
      expect(listed.portfolios.find(p => p.id === ptf.id)?.projectIds).toEqual(expected.portfolio.projectIds);
      const args = { portfolioId: ptf.id, asOfDate: expected.asOfDate };
      const rollup = await read<PortfolioRollupResponse>("get_portfolio_rollup", args);
      expect(rollup.totals).toEqual(expected.totals);
      expect(rollup.projects.map(p => p.projectId)).toEqual(expected.projects.map(p => p.projectId));
      const workload = await read<WorkspaceWorkloadResponse>("get_workspace_workload", args);
      expect(workload.projectCount).toBe(expected.totals.projectCount);
      expect(workload.totalOpenTasks).toBe(expected.totals.openTasks);
      if (user === member) expect(JSON.stringify([listed, rollup, workload])).not.toContain(privatePrj.id);
    }

    // Member updates portfolio projects -> adds Public B (replacing Public A), MUST preserve Admin's hidden privatePrj!
    const portfolioPath = `/api/v1/workspaces/${wsId}/portfolios/${ptf.id}`;
    for (const [event_type, method, suffix, body] of [
      ["portfolio.update", "PATCH", "", { expectedVersion: ptf.version, name: "Restricted" }],
      ["portfolio.projects.update", "PUT", "/projects", { expectedVersion: ptf.version, projectIds: [wsPrj2.id] }],
      ["portfolio.delete", "DELETE", "?expectedVersion=" + ptf.version, undefined],
    ] as const) {
      const verify = await guardRejectedWrite(h.db, portfolioTargets, {
        workspace_id: wsId, actor_user_id: viewer.userId, target_id: ptf.id,
        event_type, reason_code: "FORBIDDEN", channel: "web",
      });
      expect((await reqJson(h.app, viewer.jar, portfolioPath + suffix, { method, body })).status).toBe(403);
      await verify();
    }

    for (const [expectedVersion, status] of [[undefined, 400], [ptf.version - 1, 409]] as const) {
      const verifyProjects = await guardRejectedWrite(h.db, portfolioTargets);
      expect((await reqJson(h.app, member.jar, portfolioPath + "/projects", {
        method: "PUT", body: { expectedVersion, projectIds: [wsPrj2.id] },
      })).status).toBe(status);
      await verifyProjects();
    }
    const verifyMissingVersion = await guardRejectedWrite(h.db, portfolioTargets);
    expect((await reqJson(h.app, admin.jar, portfolioPath, {
      method: "PATCH", body: { name: "Missing version" },
    })).status).toBe(400);
    await verifyMissingVersion();
    const memberSetProjects = await reqJson<PortfolioResponse>(
      h.app,
      member.jar,
      `/api/v1/workspaces/${wsId}/portfolios/${ptf.id}/projects`,
      {
        method: "PUT",
        body: { expectedVersion: ptf.version, projectIds: [wsPrj2.id] },
      },
    );
    expect(memberSetProjects.status).toBe(200);
    expect(memberSetProjects.data.portfolio.projectIds).toEqual([wsPrj2.id]);
    expect(memberSetProjects.data.portfolio.version).toBe(3);

    // Admin inspects and sees BOTH Public B AND preserved hidden privatePrj
    const adminListAfter = await reqJson<PortfolioListResponse>(
      h.app,
      admin.jar,
      `/api/v1/workspaces/${wsId}/portfolios`,
    );
    expect(adminListAfter.data.portfolios[0]?.projectIds).toEqual([
      wsPrj2.id,
      privatePrj.id,
    ]);

    // Deleting privatePrj must allow subsequent setPortfolioProjects to prune the deleted link
    // rather than treating it as an inaccessible live private project
    const delPrivatePrj = await reqJson<{ deleted?: boolean }>(
      h.app,
      admin.jar,
      `/api/v1/projects/${privatePrj.id}`,
      { method: "DELETE", body: { expectedVersion: privatePrj.version } },
    );
    expect(delPrivatePrj.status).toBe(200);

    const memberSetPruned = await reqJson<PortfolioResponse>(
      h.app,
      member.jar,
      `/api/v1/workspaces/${wsId}/portfolios/${ptf.id}/projects`,
      {
        method: "PUT",
        body: { expectedVersion: 3, projectIds: [wsPrj1.id, wsPrj2.id] },
      },
    );
    expect(memberSetPruned.status).toBe(200);
    expect(memberSetPruned.data.portfolio.version).toBe(4);
    const persistedLinksAfterPrune = await h.db.uow.run((repos) =>
      repos.portfolios.listPortfolioProjectLinks([ptf.id]),
    );
    expect(persistedLinksAfterPrune.map((l) => l.projectId)).toEqual([
      wsPrj1.id,
      wsPrj2.id,
    ]);

    // Stale version conflict on PATCH and DELETE
    const verifyRename = await guardRejectedWrite(h.db, portfolioTargets);
    const stalePatch = await reqJson<{ error: { code: string } }>(
      h.app,
      admin.jar,
      `/api/v1/workspaces/${wsId}/portfolios/${ptf.id}`,
      { method: "PATCH", body: { expectedVersion: 1, name: "Stale Name" } },
    );
    expect(stalePatch.status).toBe(409);
    await verifyRename();

    const patched = await reqJson<PortfolioResponse>(
      h.app,
      admin.jar,
      `/api/v1/workspaces/${wsId}/portfolios/${ptf.id}`,
      { method: "PATCH", body: { expectedVersion: 4, name: "Renamed Goals" } },
    );
    expect(patched.status).toBe(200);
    expect(patched.data.portfolio.version).toBe(5);

    for (const [query, status] of [["", 400], ["?expectedVersion=0", 400], ["?expectedVersion=4", 409]] as const) {
      const verifyDelete = await guardRejectedWrite(h.db, portfolioTargets);
      const rejected = await reqJson(h.app, admin.jar,
        `/api/v1/workspaces/${wsId}/portfolios/${ptf.id}${query}`, { method: "DELETE" });
      expect(rejected.status).toBe(status);
      await verifyDelete();
      if (status === 409) expect(rejected.data).toMatchObject({ error: { code: "VERSION_CONFLICT" } });
    }
    expect(await h.db.kysely.selectFrom("outbox_events").select("target_id")
      .where("event_type", "=", "portfolio.deleted").where("target_id", "=", ptf.id).execute()).toHaveLength(0);

    // Soft-delete frees up name for re-creation
    const deleted = await reqJson<{ deleted: boolean }>(
      h.app,
      admin.jar,
      `/api/v1/workspaces/${wsId}/portfolios/${ptf.id}?expectedVersion=5`,
      { method: "DELETE" },
    );
    expect(deleted.status).toBe(200);
    const records = await h.db.uow.run(repos => repos.outbox.listByWorkspace(wsId));
    for (const [eventType, actorUserId] of [
      ["portfolio.created", admin.userId], ["portfolio.updated", admin.userId],
      ["portfolio.projects.updated", member.userId], ["portfolio.deleted", admin.userId],
    ]) {
      expect(records.some(e => e.eventType === eventType && e.actorUserId === actorUserId &&
        e.targetId === ptf.id && e.outcome === "succeeded"), eventType).toBe(true);
    }

    const recreate = await reqJson<PortfolioResponse>(
      h.app,
      admin.jar,
      `/api/v1/workspaces/${wsId}/portfolios`,
      { method: "POST", body: { name: "Renamed Goals" } },
    );
    expect(recreate.status).toBe(201);
  });

  it("matches single-project Dashboard counts 1:1 (AC-37) across subtasks and respects AccessKit Dual aggregate denies", async () => {
    let denyTaskAggregate = false;
    let denyTaskList = false;
    let denyProjectAggregate = false;

    const h = await createHarness({
      accessKitMode: "dual",
      extraDeniesForWorkspace: () => {
        const rules: Rule[] = [];
        if (denyProjectAggregate) {
          rules.push({
            id: "deny_prj_agg",
            principalKinds: ["human", "service"],
            roles: [],
            action: "aggregate",
            subjectType: "project",
            conditions: [{ field: "visibility", op: "eq", value: "private" }],
          });
        }
        if (denyTaskList) {
          rules.push({
            id: "deny_tsk_list",
            principalKinds: ["human", "service"],
            roles: [],
            action: "list",
            subjectType: "task",
            conditions: [{ field: "visibility", op: "eq", value: "private" }],
          });
        }
        if (denyTaskAggregate) {
          rules.push({
            id: "deny_tsk_agg",
            principalKinds: ["human", "service"],
            roles: [],
            action: "aggregate",
            subjectType: "task",
            conditions: [{ field: "visibility", op: "eq", value: "private" }],
          });
        }
        return rules;
      },
    });

    const admin = await bootstrapAndSignUp(h, "ac37@example.com", "AC37 Admin", true);
    const ws = await reqJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "/api/v1/workspaces",
      { method: "POST", body: { name: "AC37 WS", slug: `ac37-${Date.now()}` } },
    );
    const wsId = ws.data.workspace.id;

    const prj1 = (
      await reqJson<ProjectResponse>(h.app, admin.jar, `/api/v1/workspaces/${wsId}/projects`, {
        method: "POST",
        body: { name: "Project One", visibility: "workspace" },
      })
    ).data.project;
    const prj2 = (
      await reqJson<ProjectResponse>(h.app, admin.jar, `/api/v1/workspaces/${wsId}/projects`, {
        method: "POST",
        body: { name: "Project Two", visibility: "private" },
      })
    ).data.project;

    // Update health status on prj1
    await reqJson(h.app, admin.jar, `/api/v1/projects/${prj1.id}`, {
      method: "PATCH",
      body: { expectedVersion: prj1.version, projectStatus: "on_track" },
    });

    // Seed tasks + nested subtasks (inherited project_id = NULL) across prj1 and prj2
    const t1 = (
      await reqJson<TaskResponse>(h.app, admin.jar, `/api/v1/projects/${prj1.id}/tasks`, {
        method: "POST",
        body: { title: "P1 Open Overdue", dueOn: "2026-12-01" },
      })
    ).data.task;
    await reqJson(h.app, admin.jar, `/api/v1/tasks/${t1.id}`, {
      method: "PATCH",
      body: { expectedVersion: t1.version, progress: 40 },
    });

    // Inherited subtask under t1 (due today = 2026-12-08)
    await reqJson<TaskResponse>(h.app, admin.jar, `/api/v1/projects/${prj1.id}/tasks`, {
      method: "POST",
      body: {
        title: "P1 Subtask Due Today",
        assigneeId: admin.userId,
        dueOn: "2026-12-08",
        parentTaskId: t1.id,
        inheritParentProject: true,
      },
    });

    // Completed root task in prj1
    const doneStatus = await h.db.kysely
      .selectFrom("project_statuses")
      .select("id")
      .where("project_id", "=", prj1.id)
      .where("category", "=", "done")
      .executeTakeFirstOrThrow();
    const doneRoot = await reqJson<TaskResponse>(h.app, admin.jar, `/api/v1/projects/${prj1.id}/tasks`, {
      method: "POST",
      body: { title: "P1 Done", statusId: doneStatus.id, dueOn: "2026-12-08", assigneeId: admin.userId },
    });
    expect((await reqJson<TaskResponse>(h.app, admin.jar, `/api/v1/tasks/${doneRoot.data.task.id}`, {
      method: "PATCH",
      body: { completedAt: "2026-12-08T12:00:00Z", expectedVersion: doneRoot.data.task.version },
    })).status).toBe(200);

    // Tasks in prj2 (next_7_days + no due date)
    await reqJson<TaskResponse>(h.app, admin.jar, `/api/v1/projects/${prj2.id}/tasks`, {
      method: "POST",
      body: { title: "P2 Due Thursday", dueOn: "2026-12-10", assigneeId: admin.userId },
    });
    await reqJson<TaskResponse>(h.app, admin.jar, `/api/v1/projects/${prj2.id}/tasks`, {
      method: "POST",
      body: { title: "P2 Open Later", dueOn: "2026-12-30" },
    });

    const ptf = (
      await reqJson<PortfolioResponse>(h.app, admin.jar, `/api/v1/workspaces/${wsId}/portfolios`, {
        method: "POST",
        body: {
          name: "AC37 Parity Portfolio",
          projectIds: [prj1.id, prj2.id],
        },
      })
    ).data.portfolio;

    for (const includeSubtasks of [true, false]) {
      const subFlag = includeSubtasks ? "true" : "false";
      const [rollup, d1, d2] = await Promise.all([
        reqJson<PortfolioRollupResponse>(
          h.app,
          admin.jar,
          `/api/v1/workspaces/${wsId}/portfolios/${ptf.id}/rollup?asOfDate=2026-12-08&includeSubtasks=${subFlag}&review=true&metric=open`,
        ),
        reqJson<ProjectDashboardSummaryResponse>(
          h.app,
          admin.jar,
          `/api/v1/projects/${prj1.id}/dashboard?asOfDate=2026-12-08&includeSubtasks=${subFlag}`,
        ),
        reqJson<ProjectDashboardSummaryResponse>(
          h.app,
          admin.jar,
          `/api/v1/projects/${prj2.id}/dashboard?asOfDate=2026-12-08&includeSubtasks=${subFlag}`,
        ),
      ]);

      expect(rollup.status).toBe(200);
      expect(d1.status).toBe(200);
      expect(d2.status).toBe(200);

      const r1 = rollup.data.projects.find((p) => p.projectId === prj1.id)!;
      const r2 = rollup.data.projects.find((p) => p.projectId === prj2.id)!;

      expect(rollup.data.detail).toHaveLength(rollup.data.totals.openTasks);
      for (const project of [r1, r2]) {
        expect(rollup.data.detail?.filter(task => task.projectId === project.projectId)).toHaveLength(project.openTasks);
      }
      // Exact AC-37 Dashboard parity per project
      for (const [rp, ds] of [
        [r1, d1.data.summary],
        [r2, d2.data.summary],
      ] as const) {
        expect(rp.totalTasks).toBe(ds.totalTasks);
        expect(rp.openTasks).toBe(ds.openTasks);
        expect(rp.completedTasks).toBe(ds.completedTasks);
        const dsOverdue =
          ds.byDueBucket.find((b) => b.bucket === "overdue")?.count ?? 0;
        expect(rp.overdueTasks).toBe(dsOverdue);
        for (const bucketItem of ds.byDueBucket) {
          expect(rp.dueBucketCounts[bucketItem.bucket]).toBe(bucketItem.count);
        }
      }

      // Totals match sum across both projects
      expect(rollup.data.totals.totalTasks).toBe(
        d1.data.summary.totalTasks + d2.data.summary.totalTasks,
      );
      expect(rollup.data.totals.openTasks).toBe(
        d1.data.summary.openTasks + d2.data.summary.openTasks,
      );
      expect(rollup.data.totals.completedTasks).toBe(
        d1.data.summary.completedTasks + d2.data.summary.completedTasks,
      );
    }

    const detail = (includeSubtasks: boolean) => reqJson<WorkspaceWorkloadResponse>(
      h.app,
      admin.jar,
      `/api/v1/workspaces/${wsId}/workload?asOfDate=2026-12-08&period=this_week&portfolioId=${ptf.id}&detailUserId=${admin.userId}&includeSubtasks=${includeSubtasks}`,
    );
    const inclusive = await detail(true);
    expect(inclusive.data).toMatchObject({ totalOpenTasks: 2, totalCompletedTasks: 1 });
    expect(inclusive.data.detail?.tasks.map((t) => t.title)).toEqual([
      "P1 Subtask Due Today", "P2 Due Thursday",
    ]);
    const roots = await detail(false);
    expect(roots.data.totalOpenTasks).toBe(1);
    expect(roots.data.detail?.tasks.map((t) => t.projectId)).toEqual([prj2.id]);
    denyTaskList = true;
    const restrictedReview = await reqJson<PortfolioRollupResponse>(h.app, admin.jar,
      `/api/v1/workspaces/${wsId}/portfolios/${ptf.id}/rollup?review=true&metric=open&includeSubtasks=true`);
    expect(restrictedReview.data.totals.openTasks).toBe(4);
    expect(restrictedReview.data.detail?.map(task => task.projectId)).toEqual([prj1.id, prj1.id]);
    expect(JSON.stringify(restrictedReview.data)).not.toContain("P2 Due Thursday");
    const restricted = await detail(true);
    expect(restricted.data.totalOpenTasks).toBe(2);
    expect(restricted.data.detail?.tasks.map((t) => t.projectId)).toEqual([prj1.id]);
    expect(JSON.stringify(restricted.data)).not.toContain("P2 Due Thursday");
    denyTaskList = false;

    // AccessKit Dual: denying project:aggregate removes prj2 from rollup & workload
    denyProjectAggregate = true;
    const rollupDeniedProject = await reqJson<PortfolioRollupResponse>(
      h.app,
      admin.jar,
      `/api/v1/workspaces/${wsId}/portfolios/${ptf.id}/rollup?asOfDate=2026-12-08`,
    );
    expect(rollupDeniedProject.status).toBe(200);
    expect(rollupDeniedProject.data.projects.map((p) => p.projectId)).toEqual([
      prj1.id,
    ]);

    // Reset project deny and deny task:aggregate on prj2 -> STILL excludes prj2
    denyProjectAggregate = false;
    denyTaskAggregate = true;
    const rollupDeniedTask = await reqJson<PortfolioRollupResponse>(
      h.app,
      admin.jar,
      `/api/v1/workspaces/${wsId}/portfolios/${ptf.id}/rollup?asOfDate=2026-12-08`,
    );
    expect(rollupDeniedTask.status).toBe(200);
    expect(rollupDeniedTask.data.projects.map((p) => p.projectId)).toEqual([
      prj1.id,
    ]);
    const workloadDeniedTask = await reqJson<WorkspaceWorkloadResponse>(
      h.app,
      admin.jar,
      `/api/v1/workspaces/${wsId}/workload?asOfDate=2026-12-08`,
    );
    expect(workloadDeniedTask.data.projectCount).toBe(1);
    expect((await detail(true)).data.detail?.tasks.map((t) => t.projectId)).toEqual([prj1.id]);
  });

  it("serializes dated task work and rejects duplicate, forged or future entries", async () => {
    const h = await createHarness();
    const admin = await bootstrapAndSignUp(h, "lead@example.com", "Lead", true);
    const member = await bootstrapAndSignUp(h, "writer@example.com", "Writer");
    const viewer = await bootstrapAndSignUp(h, "viewer@example.com", "Reader");
    const ws = (await reqJson<CreateWorkspaceResponse>(h.app, admin.jar, "/api/v1/workspaces",
      { method:"POST", body:{name:"Team", slug:"team"} })).data.workspace;
    await addWorkspaceMember(h,ws.id,member.userId,"member");
    await addWorkspaceMember(h,ws.id,viewer.userId,"viewer");
    const project = (await reqJson<ProjectResponse>(h.app,admin.jar,`/api/v1/workspaces/${ws.id}/projects`,
      { method:"POST", body:{name:"Delivery",visibility:"workspace"} })).data.project;
    const task = (await reqJson<TaskResponse>(h.app,admin.jar,`/api/v1/projects/${project.id}/tasks`,
      { method:"POST",body:{title:"Review",assigneeId:member.userId} })).data.task;
    const url = "/api/v1/tasks/" + task.id;
    const entry = { id:"entry_00000001",date:"2020-01-01",hours:1.25 };
    const put = (workLog:unknown,expectedVersion=task.version,jar=member.jar) =>
      reqJson<TaskResponse>(h.app,jar,url,{method:"PATCH",body:{expectedVersion,workLog}});
    expect((await put(entry,task.version,viewer.jar)).status).toBe(403);
    for (const patch of [{person:admin.userId},{cost:1},{date:"2199-01-01"},{hours:0},{hours:1.001}]) {
      expect((await put({...entry,...patch})).status).toBe(400);
    }
    const results = await Promise.all([put(entry),put(entry)]);
    expect(results.map(r=>r.status).sort()).toEqual([200,409]);
    const saved = results.find(r=>r.status === 200)!.data.task;
    expect(saved).toMatchObject({actualHours:1.25,loggedHours:1.25});
    expect(saved).not.toHaveProperty("workLogs");
    expect((await put(entry,saved.version)).status).toBe(409);
    expect((await put({...entry,id:"entry_00000002",hours:23},saved.version)).status).toBe(400);
    const after = (await reqJson<TaskResponse>(h.app,member.jar,url)).data.task;
    expect(after).toMatchObject({version:saved.version,actualHours:1.25,loggedHours:1.25});
    const correction = {...entry,action:"correct",reason:"Wrong day",date:"2020-02-03",hours:6};
    const cancel = {id:entry.id,action:"cancel",reason:"Duplicate"};
    const detail = (jar:CookieJar) => reqJson<TaskResponse>(h.app,jar,url+"?workLogs=true");
    expect((await detail(viewer.jar)).data.workLogDetails).toBeUndefined();
    const peer = await bootstrapAndSignUp(h, "peer@example.com", "Peer");
    await addWorkspaceMember(h, ws.id, peer.userId, "member");
    for (const change of [correction, cancel, { ...cancel, id: "entry_missing_123" }]) {
      expect((await put(change, saved.version, peer.jar)).status).toBe(404);
    }
    const peerEvents = () => h.db.kysely.selectFrom("outbox_events")
      .select(["id", "event_type", "outcome"]).where("actor_user_id", "=", peer.userId)
      .where("target_id", "=", task.id).where("action", "=", "task.update").execute();
    const prior = await peerEvents();
    const mixed = await reqJson<TaskResponse>(h.app, peer.jar, url, {
      method: "PATCH", body: { expectedVersion: saved.version, title: "Do not persist", workLog: correction },
    });
    expect(mixed.status).toBe(400);
    const added = (await peerEvents()).filter(row => !prior.some(existing => existing.id === row.id));
    expect(added).toEqual([expect.objectContaining({ event_type: "task.update.denied", outcome: "denied" })]);
    // A missing entry must have the same external response, without a denial audit.
    const absent = await reqJson<TaskResponse>(h.app, peer.jar, url, {
      method: "PATCH", body: { expectedVersion: saved.version, title: "Do not persist",
        workLog: { ...correction, id: "entry_missing_123" } },
    });
    expect(absent.status).toBe(mixed.status);
    expect(absent.data).toEqual(mixed.data);
    const denied = await h.db.kysely.selectFrom("outbox_events")
      .select(["event_type", "reason_code", "payload_json", "outcome"])
      .where("actor_user_id", "=", peer.userId).where("target_id", "=", task.id)
      .where("action", "=", "task.update").execute();
    expect(denied).toHaveLength(3);
    for (const row of denied) {
      expect(row).toMatchObject({ event_type: "task.update.denied", reason_code: "FORBIDDEN", outcome: "denied" });
      expect(JSON.parse(row.payload_json)).toMatchObject({ taskId: task.id, changedFields: ["workLog"] });
      for (const value of [entry.id, correction.reason, cancel.reason, correction.date, "Do not persist"]) {
        expect(row.payload_json).not.toContain(value);
      }
    }
    expect((await detail(member.jar)).data.task).toMatchObject({ title: saved.title, version: saved.version, loggedHours: 1.25 });
    expect((await put({...correction,reason:" "},saved.version)).status).toBe(400);
    expect((await put({...correction,person:admin.userId},saved.version)).status).toBe(400);
    expect((await put({...correction,date:"2199-01-01"},saved.version)).status).toBe(400);
    const edits = await Promise.all([put(correction,saved.version),put(correction,saved.version)]);
    expect(edits.map(e=>e.status).sort()).toEqual([200,409]);
    const corrected = edits.find(e=>e.status===200)!.data.task;
    expect(corrected).toMatchObject({actualHours:6,loggedHours:6});
    const cancelled = await put(cancel,corrected.version,admin.jar);
    expect(cancelled.data.task).toMatchObject({actualHours:0,loggedHours:0});
    expect((await put(cancel,cancelled.data.task.version)).status).toBe(409);
    expect((await put(entry,cancelled.data.task.version)).status).toBe(409);
    const entries = (await detail(member.jar)).data.workLogDetails?.entries;
    expect(entries).toMatchObject([{person:member.userId,hours:0,history:[
      {by:member.userId,reason:correction.reason,before:{date:entry.date,hours:entry.hours},after:{date:correction.date,hours:6}},
      {by:admin.userId,reason:cancel.reason,before:{date:correction.date,hours:6},after:null},
    ]}]);
  });

  it("keeps placements separate from primary tasks and never grants access through the target", async () => {
    let denySourceRead = false;
    const h = await createHarness({
      accessKitMode: "dual",
      extraDeniesForWorkspace: () => denySourceRead ? [{
        id: "deny_placement_source", principalKinds: ["human"], roles: [],
        action: "read", subjectType: "task",
        conditions: [{ field: "visibility", op: "eq", value: "private" }],
      }] : [],
    });
    const admin = await bootstrapAndSignUp(h, "multi@example.com", "Admin", true);
    const member = await bootstrapAndSignUp(h, "other@example.com", "Member");
    const workspace = async (name: string) => (await reqJson<CreateWorkspaceResponse>(
      h.app, admin.jar, "/api/v1/workspaces",
      { method: "POST", body: { name, slug: `${name}-${Date.now()}` } },
    )).data.workspace.id;
    const wsId = await workspace("multi");
    await addWorkspaceMember(h, wsId, member.userId, "member");
    const project = async (name: string, visibility = "workspace", id = wsId) =>
      (await reqJson<ProjectResponse>(h.app, admin.jar, `/api/v1/workspaces/${id}/projects`, {
        method: "POST", body: { name, visibility },
      })).data.project.id;
    const source = await project("Source", "private");
    const destination = await project("Destination");
    const other = await project("Other", "workspace", await workspace("separate"));
    const task = (await reqJson<TaskResponse>(h.app, admin.jar, `/api/v1/projects/${source}/tasks`, {
      method: "POST", body: { title: "Restricted task", assigneeId: admin.userId },
    })).data.task;
    const change = (params: Record<string, unknown> = {}, jar = admin.jar) =>
      reqJson<{ changed: boolean }>(h.app, jar, `/api/v1/tasks/${task.id}/placements`, {
        method: "POST", body: {
          action: "add", projectId: destination, expectedVersion: task.version, ...params,
        },
      });
    const list = async (jar = admin.jar) => (await reqJson<TaskListResponse>(
      h.app, jar, `/api/v1/projects/${destination}/tasks`,
    )).data;
    const workload = async () => (await reqJson<WorkspaceWorkloadResponse>(
      h.app, admin.jar, `/api/v1/workspaces/${wsId}/workload?detailUserId=${admin.userId}`,
    )).data;
    const taskNotifications = async () => ({
      inbox: await h.db.kysely.selectFrom("inbox_items").select("id")
        .where("task_id", "=", task.id).orderBy("id").execute(),
      events: await h.db.kysely.selectFrom("outbox_events").select("event_id")
        .where("target_id", "=", task.id).orderBy("event_id").execute(),
    });
    const before = await workload();
    const originalNotifications = await taskNotifications();
    expect(before.totalOpenTasks).toBe(1);
    expect((await change({ projectId: source })).status).toBe(404);
    expect((await change({ projectId: other })).status).toBe(404);
    expect((await change({ sectionId: h.idGenerator.next("sec") })).status).toBe(404);
    expect((await change({ expectedVersion: task.version + 1 })).status).toBe(409);
    const verifyDeniedPlacementsPost = await guardRejectedWrite(h.db, [...taskTargets, "project_sections"], null);
    expect((await change({}, member.jar)).status).toBe(404);
    await verifyDeniedPlacementsPost();
    expect((await change()).data.changed).toBe(true);
    expect((await change()).data.changed).toBe(false);
    const result = await list();
    expect(result.tasks).toEqual([]);
    const scoped = async (jar = admin.jar, query = "Restricted", scope = destination) =>
      (await reqJson<{ items: { id: string }[] }>(h.app, jar,
        `/api/v1/workspaces/${wsId}/search?q=${query}&projectId=${scope}&limit=1`)).data.items.map(i => i.id);
    const legacy = async (query: string) => (await reqJson<TaskSearchResponse>(
      h.app, admin.jar, `/api/v1/workspaces/${wsId}/tasks/search?q=${query}&projectId=${destination}`,
    )).data.items.map(row => row.task.id);
    expect(await legacy("Restricted")).toEqual([task.id]);
    expect(await legacy(task.id)).toEqual([task.id]);
    expect(await scoped()).toEqual([task.id]);
    expect(await scoped(admin.jar, task.id)).toEqual([task.id]);
    expect(await scoped(admin.jar, "Restricted", source)).toEqual([task.id]);
    expect(await scoped(member.jar)).toEqual([]);
    const filtered = async (filter: string) => (await reqJson<TaskListResponse>(
      h.app, admin.jar, `/api/v1/projects/${destination}/tasks?${filter}`,
    )).data.placements;
    expect(await filtered("completion=incomplete&assignee=me&dueBucket=none"))
      .toMatchObject([{ taskId: task.id, assigneeId: admin.userId, dueOn: null }]);
    expect(await filtered("completion=completed")).toBeUndefined();
    expect(await filtered("dueBucket=today")).toBeUndefined();
    const getMemberships = async () => (await reqJson<TaskResponse>(
      h.app, admin.jar, `/api/v1/tasks/${task.id}`,
    )).data.memberships;
    expect(await getMemberships()).toMatchObject([{ projectId: destination, canEdit: true }]);
    expect(result.placements).toMatchObject([{ taskId: task.id, sourceProjectId: source, canRemove: true }]);
    expect(await workload()).toEqual(before);
    const hidden = await list(member.jar);
    expect(hidden.placements).toBeUndefined();
    expect(JSON.stringify(hidden)).not.toContain(task.id);
    expect(JSON.stringify(hidden)).not.toContain(source);
    const mine = await reqJson<MyTasksResponse>(h.app, admin.jar, `/api/v1/workspaces/${wsId}/my-tasks`);
    expect(mine.data.tasks.map((item) => item.id)).toEqual([task.id]);
    const search = await reqJson<TaskSearchResponse>(
      h.app, admin.jar, `/api/v1/workspaces/${wsId}/tasks/search?q=Restricted`,
    );
    expect(search.data.items.map((item) => item.task.id)).toEqual([task.id]);
    denySourceRead = true;
    expect(await scoped()).toEqual([]);
    expect(await legacy(task.id)).toEqual([]);
    expect((await list()).placements).toBeUndefined();
    expect((await workload()).detail?.tasks).toEqual([]);
    denySourceRead = false;
    const remove = { action: "remove", createdAt: result.placements![0]!.createdAt };
    expect((await change(remove, member.jar)).status).toBe(404);
    expect((await change({ ...remove, createdAt: "stale" })).data.changed).toBe(false);
    expect((await change(remove)).data.changed).toBe(true);
    expect(await scoped()).toEqual([]);
    expect(await getMemberships()).toEqual([]);
    expect(await taskNotifications()).toEqual(originalNotifications);
    const refreshes = await h.db.kysely.selectFrom("outbox_events")
      .select(["project_id", "target_id", "payload_json"])
      .where("event_type", "=", "project.placements.changed").execute();
    expect(refreshes).toHaveLength(2);
    for (const event of refreshes) {
      expect(event.target_id).toBe(destination);
      expect(event.project_id).toBe(destination);
      expect(JSON.parse(event.payload_json)).toEqual({
        schemaVersion: expect.any(Number),
        actorUserId: admin.userId,
        workspaceId: wsId,
        projectId: destination,
      });
    }
    expect((await list()).placements).toBeUndefined();
    expect(await workload()).toEqual(before);
    expect((await change()).data.changed).toBe(true);
    const section = (await reqJson<{ section: { id: string } }>(
      h.app, admin.jar, `/api/v1/projects/${destination}/sections`, { method: "POST", body: { name: "Review" } },
    )).data.section;
    const update = { action: "section", previousSectionId: null, sectionId: section.id,
      createdAt: (await getMemberships())![0]!.createdAt };
    expect((await change(update)).data.changed).toBe(true);
    expect((await change({ ...update, sectionId: null })).status).toBe(409);
    expect(await filtered("section=" + section.id)).toMatchObject([{ taskId: task.id }]);
    expect(await getMemberships()).toMatchObject([{ sectionName: "Review" }]);
    const move = async (projectId: string, expectedVersion: number) => {
      const res = await reqJson<TaskResponse>(h.app, admin.jar, `/api/v1/tasks/${task.id}/move`, {
        method: "POST", body: { projectId, expectedVersion },
      });
      expect(res.status).toBe(200);
      return res.data.task.version;
    };
    // A visible task does not reveal a private destination to its readers.
    const publicTask = (await reqJson<TaskResponse>(
      h.app, admin.jar, `/api/v1/projects/${destination}/tasks`, {
        method: "POST", body: { title: "Public task" },
      })).data.task;
    const privateLink = await reqJson<{ changed: boolean }>(
      h.app, admin.jar, `/api/v1/tasks/${publicTask.id}/placements`, {
        method: "POST", body: { action: "add", projectId: source, expectedVersion: publicTask.version },
      });
    expect(privateLink.data.changed).toBe(true);
    const visibleTask = await reqJson<TaskResponse>(h.app, member.jar, `/api/v1/tasks/${publicTask.id}`);
    expect(visibleTask.status).toBe(200);
    expect(visibleTask.data.memberships).toEqual([]);
    expect(JSON.stringify(visibleTask.data)).not.toContain(source);

    // Authorizing one link must not include unrelated tasks from its primary project.
    const unrelated = await reqJson<TaskResponse>(h.app, admin.jar, `/api/v1/projects/${source}/tasks`, {
      method: "POST", body: { title: "Another private task" },
    });
    expect(await scoped(admin.jar, unrelated.data.task.id)).toEqual([]);
    expect(await legacy("Another private")).toEqual([]);
    await move(source, await move(destination, task.version));
    expect((await list()).placements).toBeUndefined();
  });

  it("groups work by due week, charging a spanning task only to its due week", async () => {
    const h = await createHarness();
    const admin = await bootstrapAndSignUp(h, "weeks@example.com", "Week Admin", true);
    const ws = await reqJson<CreateWorkspaceResponse>(
      h.app, admin.jar, "/api/v1/workspaces",
      { method: "POST", body: { name: "Weekly", slug: `week-${Date.now()}` } },
    );
    const root = `/api/v1/workspaces/${ws.data.workspace.id}`;
    const project = await reqJson<ProjectResponse>(h.app, admin.jar, `${root}/projects`, {
      method: "POST", body: { name: "Weekly", visibility: "workspace" },
    });
    const add = async (title: string, dueOn?: string, startOn?: string) => {
      const res = await reqJson<TaskResponse>(
        h.app, admin.jar, `/api/v1/projects/${project.data.project.id}/tasks`,
        { method: "POST", body: { title, dueOn, startOn, assigneeId: admin.userId } },
      );
      expect(res.status).toBe(201);
    };
    const load = (period: string) => reqJson<WorkspaceWorkloadResponse>(
      h.app, admin.jar,
      `${root}/workload?asOfDate=2026-12-23&detailUserId=${admin.userId}&period=${period}`,
    );
    await add("Sunday", "2026-12-20");
    await add("Saturday", "2026-12-26");
    const original = await load("this_week");
    expect(original.data.members[0]).toMatchObject({ openTasks: 2, estimatedHours: 8 });
    await add("Outside", "2027-01-03");
    await add("Spanning", "2026-12-27", "2026-12-23");
    await add("New year", "2027-01-02");
    await add("Undated");
    expect((await load("this_week")).data).toEqual(original.data);
    for (const [period, expected] of [
      ["this_week", ["Sunday", "Saturday"]],
      ["next_week", ["Spanning", "New year"]],
      ["none", ["Undated"]],
      ["all", ["Sunday", "Saturday", "Spanning", "New year", "Outside", "Undated"]],
    ] as const) {
      const { data } = await load(period);
      expect(data.totalOpenTasks).toBe(expected.length);
      expect(data.detail?.tasks.map((task) => task.title)).toEqual(expected);
      expect(data.members[0]?.estimatedHours).toBe(4 * expected.length);
    }
    await add("Previous Saturday", "2026-12-19");
    await reqJson<TaskResponse>(h.app, admin.jar, `/api/v1/projects/${project.data.project.id}/tasks`, {
      method: "POST", body: { title: "Unassigned", dueOn: "2026-12-21" },
    });
    const group = async (name: string) => reqJson<WorkspaceWorkloadResponse>(
      h.app, admin.jar, `${root}/workload?asOfDate=2026-12-23&period=this_week&detailGroup=${name}`);
    expect((await group("previous")).data).toMatchObject({
      previousOpenTasks: 1, totalOpenTasks: 3, groupDetail: { tasks: [{ title: "Previous Saturday" }] },
    });
    expect((await group("unassigned")).data.groupDetail?.tasks.map(t => t.title)).toEqual(["Unassigned"]);
    expect((await group("bad")).status).toBe(400);
    expect((await load("this_week&detailGroup=previous")).status).toBe(400);
    for (const invalid of ["later", "all&period=none", "none&detailUserId=bad"]) {
      expect((await load(invalid)).status).toBe(400);
    }
  });

  it("enforces user capacity RBAC, optimistic versioning, accurate workload/overload math, and FastMCP tool scopes", async () => {
    const h = await createHarness();
    const admin = await bootstrapAndSignUp(h, "cap-admin@example.com", "Cap Admin", true);
    const member = await bootstrapAndSignUp(h, "cap-member@example.com", "Cap Member");
    const viewer = await bootstrapAndSignUp(h, "cap-viewer@example.com", "Cap Viewer");

    const ws = await reqJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "/api/v1/workspaces",
      { method: "POST", body: { name: "Capacity WS", slug: `cap-${Date.now()}` } },
    );
    const wsId = ws.data.workspace.id;
    await addWorkspaceMember(h, wsId, member.userId, "member");
    await addWorkspaceMember(h, wsId, viewer.userId, "viewer");

    const prj = (
      await reqJson<ProjectResponse>(h.app, admin.jar, `/api/v1/workspaces/${wsId}/projects`, {
        method: "POST",
        body: { name: "Workload Project", visibility: "workspace" },
      })
    ).data.project;

    // Assign 3 open tasks to member, 1 unassigned open task
    for (let i = 1; i <= 3; i += 1) {
      await reqJson<TaskResponse>(h.app, admin.jar, `/api/v1/projects/${prj.id}/tasks`, {
        method: "POST",
        body: { title: `Member Task ${i}`, assigneeId: member.userId },
      });
    }
    await reqJson<TaskResponse>(h.app, admin.jar, `/api/v1/projects/${prj.id}/tasks`, {
      method: "POST",
      body: { title: "Unassigned Backlog" },
    });

    // Default capacities returned for all 3 active members
    const initialCaps = await reqJson<UserCapacityListResponse>(
      h.app,
      member.jar,
      `/api/v1/workspaces/${wsId}/capacities`,
    );
    expect(initialCaps.status).toBe(200);
    expect(initialCaps.data.capacities).toHaveLength(3);
    expect(initialCaps.data.capacities[0]).toMatchObject({
      weeklyCapacityTasks: 10,
      weeklyCapacityHours: 40,
      defaultTaskHours: 4,
      isCustom: false,
      version: 0,
    });

    // Viewer cannot edit even their own capacity
    const viewerPut = await reqJson<{ error: { code: string } }>(
      h.app,
      viewer.jar,
      `/api/v1/workspaces/${wsId}/capacities/${viewer.userId}`,
      { method: "PUT", body: { weeklyCapacityTasks: 5, weeklyCapacityHours: 20 } },
    );
    expect(viewerPut.status).toBe(403);

    // Member cannot edit admin's capacity, CAN edit own capacity
    const verifyOtherCapacity = await guardRejectedWrite(h.db, portfolioTargets, {
      workspace_id: wsId, event_type: "user_capacity.update", channel: "web",
      actor_user_id: member.userId, target_id: wsId, reason_code: "FORBIDDEN",
    });
    const memberEditOther = await reqJson<{ error: { code: string } }>(
      h.app,
      member.jar,
      `/api/v1/workspaces/${wsId}/capacities/${admin.userId}`,
      { method: "PUT", body: { weeklyCapacityTasks: 5, weeklyCapacityHours: 20 } },
    );
    expect(memberEditOther.status).toBe(403);
    await verifyOtherCapacity();

    const memberSelfEdit = await reqJson<UserCapacityResponse>(
      h.app,
      member.jar,
      `/api/v1/workspaces/${wsId}/capacities/${member.userId}`,
      {
        method: "PUT",
        body: {
          expectedVersion: 0,
          weeklyCapacityTasks: 2,
          weeklyCapacityHours: 10,
          defaultTaskHours: 4,
        },
      },
    );
    expect(memberSelfEdit.status).toBe(200);
    const capacityEvents = await h.db.uow.run(repos => repos.outbox.listByWorkspace(wsId));
    expect(capacityEvents.filter(e => e.eventType === "user_capacity.update" && e.actorUserId === member.userId))
      .toEqual([expect.objectContaining({ targetId: wsId, outcome: "denied", reasonCode: "FORBIDDEN" })]);
    expect(capacityEvents.filter(e => e.eventType === "user_capacity.updated" && e.actorUserId === member.userId))
      .toEqual([expect.objectContaining({ targetId: member.userId, outcome: "succeeded" })]);
    expect(memberSelfEdit.data.capacity.version).toBe(1);
    expect(memberSelfEdit.data.capacity.isCustom).toBe(true);

    // Stale expectedVersion -> 409
    const verifyCapacity = await guardRejectedWrite(h.db, ["user_capacities"]);
    expect((await reqJson(h.app, admin.jar, `/api/v1/workspaces/${wsId}/capacities/${member.userId}`, {
      method: "PUT", body: { weeklyCapacityTasks: 5, weeklyCapacityHours: 25, defaultTaskHours: 4 },
    })).status).toBe(400);
    await verifyCapacity();
    const staleCap = await reqJson<{ error: { code: string } }>(
      h.app,
      admin.jar,
      `/api/v1/workspaces/${wsId}/capacities/${member.userId}`,
      {
        method: "PUT",
        body: {
          expectedVersion: 0,
          weeklyCapacityTasks: 8,
          weeklyCapacityHours: 32,
        },
      },
    );
    expect(staleCap.status).toBe(409);
    await verifyCapacity();

    // Workload shows member overloaded (3 open > 2 tasks, 12h > 10h -> 150%) and 1 unassigned
    const workload = await reqJson<WorkspaceWorkloadResponse>(
      h.app,
      admin.jar,
      `/api/v1/workspaces/${wsId}/workload?asOfDate=2026-12-08`,
    );
    expect(workload.status).toBe(200);
    expect(workload.data.totalOpenTasks).toBe(4);
    expect(workload.data.unassignedOpenTasks).toBe(1);
    expect(workload.data.overloadedMemberCount).toBe(1);
    const memberLoad = workload.data.members.find((m) => m.userId === member.userId)!;
    expect(memberLoad).toMatchObject({
      openTasks: 3,
      estimatedHours: 12,
      utilizationPct: 150,
      overloaded: true,
      capacityVersion: 1,
    });

    expect(workload.data.period).toBe("all");
    expect(workload.data.detail).toBeUndefined();

    // Exercise all 6 FastMCP portfolio/capacity tools
    const mcpSess = await initMcpSession(h, admin.userId);
    const mcpCreated = await callMcp(
      h.app,
      mcpSess.subject,
      mcpSess.sessionId,
      "tools/call",
      {
        name: "create_portfolio",
        arguments: {
          workspaceId: wsId,
          name: "MCP Portfolio",
          color: "green",
          projectIds: [prj.id],
        },
      },
    );
    expect(mcpCreated.status).toBe(200);
    const mcpPtf = unwrapMcpTextJson<PortfolioResponse>(mcpCreated.body).portfolio;
    expect(mcpPtf.name).toBe("MCP Portfolio");

    const mcpListed = await callMcp(
      h.app,
      mcpSess.subject,
      mcpSess.sessionId,
      "tools/call",
      {
        name: "list_portfolios",
        arguments: { workspaceId: wsId },
      },
    );
    expect(
      unwrapMcpTextJson<PortfolioListResponse>(mcpListed.body).portfolios,
    ).toHaveLength(1);

    const rejectedWrite = async (name: string, args: Record<string, unknown>) => {
      const verify = await guardRejectedWrite(h.db, portfolioTargets);
      const response = await callMcp(h.app, mcpSess.subject, mcpSess.sessionId, "tools/call",
        { name, arguments: { workspaceId: wsId, ...args } });
      const result = response.body.result as { isError: boolean; content: { text: string }[] };
      expect(result.isError, name).toBe(true);
      await verify();
      return result.content[0]!.text;
    };
    const projects = { portfolioId: mcpPtf.id, projectIds: [prj.id] };
    expect(await rejectedWrite("set_portfolio_projects", projects)).toContain("expectedVersion");
    const outdatedProjects = await rejectedWrite("set_portfolio_projects", {
      ...projects, expectedVersion: mcpPtf.version - 1,
    });
    expect(JSON.parse(outdatedProjects).error).toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
    const mcpSetProjects = await callMcp(
      h.app,
      mcpSess.subject,
      mcpSess.sessionId,
      "tools/call",
      {
        name: "set_portfolio_projects",
        arguments: {
          workspaceId: wsId,
          portfolioId: mcpPtf.id,
          expectedVersion: mcpPtf.version,
          projectIds: [prj.id],
        },
      },
    );
    expect(
      unwrapMcpTextJson<PortfolioResponse>(mcpSetProjects.body).portfolio.version,
    ).toBe(3);

    const mcpRollup = await callMcp(
      h.app,
      mcpSess.subject,
      mcpSess.sessionId,
      "tools/call",
      {
        name: "get_portfolio_rollup",
        arguments: {
          workspaceId: wsId,
          portfolioId: mcpPtf.id,
          asOfDate: "2026-12-08",
        },
      },
    );
    expect(
      unwrapMcpTextJson<PortfolioRollupResponse>(mcpRollup.body).totals.openTasks,
    ).toBe(4);

    const mcpWorkload = await callMcp(
      h.app,
      mcpSess.subject,
      mcpSess.sessionId,
      "tools/call",
      {
        name: "get_workspace_workload",
        arguments: {
          workspaceId: wsId,
          portfolioId: mcpPtf.id as PortfolioId,
          asOfDate: "2026-12-08",
        },
      },
    );
    expect(
      unwrapMcpTextJson<WorkspaceWorkloadResponse>(mcpWorkload.body)
        .overloadedMemberCount,
    ).toBe(1);

    const capArgs = { userId: member.userId, weeklyCapacityTasks: 5, weeklyCapacityHours: 25, defaultTaskHours: 4 };
    expect(JSON.parse(await rejectedWrite("upsert_user_capacity", capArgs)).error.status).toBe(400);
    const outdatedCap = await rejectedWrite("upsert_user_capacity", { ...capArgs, expectedVersion: 2 });
    expect(JSON.parse(outdatedCap).error).toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
    const mcpUpsertCap = await callMcp(
      h.app,
      mcpSess.subject,
      mcpSess.sessionId,
      "tools/call",
      {
        name: "upsert_user_capacity",
        arguments: {
          workspaceId: wsId,
          userId: member.userId,
          weeklyCapacityTasks: 5,
          weeklyCapacityHours: 25,
          defaultTaskHours: 4,
          expectedVersion: 1,
        },
      },
    );
    expect(
      unwrapMcpTextJson<UserCapacityResponse>(mcpUpsertCap.body).capacity
        .version,
    ).toBe(2);

    // Read-only MCP token cannot invoke create_portfolio (INSUFFICIENT_SCOPE -> 403)
    const roHarness = await createHarness({
      mcpScopes: [MCP_REQUIRED_WHOAMI_SCOPE, MCP_READ_SCOPE],
    });
    const roAdmin = await bootstrapAndSignUp(
      roHarness,
      "ro-admin@example.com",
      "RO Admin",
      true,
    );
    const roSess = await initMcpSession(roHarness, roAdmin.userId);
    const roRes = await callMcp(
      roHarness.app,
      roSess.subject,
      roSess.sessionId,
      "tools/call",
      {
        name: "create_portfolio",
        arguments: { workspaceId: wsId, name: "Denied RO" },
      },
    );
    expect(roRes.status).toBe(403);

    // Concurrent first-time capacity inserts must cleanly yield 200 + 409 without 500 PG 25P02 aborts
    const viewerCapReq1 = reqJson<UserCapacityResponse | { error: { code: string; details?: { currentVersion?: number } } }>(
      h.app,
      admin.jar,
      `/api/v1/workspaces/${wsId}/capacities/${viewer.userId}`,
      {
        method: "PUT",
        body: { expectedVersion: 0, weeklyCapacityTasks: 6, weeklyCapacityHours: 24 },
      },
    );
    const viewerCapReq2 = reqJson<UserCapacityResponse | { error: { code: string; details?: { currentVersion?: number } } }>(
      h.app,
      admin.jar,
      `/api/v1/workspaces/${wsId}/capacities/${viewer.userId}`,
      {
        method: "PUT",
        body: { expectedVersion: 0, weeklyCapacityTasks: 7, weeklyCapacityHours: 28 },
      },
    );
    const [r1, r2] = await Promise.all([viewerCapReq1, viewerCapReq2]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
  });
  it("isolates personal lists and rejects stale revisions across browsers", async () => {
    const h = await createHarness();
    const admin = await bootstrapAndSignUp(h, "sync@example.com", "Admin", true);
    const member = await bootstrapAndSignUp(h, "second@example.com", "Member");
    const workspace = async (name: string) => (await reqJson<CreateWorkspaceResponse>(
      h.app, admin.jar, "/api/v1/workspaces", { method: "POST", body: { name, slug: name } },
    )).data.workspace.id;
    const first = await workspace("studio");
    const second = await workspace("team");
    await addWorkspaceMember(h, first, member.userId, "member");
    const url = (id = first) => "/api/v1/workspaces/" + id + "/me/personal-lists";
    const write = (revision: number, items: string[], jar = admin.jar) =>
      reqJson(h.app, jar, url(), { method: "PUT", body: { userId: admin.userId, kind: "home", items, revision } });
    const read = (jar = admin.jar, id = first) => reqJson<{ lists: unknown[] }>(h.app, jar, url(id));
    expect((await write(0, ["tasks"], member.jar)).status).toBe(400);
    expect((await write(0, ["tasks", "tasks"])).status).toBe(400);
    expect((await write(0, ["tasks"])).status).toBe(200);
    const verifyList = await guardRejectedWrite(h.db, ["personal_lists"]);
    expect((await reqJson(h.app, admin.jar, url(), {
      method: "PUT", body: { userId: admin.userId, kind: "home", items: ["saved"] },
    })).status).toBe(400);
    await verifyList();
    expect((await write(0, ["saved"])).status).toBe(409);
    await verifyList();
    expect((await write(1, ["projects"])).status).toBe(200);
    const verifyClear = await guardRejectedWrite(h.db, ["personal_lists"]);
    expect((await write(1, [])).status).toBe(409);
    await verifyClear();
    expect((await read()).data.lists).toEqual([{ kind: "home", revision: 2, items: ["projects"] }]);
    expect((await read(member.jar)).data.lists).toEqual([]);
    expect((await read(admin.jar, second)).data.lists).toEqual([]);
    expect((await read(member.jar, second)).status).toBe(404);
    expect((await write(2, [])).status).toBe(200);
    expect((await read()).data.lists).toEqual([{ kind: "home", revision: 3, items: [] }]);
  });

  it("deduplicates detail hits, checks current read rights and excludes deleted comments", async () => {
    let revoke = false;
    const h = await createHarness({
      accessKitMode: "dual",
      extraDeniesForWorkspace: () => revoke ? [{
        id: "deny_detail_source", principalKinds: ["human"], roles: [],
        action: "read", subjectType: "task",
        conditions: [{ field: "visibility", op: "eq", value: "private" }],
      }] : [],
    });
    const admin = await bootstrapAndSignUp(h, "detail@example.com", "Admin", true);
    const member = await bootstrapAndSignUp(h, "guest@example.com", "Member");
    const ws = (await reqJson<CreateWorkspaceResponse>(h.app, admin.jar, "/api/v1/workspaces",
      { method: "POST", body: { name: "Details", slug: "details" } })).data.workspace.id;
    await addWorkspaceMember(h, ws, member.userId, "member");
    const project = (await reqJson<ProjectResponse>(h.app, admin.jar, "/api/v1/workspaces/" + ws + "/projects",
      { method: "POST", body: { name: "Private", visibility: "private" } })).data.project;
    const base = "/api/v1/projects/" + project.id;
    const field = (await reqJson<{ field: { id: string; options: { id: string }[] } }>(h.app, admin.jar,
      base + "/custom-fields", { method: "POST", body: { name: "Tag", fieldType: "single_select",
        options: [{ label: "Orchid", color: "red" }] } })).data.field;
    const task = (await reqJson<TaskResponse>(h.app, admin.jar, base + "/tasks",
      { method: "POST", body: { title: "Proposal", customFields: { [field.id]: field.options[0]!.id } } })).data.task;
    for (const body of ["Needle in a haystack", "Another Needle"]) {
      const comment = await reqJson(h.app, admin.jar, "/api/v1/tasks/" + task.id + "/comments", { method: "POST", body: { body } });
      expect(comment.status).toBe(201);
    }
    const hits = async (term: string, jar = admin.jar) => (await reqJson<{ items: unknown[] }>(h.app, jar,
      "/api/v1/workspaces/" + ws + "/search?q=" + term)).data.items;
    expect(await hits("needle")).toMatchObject([{ id: task.id, detailMatch: { kind: "comment" }, snippet: expect.stringContaining("Needle") }]);
    expect(await hits("orchid")).toMatchObject([{ id: task.id, detailMatch: { kind: "field", id: field.id } }]);
    expect(await hits("needle", member.jar)).toEqual([]);
    revoke = true;
    expect(await hits("needle")).toEqual([]);
    expect(await hits("orchid")).toEqual([]);
    revoke = false;
    await h.db.kysely.updateTable("task_comments").set({ deleted_at: new Date().toISOString() })
      .where("task_id", "=", task.id).execute();
    expect(await hits("needle")).toEqual([]);
  });

  it("allocates estimates separately from deadlines and preserves explicit zero across weeks", async () => {
    const h = await createHarness();
    const admin = await bootstrapAndSignUp(h, "effort@example.com", "Planner", true);
    const ws = (await reqJson<CreateWorkspaceResponse>(h.app, admin.jar, "/api/v1/workspaces",
      { method: "POST", body: { name: "Planning", slug: "planning" } })).data.workspace;
    const root = "/api/v1/workspaces/" + ws.id;
    const project = async (name: string) => (await reqJson<ProjectResponse>(h.app, admin.jar, root + "/projects",
      { method: "POST", body: { name, visibility: "workspace" } })).data.project;
    const source = await project("Source");
    const other = await project("Extra");
    const add = (title: string, estimateHours?: number, startOn?: string, dueOn = "2026-12-21") =>
      reqJson<TaskResponse>(h.app, admin.jar, "/api/v1/projects/" + source.id + "/tasks",
        { method: "POST", body: { title, assigneeId: admin.userId, startOn, dueOn, estimateHours } });
    const load = async (period: string) => (await reqJson<WorkspaceWorkloadResponse>(h.app, admin.jar,
      root + "/workload?asOfDate=2026-12-14&detailUserId=" + admin.userId + "&" + period)).data;
    expect((await add("Invalid", -1)).status).toBe(400);
    const task = (await add("Cross week", 12, "2026-12-14")).data.task;
    expect(task.estimateHours).toBe(12);
    expect((await reqJson(h.app, admin.jar, "/api/v1/tasks/" + task.id + "/placements",
      { method: "POST", body: { action: "add", projectId: other.id, expectedVersion: task.version } })).status).toBe(200);
    expect((await load("period=this_week")).members[0]).toMatchObject({ openTasks: 0, estimatedHours: 0 });
    expect((await load("period=next_week")).members[0]).toMatchObject({ openTasks: 1, estimatedHours: 12 });
    const week = await load("period=this_week&allocation=workdays");
    expect(week.members[0]).toMatchObject({ openTasks: 0, estimatedHours: 10, defaultEstimateCount: 0 });
    expect(week.detail?.tasks).toMatchObject([{ id: task.id, allocatedHours: 10 }]);
    const next = await load("period=next_week&allocation=workdays");
    expect(next.members[0]).toMatchObject({ openTasks: 1, estimatedHours: 2 });
    await add("Zero", 0);
    await add("Standard");
    await add("No start", 2);
    await add("Weekend", 3, "2026-12-19", "2026-12-20");
    expect((await load("period=next_week&allocation=workdays")).members[0])
      .toMatchObject({ openTasks: 5, estimatedHours: 11, defaultEstimateCount: 1 });
    expect((await load("")).members[0]).toMatchObject({ openTasks: 5, estimatedHours: 21 });
  });

  it("rolls back the entire membership transfer if the last portfolio has a stale version",async () => {
    const h = await createHarness();
    const admin = await bootstrapAndSignUp(h,"admin@example.com","Planner",true);
    const ws = (await reqJson<CreateWorkspaceResponse>(h.app,admin.jar,"/api/v1/workspaces",
      {method:"POST",body:{name:"Team",slug:"team"}})).data.workspace;
    const root = "/api/v1/workspaces/"+ws.id;
    const project = (await reqJson<ProjectResponse>(h.app,admin.jar,root+"/projects",
      {method:"POST",body:{name:"Project",visibility:"workspace"}})).data.project;
    const create = async (name:string) => (await reqJson<PortfolioResponse>(h.app,admin.jar,root+"/portfolios",
      {method:"POST",body:{name,projectIds:[]}})).data.portfolio;
    const portfolios = [await create("First"),await create("Second")].sort((a,b)=>a.id<b.id ? -1 : 1);
    const send = (stale:boolean)=>reqJson(h.app,admin.jar,root+"/portfolio-memberships",{method:"PUT",body:{
      changes:portfolios.map((p,i)=>({portfolioId:p.id,projectIds:[project.id],expectedVersion:p.version+(stale ? i : 0)}))
    }});
    const state = async () => (await reqJson<PortfolioListResponse>(h.app,admin.jar,root+"/portfolios")).data.portfolios;
    const before = await state();
    const verifyMemberships = await guardRejectedWrite(h.db, portfolioTargets);
    expect((await reqJson(h.app, admin.jar, root + "/portfolio-memberships", {
      method: "PUT", body: { changes: portfolios.map((p, i) => ({
        portfolioId: p.id, projectIds: [project.id], expectedVersion: i === 1 ? undefined : p.version,
      })) },
    })).status).toBe(400);
    await verifyMemberships();
    const invalid = await reqJson(h.app, admin.jar, root + "/portfolio-memberships", {
      method: "PUT", body: { changes: portfolios.map((p, i) => ({
        portfolioId: p.id, projectIds: [project.id], expectedVersion: p.version,
        ...(i === 1 ? { projectId: project.id } : {}),
      })) },
    });
    expect(invalid.status).toBe(400);
    await verifyMemberships();
    expect(await state()).toEqual(before);
    expect((await send(true)).status).toBe(409);
    await verifyMemberships();
    expect(await state()).toEqual(before);
    expect((await send(false)).status).toBe(200);
    expect((await state()).map(p=>p.projectIds)).toEqual([[project.id],[project.id]]);
  });

  it("cannot commit both a project deletion and a pending proposal for it",async () => {
    const h = await createHarness();
    const admin = await bootstrapAndSignUp(h,"admin@example.com","Admin",true);
    const reviewer = await bootstrapAndSignUp(h,"review@example.com","Review");
    const approver = await bootstrapAndSignUp(h,"decision@example.com","Decision");
    const ws = (await reqJson<CreateWorkspaceResponse>(h.app,admin.jar,"/api/v1/workspaces",
      {method:"POST",body:{name:"Team",slug:"team"}})).data.workspace;
    for (const person of [reviewer,approver]) await addWorkspaceMember(h,ws.id,person.userId,"member");
    const root = "/api/v1/workspaces/"+ws.id;
    const project = (await reqJson<ProjectResponse>(h.app,admin.jar,root+"/projects",
      {method:"POST",body:{name:"Source",visibility:"workspace"}})).data.project;
    const pf = (await reqJson<PortfolioResponse>(h.app,admin.jar,root+"/portfolios",
      {method:"POST",body:{name:"Planning",projectIds:[project.id]}})).data.portfolio;
    const url = root+"/portfolios/"+pf.id+"/investments/2024-Q1";
    let id = 0;
    const plan = newInvestmentPlan(admin.userId,()=>String(++id));
    plan.readers = [reviewer.userId,approver.userId];
    plan.recommended = "2";
    plan.rationale = "Proposal";
    plan.items.push({id:"core",name:"Core",fixed:true,cost:4000,days:[],benefit:"",proposer:"",projectId:project.id});
    expect((await reqJson(h.app,admin.jar,url,{method:"PUT",body:{plan,revision:0}})).status).toBe(200);
    const [submit,remove] = await Promise.all([
      reqJson(h.app,admin.jar,url+"/workflow",{method:"PUT",body:{action:"submit",version:0,revision:1,
        reviewer:reviewer.userId,approver:approver.userId}}),
      reqJson(h.app,admin.jar,"/api/v1/projects/"+project.id+"?expectedVersion="+project.version,{method:"DELETE"}),
    ]);
    expect([submit.status,remove.status]).toEqual(submit.status === 200 ? [200,409] : [404,200]);
  });

  it("keeps old submissions private across ownership changes and recovers deleted sources", async () => {
    const h = await createHarness();
    const admin = await bootstrapAndSignUp(h,"admin@example.com","Admin",true);
    const reviewer = await bootstrapAndSignUp(h,"review@example.com","Review");
    const approver = await bootstrapAndSignUp(h,"decision@example.com","Decision");
    const next = await bootstrapAndSignUp(h,"owner@example.com","New owner");
    const ws = (await reqJson<CreateWorkspaceResponse>(h.app,admin.jar,"/api/v1/workspaces",
      {method:"POST",body:{name:"Team",slug:"team"}})).data.workspace;
    for (const person of [reviewer,approver,next]) await addWorkspaceMember(h,ws.id,person.userId,"member");
    const root = "/api/v1/workspaces/"+ws.id;
    const project = (await reqJson<ProjectResponse>(h.app,admin.jar,root+"/projects",
      {method:"POST",body:{name:"Source",visibility:"workspace"}})).data.project;
    const pf = (await reqJson<PortfolioResponse>(h.app,admin.jar,root+"/portfolios",
      {method:"POST",body:{name:"Planning",projectIds:[project.id]}})).data.portfolio;
    const path = root+"/portfolios/"+pf.id;
    const url = path+"/investments/2024-Q1";
    const workflow = url+"/workflow";
    const recovery = path+"/investment-recovery";
    let id = 0;
    const plan = newInvestmentPlan(admin.userId,()=>String(++id));
    plan.readers = [reviewer.userId,approver.userId];
    plan.recommended = "2";
    plan.rationale = "Original confidential text";
    plan.items.push({id:"core",name:"Core",fixed:true,cost:4000,days:[],benefit:"",proposer:"",projectId:project.id});
    const put = (jar:CookieJar,path:string,body:unknown) =>
      reqJson<InvestmentWorkflowResponse>(h.app,jar,path,{method:"PUT",body});
    const submit = (jar: CookieJar, version: number | undefined, revision: number | undefined) => put(jar, workflow,
      {action:"submit",revision,version,reviewer:reviewer.userId,approver:approver.userId});
    const remove = () => reqJson(h.app,admin.jar,"/api/v1/projects/"+project.id+"?expectedVersion="+project.version,{method:"DELETE"});
    expect((await put(admin.jar,url,{plan,revision:0})).status).toBe(200);
    const verifyProposal = await guardRejectedWrite(h.db, portfolioTargets);
    expect((await put(admin.jar, url, { plan })).status).toBe(400);
    await verifyProposal();
    expect((await put(admin.jar, url, { plan: { ...plan, rationale: "Stale" }, revision: 0 })).status).toBe(409);
    await verifyProposal();
    expect((await submit(admin.jar, undefined, 1)).status).toBe(400);
    await verifyProposal();
    expect((await submit(admin.jar, 0, undefined)).status).toBe(400);
    await verifyProposal();
    expect((await submit(admin.jar,0,1)).status).toBe(200);
    expect((await remove()).status).toBe(409);
    expect((await put(reviewer.jar,workflow,{action:"return",revision:1,version:1,reason:"Private feedback"})).status).toBe(200);
    plan.owner = next.userId;
    plan.rationale = "New proposal";
    expect((await put(admin.jar,url,{plan,revision:1})).status).toBe(200);
    const handoff = await reqJson<InvestmentWorkflowResponse>(h.app,next.jar,workflow);
    expect(handoff.data).toMatchObject({handoffVersion:2,flow:null,proposal:null});
    expect((await reqJson(h.app,next.jar,url+"?revision=1")).status).toBe(404);
    const verifyHandoff = await guardRejectedWrite(h.db, portfolioTargets);
    expect((await submit(next.jar,0,2)).status).toBe(409);
    await verifyHandoff();
    const resubmitted = await submit(next.jar,2,2);
    expect(resubmitted.data.flow?.history.map(h=>h.action)).toEqual(["submit"]);
    expect(resubmitted.data.previous).toBeUndefined();
    expect((await reqJson<InvestmentWorkflowResponse>(h.app,admin.jar,workflow)).data.flow?.history).toHaveLength(3);
    expect((await put(reviewer.jar,workflow,{action:"review",version:3,revision:2})).status).toBe(200);
    plan.items[0]!.projectId = null;
    expect((await put(next.jar,url,{plan,revision:2})).status).toBe(200);
    expect((await remove()).status).toBe(409); // the frozen proposal still uses this project
    const withdraw = {action:"withdraw",quarter:"2024-Q1",version:4};
    const verifyActivePlan = await guardRejectedWrite(h.db, portfolioTargets);
    expect((await put(admin.jar,recovery,withdraw)).status).toBe(409);
    await verifyActivePlan();
    // Simulate a project deleted before the lifecycle guard was introduced.
    await h.db.kysely.updateTable("projects").set({deleted_at:h.clock.now().toISOString()}).where("id","=",project.id).execute();
    expect((await reqJson(h.app,next.jar,recovery)).status).toBe(404);
    const verifyDeniedInvestmentRecoveryPut = await guardRejectedWrite(h.db, portfolioTargets, {
      workspace_id: ws.id, event_type: "investment.recovery.denied", channel: "web",
      actor_user_id: next.userId, target_id: ws.id, reason_code: "FORBIDDEN",
    }, "investment.recovery");
    expect((await put(next.jar,recovery,withdraw)).status).toBe(404);
    await verifyDeniedInvestmentRecoveryPut();
    expect((await reqJson(h.app,admin.jar,recovery)).data).toEqual({
      contractVersion:expect.anything(),pending:[{quarter:"2024-Q1",version:4}]});
    const verifyRecovery = await guardRejectedWrite(h.db, portfolioTargets);
    expect((await put(admin.jar, recovery, { action: withdraw.action, quarter: withdraw.quarter })).status).toBe(400);
    await verifyRecovery();
    expect((await put(admin.jar,recovery,{...withdraw,version:3})).status).toBe(409);
    await verifyRecovery();
    expect((await put(admin.jar,recovery,withdraw)).status).toBe(200);
    const verifyRepeatWithdrawal = await guardRejectedWrite(h.db, portfolioTargets);
    expect((await put(admin.jar,recovery,withdraw)).status).toBe(409);
    await verifyRepeatWithdrawal();
    expect((await reqJson(h.app,admin.jar,path,{method:"PATCH",body:{archived:true,expectedVersion:pf.version}})).status).toBe(200);
  });

  it("preserves the original dates across decisions, enforces version checks and records dated outcomes",async()=>{
    const h = await createHarness();
    const admin = await bootstrapAndSignUp(h, "admin@example.com", "Planner", true);
    const reviewer = await bootstrapAndSignUp(h, "review@example.com", "Review");
    const approver = await bootstrapAndSignUp(h, "decision@example.com", "Decision");
    const ws = (await reqJson<CreateWorkspaceResponse>(h.app, admin.jar, "/api/v1/workspaces",
      { method: "POST", body: { name: "Team", slug: "team" } })).data.workspace;
    for (const u of [reviewer,approver]) await addWorkspaceMember(h,ws.id,u.userId,"member");
    const root = "/api/v1/workspaces/" + ws.id;
    const pf = (await reqJson<PortfolioResponse>(h.app, admin.jar, root + "/portfolios",
      { method: "POST", body: { name: "Planning", projectIds: [] } })).data.portfolio;
    const url = root + "/portfolios/" + pf.id + "/investments/2024-Q1";
    let id = 0;
    const plan = newInvestmentPlan(admin.userId, () => String(++id));
    const readers = [reviewer.userId,approver.userId];
    plan.readers = readers;
    plan.recommended = "2";
    plan.rationale = "Impact";
    for (const key of ["core","next"]) plan.items.push({ id: key, name: key, cost: 2500000, days: [],
      fixed: true, proposer: "Planner", benefit: "growth", projectId: null });
    const save = (revision: number) => reqJson<InvestmentResponse>(h.app,admin.jar,url,
      { method: "PUT", body: { revision,plan } });
    const queue = (jar: CookieJar) => reqJson<InvestmentQueueResponse>(h.app,jar,root + "/investment-queue");
    const run = (jar: CookieJar,version: number,action: string,fields = {}) =>
      reqJson<InvestmentWorkflowResponse>(h.app,jar,url + "/workflow",
        { method: "PUT",body: { action,version,revision: 1,...fields } });
    const actors = { reviewer: reviewer.userId, approver: approver.userId };
    const project = (await reqJson<ProjectResponse>(h.app,admin.jar,root+"/projects",
      {method:"POST",body:{name:"One project",visibility:"workspace"}})).data.project;
    for (const item of plan.items) item.projectId=project.id;
    plan.items[1]!.sharedKey="core";
    expect((await save(0)).status).toBe(400);
    plan.items[1]!.sharedKey="second";
    const saved = await save(0);
    expect(saved.status).toBe(200);
    expect(saved.data.snapshot?.results.find(r=>r.id==="2")?.cost).toBe(5000000);
    expect((await run(admin.jar,0,"submit",actors)).status).toBe(200);
    expect((await run(reviewer.jar,1,"review")).status).toBe(200);
    expect((await run(approver.jar,2,"approve",{scenario:"2",reason:"Yes"})).status).toBe(200);
    const schedule = {item:"core",start:"2024-01-01",end:"2024-03-15",milestone:"Alpha",milestoneOn:"2024-03-14",
      reached:true,dependsOn:null,forecast:null,goal:"",unit:"",target:null,actual:null};
    expect((await run(admin.jar,3,"schedule",{schedule})).status).toBe(200);
    const request = {schedule:{...schedule,end:"2024-04-03",milestone:"Launch",milestoneOn:"2024-04-01"},reason:"Dependency"};
    expect((await run(admin.jar,4,"schedule",request)).status).toBe(409);
    const pending = await run(admin.jar,4,"requestChange",request);
    expect(pending.data.flow?.schedules[0]?.end).toBe(schedule.end);
    expect((await queue(approver.jar)).data.items[0]?.type).toBe("requestChange");
    const decision = {item:"core",reason:"Checked"};
    expect((await run(admin.jar,5,"acceptChange",decision)).status).toBe(404);
    expect((await run(reviewer.jar,5,"rejectChange",decision)).status).toBe(404);
    expect((await reqJson(h.app,admin.jar,root+"/portfolios/"+pf.id,
      {method:"PATCH",body:{expectedVersion:1,archived:true}})).status).toBe(409);
    const observation = {schedule:{...schedule,goal:"Days",unit:"d",target:5,actual:6},baseline:10,direction:"decrease",owner:admin.userId,date:"2024-03-07"};
    expect((await run(admin.jar,5,"measure",{...observation,direction:"increase"})).status).toBe(400);
    expect((await run(admin.jar,5,"measure",{...observation,date:"2099-01-01"})).status).toBe(400);
    expect((await run(admin.jar,5,"measure",observation)).data.flow?.measurements?.[0]?.actual).toBe(6);
    expect((await run(approver.jar,5,"acceptChange",decision)).status).toBe(409);
    const approved = (await run(approver.jar,6,"acceptChange",decision)).data.flow!.schedules[0]!;
    expect(approved).toMatchObject({end:request.schedule.end,reached:false,milestone:"Launch",actual:6});
    expect((await queue(approver.jar)).data.items).toEqual([]);
    expect((await run(admin.jar,7,"measure",{...observation,schedule:approved,date:"2024-03-06"})).status).toBe(400);
    expect((await run(admin.jar,7,"schedule",{schedule:{...request.schedule,actual:3}})).status).toBe(409);
    expect((await run(admin.jar,7,"requestChange",{schedule,reason:"Try again"})).status).toBe(200);
    expect((await run(approver.jar,8,"rejectChange",decision)).status).toBe(200);
    const overview = root+"/portfolio-outlook?ids="+pf.id+"&from=2024-Q1&to=2024-Q2";
    const rows = (await reqJson<import("@prood/contracts").PortfolioOutlook>(h.app,admin.jar,overview)).data.rows;
    expect(rows[0]).toMatchObject({stage:"approved",original:{end:schedule.end},current:{end:"2024-04-03"}});
    expect(aggregateInvestmentCosts(rows).cost.total).toBe(5000000n);
    const q2 = overview.replace("2024-Q1","2024-Q2");
    const fetchRows = async (mode:string)=>(await reqJson<import("@prood/contracts").PortfolioOutlook>(h.app,admin.jar,q2+"&mode="+mode)).data.rows;
    expect(await fetchRows("investment")).toEqual([]);
    const carry = await fetchRows("execution");
    expect(carry).toMatchObject([{quarter:"2024-Q1",outsideBudget:true,item:"core"}]);
    expect(aggregateInvestmentCosts(carry).cost.total).toBeNull();
    const settings = {...observation,owner:reviewer.userId,schedule:approved};
    const retargeted = await run(admin.jar,9,"goalSave",settings);
    expect(retargeted.data.flow?.measurements).toHaveLength(1);
    expect(retargeted.data.flow?.goals?.[0]?.owner).toBe(reviewer.userId);
    const altered = {...settings,schedule:{...approved,actual:4}};
    expect((await run(admin.jar,10,"goalSave",altered)).status).toBe(409);
    expect((await run(admin.jar,10,"measure",altered)).status).toBe(400);
    expect((await run(admin.jar,10,"correctMeasurement",altered)).status).toBe(400);
    const corrected = await run(admin.jar,10,"correctMeasurement",{...altered,reason:"Typo"});
    expect(corrected.data.flow?.measurements).toMatchObject([{actual:6},{actual:4,correctionReason:"Typo",owner:admin.userId}]);
    expect((await run(admin.jar,11,"rules",{milestoneDays:1,lateDays:null})).status).toBe(200);
    expect((await queue(admin.jar)).data.items[0]?.type).toBe("milestone");
    const completed = {...altered.schedule,reached:true};
    expect((await run(admin.jar,12,"schedule",{schedule:completed})).status).toBe(200);
    const shift = {...completed,milestoneOn:"2024-04-02"};
    expect((await run(admin.jar,13,"requestChange",{schedule:shift,reason:"Shift"})).status).toBe(200);
    expect((await run(approver.jar,14,"acceptChange",decision)).data.flow?.schedules[0]?.reached).toBe(true);
    expect(rows[0]?.requested).toBeUndefined();
    expect((await reqJson(h.app,admin.jar,overview.replace("2024-Q2","2027-Q1"))).status).toBe(400);

    // Core already has a date change. The second item keeps its dates and forecast.
    const changedItems = async ()=>
      (await reqJson<InvestmentResponse>(h.app,admin.jar,url)).data.review?.decision?.changedItems;
    const next = {...schedule,item:"next",reached:false,forecast:2500000};
    expect((await run(admin.jar,15,"schedule",{schedule:next})).status).toBe(200);
    expect(await changedItems()).toBe(1);
    let version = 16;
    for (const [target,before,after] of [
      [{...next,dependsOn:"core"},1,2],
      [next,2,1],
      [{...next,milestone:"Beta"},1,2],
      [next,2,1],
    ] as const) {
      expect((await run(admin.jar,version++,"requestChange",{schedule:target,reason:"Adjust plan"})).status).toBe(200);
      expect(await changedItems()).toBe(before);
      expect((await run(approver.jar,version++,"acceptChange",{...decision,item:"next"})).status).toBe(200);
      expect(await changedItems()).toBe(after);
    }
  });

  it("pins weekly sources, expires earlier audiences and rechecks all project grants",async()=>{
    const h = await createHarness();
    const admin = await bootstrapAndSignUp(h, "admin@example.com", "Planner", true);
    const reviewer = await bootstrapAndSignUp(h, "review@example.com", "Review");
    const approver = await bootstrapAndSignUp(h, "decision@example.com", "Decision");
    const ws = (await reqJson<CreateWorkspaceResponse>(h.app, admin.jar, "/api/v1/workspaces",
      { method: "POST", body: { name: "Team", slug: "team" } })).data.workspace;
    for (const u of [reviewer,approver]) await addWorkspaceMember(h,ws.id,u.userId,"member");
    const root = "/api/v1/workspaces/" + ws.id;
    const create = async (name:string)=>(await reqJson<ProjectResponse>(h.app,admin.jar,root+"/projects",
      {method:"POST",body:{name,visibility:"workspace"}})).data.project;
    const a = await create("Public"), b = await create("Missing");
    const pf = (await reqJson<PortfolioResponse>(h.app,admin.jar,root+"/portfolios",
      {method:"POST",body:{name:"Planning",projectIds:[a.id,b.id]}})).data.portfolio;
    const url = root+"/portfolios/"+pf.id+"/briefings";
    const read = async (jar:CookieJar)=>(await reqJson<import("@prood/contracts").BriefingResponse>(h.app,jar,url)).data;
    const {week} = await read(admin.jar);
    const report = (revision:number,progress:string,health:string)=>reqJson(h.app,admin.jar,"/api/v1/projects/"+a.id+"/planning",
      {method:"PUT",body:{revision,action:"publish",progress,health,concerns:"",next:""}});
    const clock = h.clock.now;
    h.clock.now = ()=>new Date(clock().getTime()-7*86400000);
    expect((await report(0,"Earlier","on_track")).status).toBe(200);
    h.clock.now = clock;
    expect((await report(1,"Current","at_risk")).status).toBe(200);
    const body = {week,revision:0,readers:[reviewer.userId],projects:[a.id,b.id],
      notes:{changes:"Launch",concerns:"",decisions:"Check budget"},owner:admin.userId,due:"2027-01-01"};
    const send = (fields={})=>reqJson<import("@prood/contracts").BriefingResponse>(h.app,admin.jar,url,
      {method:"PUT",body:{...body,mode:"content",...fields}});
    const initialPins = (await send({ action: "preview" })).data.preview!.pins;
    const verifyBriefing = await guardRejectedWrite(h.db, portfolioTargets);
    expect((await send({ action: "publish", pins: initialPins, revision: undefined })).status).toBe(400);
    await verifyBriefing();
    const publish = async (fields={})=>{
      const preview = await send({action:"preview",...fields});
      if (preview.status!==200) return preview;
      return send({action:"publish",pins:preview.data.preview!.pins,...fields});
    };
    expect(week).toBe("2026-12-06");
    expect((await send({action:"publish"})).status).toBe(409);
    await verifyBriefing();
    expect((await publish({due:null})).status).toBe(400);
    await verifyBriefing();
    expect((await publish()).status).toBe(200);
    const verifyRepeatPublish = await guardRejectedWrite(h.db, portfolioTargets);
    expect((await send({ action: "publish", pins: initialPins })).status).toBe(409);
    await verifyRepeatPublish();
    const preview = (await send({action:"preview",revision:1})).data.preview!;
    expect(preview.report.sources[0]?.progress).toBe("Current");
    expect((await report(2,"Later","on_track")).status).toBe(200);
    expect((await read(approver.jar)).reports).toEqual([]);
    const visible = (await read(reviewer.jar)).reports[0]!;
    expect(visible.sources[0]).toMatchObject({progress:"Current",health:"at_risk",prior:"on_track"});
    expect(visible.sources[1]?.health).toBeNull();
    expect((await send({revision:1,action:"publish",pins:preview.pins})).status).toBe(409);
    expect((await publish({mode:"audience",revision:1,readers:[approver.userId]})).status).toBe(200);
    expect((await read(approver.jar)).reports[0]?.sources[0]?.progress).toBe("Current");
    expect((await publish({revision:2,readers:[approver.userId]})).status).toBe(200);
    expect((await read(reviewer.jar)).reports).toEqual([]);
    expect((await read(approver.jar)).reports[0]?.sources[0]?.progress).toBe("Later");
    await h.db.kysely.updateTable("projects").set({visibility:"private"}).where("id","=",b.id).execute();
    expect((await read(approver.jar)).reports).toEqual([]);
    for (const action of ["preview", "publish"]) {
      const verifyDeniedBriefingsPut = await guardRejectedWrite(h.db, portfolioTargets, {
        workspace_id: ws.id, event_type: "portfolio.briefing.publish.denied", channel: "web",
        actor_user_id: admin.userId, target_id: ws.id, reason_code: "FORBIDDEN",
      }, "portfolio.briefing.publish");
      expect((await send({ action, revision: 3, pins: initialPins })).status).toBe(404);
      await verifyDeniedBriefingsPut();
    }
    const membership = (expectedVersion:number,projectIds:string[])=>reqJson(h.app,admin.jar,
      root+"/portfolios/"+pf.id+"/projects",{method:"PUT",body:{expectedVersion,projectIds}});
    expect((await membership(pf.version,[a.id])).status).toBe(200);
    const hidden = await read(admin.jar);
    expect(hidden.reports).toEqual([]);
    expect(hidden.own).toEqual([{week,revision:3,state:"hidden"}]);
    expect((await read(approver.jar)).own).toEqual([]);
    expect((await publish({revision:hidden.own[0]!.revision,projects:[a.id]})).status).toBe(200);
    expect((await read(reviewer.jar)).reports[0]?.sources).toHaveLength(1);
    expect((await membership(pf.version+1,[b.id])).status).toBe(200);
    expect((await send({action:"withdraw",revision:4})).status).toBe(200);
    expect((await membership(pf.version+2,[a.id,b.id])).status).toBe(200);
    expect((await read(reviewer.jar)).reports).toEqual([]);
    expect((await read(admin.jar)).own).toEqual([{week,revision:5,state:"withdrawn"}]);
    expect((await publish({revision:5,projects:[a.id]})).status).toBe(200);
    expect((await reqJson(h.app,admin.jar,root+"/portfolios/"+pf.id+"?expectedVersion="+(pf.version+3),{method:"DELETE"})).status).toBe(409);
  });

  it("freezes approvals, rechecks readers and serializes adoption and private project conversion", async () => {
    const h = await createHarness();
    const admin = await bootstrapAndSignUp(h, "admin@example.com", "Planner", true);
    const reviewer = await bootstrapAndSignUp(h, "review@example.com", "Review");
    const approver = await bootstrapAndSignUp(h, "decision@example.com", "Decision");
    const ws = (await reqJson<CreateWorkspaceResponse>(h.app, admin.jar, "/api/v1/workspaces",
      { method: "POST", body: { name: "Team", slug: "team" } })).data.workspace;
    for (const u of [reviewer,approver]) await addWorkspaceMember(h,ws.id,u.userId,"member");
    const root = "/api/v1/workspaces/" + ws.id;
    const pf = (await reqJson<PortfolioResponse>(h.app, admin.jar, root + "/portfolios",
      { method: "POST", body: { name: "Planning", projectIds: [] } })).data.portfolio;
    const url = root + "/portfolios/" + pf.id + "/investments/2024-Q1";
    let id = 0;
    const plan = newInvestmentPlan(admin.userId, () => String(++id));
    const readers = [reviewer.userId,approver.userId];
    plan.readers = readers;
    plan.recommended = "2";
    plan.rationale = "Impact";
    for (const key of ["core","next"]) plan.items.push({ id: key, name: key, cost: 2500000, days: [],
      fixed: true, proposer: "Planner", benefit: "growth", projectId: null });
    const save = (revision: number) => reqJson<InvestmentResponse>(h.app,admin.jar,url,
      { method: "PUT", body: { revision,plan } });
    const queue = (jar: CookieJar) => reqJson<InvestmentQueueResponse>(h.app,jar,root + "/investment-queue");
    const run = (jar: CookieJar,version: number,action: string,fields = {}) =>
      reqJson<InvestmentWorkflowResponse>(h.app,jar,url + "/workflow",
        { method: "PUT",body: { action,version,revision: 1,...fields } });
    const actors = { reviewer: reviewer.userId, approver: approver.userId };
    expect((await save(0)).status).toBe(200);
    expect((await run(admin.jar,0,"submit",{ ...actors,approver: admin.userId })).status).toBe(400);
    expect((await run(admin.jar,0,"submit",actors)).data.flow?.stage).toBe("review");
    expect((await queue(reviewer.jar)).data.items[0]?.type).toBe("review");
    const pfUrl = root + "/portfolios/" + pf.id;
    const archive = (expectedVersion: number,archived:boolean,jar=admin.jar,name?:string) =>
      reqJson<PortfolioResponse>(h.app,jar,pfUrl,{method:"PATCH",body:{expectedVersion,archived,name}});
    expect((await archive(1,true)).status).toBe(409);
    expect((await archive(1,true,reviewer.jar)).status).toBe(403);
    expect((await reqJson(h.app,admin.jar,pfUrl+"?expectedVersion="+pf.version,{method:"DELETE"})).status).toBe(409);
    const verifyDeniedWorkflowPut = await guardRejectedWrite(h.db, portfolioTargets, {
      workspace_id: ws.id, event_type: "investment.workflow.decide.denied", channel: "web",
      actor_user_id: admin.userId, target_id: ws.id, reason_code: "FORBIDDEN",
    }, "investment.workflow.decide");
    expect((await run(admin.jar,1,"review")).status).toBe(404);
    await verifyDeniedWorkflowPut();
    expect((await run(reviewer.jar,1,"return",{reason:"Clarify"})).data.flow?.stage).toBe("returned");
    expect((await queue(admin.jar)).data.items[0]?.type).toBe("returned");
    expect((await run(admin.jar,2,"submit",actors)).status).toBe(200);
    expect((await run(admin.jar,3,"withdraw")).status).toBe(200);
    expect((await run(admin.jar,4,"submit",actors)).status).toBe(200);
    expect((await run(reviewer.jar,5,"review")).data.flow?.stage).toBe("decision");
    expect((await run(admin.jar,6,"reassign",{ reviewer: approver.userId,approver: reviewer.userId }))
      .data.flow?.stage).toBe("review");
    plan.rationale = "Different";
    plan.readers = [reviewer.userId];
    expect((await save(1)).status).toBe(200);
    expect((await queue(approver.jar)).data.items).toEqual([]);
    expect((await run(approver.jar,7,"review")).status).toBe(404);
    plan.readers = readers;
    expect((await save(2)).status).toBe(200);
    expect((await run(approver.jar,7,"review")).data.proposal?.plan.rationale).toBe("Impact");
    const approve = (scenario = "2") => run(reviewer.jar,8,"approve",{ scenario,reason:"Go" });
    expect((await approve("other")).status).toBe(400);
    expect((await Promise.all([approve(),approve()])).map(r => r.status).sort()).toEqual([200,409]);
    const overview = root+"/portfolio-outlook?ids="+pf.id+"&from=2024-Q1&to=2024-Q2";
    const {rows} = (await reqJson<import("@prood/contracts").PortfolioOutlook>(h.app,admin.jar,overview)).data;
    expect(rows.map(r=>r.stage)).toEqual(["approved","approved"]);
    const convert = (confirm: boolean) => run(admin.jar,9,"convert",{ item:"core",confirm });
    expect((await convert(false)).status).toBe(400);
    const race = await Promise.all([convert(true),convert(true)]);
    expect(race.map(r => r.status).sort()).toEqual([200,409]);
    expect(race.find(r => r.status === 200)?.data.flow?.links).toHaveLength(1);
    expect((await reqJson<import("@prood/contracts").PortfolioOutlook>(h.app,reviewer.jar,overview)).data.rows).toEqual([]);
    expect((await reqJson(h.app,reviewer.jar,url + "/workflow")).status).toBe(404);
    const schedule = { item:"core",start:null,end:null,milestone:"Launch",milestoneOn:"2024-02-01",
      reached:false,dependsOn:"next",forecast:null,goal:"",unit:"",target:null,actual:null };
    expect((await run(admin.jar,10,"schedule",{schedule})).status).toBe(200);
    expect((await run(admin.jar,11,"schedule",{schedule:{ ...schedule,item:"next",dependsOn:"core" }})).status).toBe(400);
    expect((await run(admin.jar,11,"rules",{lateDays:null,milestoneDays:1})).status).toBe(200);
    expect((await queue(admin.jar)).data.items.map(i=>i.type)).toEqual(["milestone"]);
    const log = { id:"a",item:"core",person:admin.userId,role:null,date:"2024-02-06",hours:16,cost:500 };
    expect((await run(admin.jar,12,"log",{log:{ ...log,date:"2024-04-01" }})).status).toBe(400);
    expect((await run(admin.jar,12,"log",{log})).data.flow?.logs).toEqual([log]);
    expect((await run(admin.jar,13,"log",{log})).status).toBe(409);
    expect((await run(admin.jar,13,"log",{log:{ ...log,id:"b" }})).status).toBe(400);
    expect((await run(admin.jar,13,"removeLog",{id:"a"})).status).toBe(400);
    const removed = await run(admin.jar,13,"removeLog",{id:"a",reason:"Duplicate"});
    expect(removed.data.flow?.logs).toEqual([]);
    expect(removed.data.flow?.history.at(-1)?.correction).toEqual({kind:"log",before:log,after:null});
    expect((await run(admin.jar,14,"schedule",{schedule:{ ...schedule,reached:true }})).data.notices).toEqual([]);
    expect((await run(admin.jar,15,"rules",{lateDays:1,milestoneDays:1})).data.notices).toEqual([]);
    const now = h.clock.now;
    h.clock.now = () => new Date(now().getTime() + 86400000);
    expect((await queue(admin.jar)).data.items.map(i=>i.type)).toEqual(["late"]);
    expect((await reqJson(h.app,admin.jar,pfUrl+"?expectedVersion=2",{method:"DELETE"})).status).toBe(409);
    expect((await archive(2,true)).data.portfolio.archivedAt).toBeTruthy();
    expect((await queue(admin.jar)).data.items).toEqual([]);
    const list = (await reqJson<PortfolioListResponse>(h.app,admin.jar,root+"/portfolios")).data;
    expect(list.portfolios).toEqual([]);
    expect(list.archived?.map(p=>p.id)).toEqual([pf.id]);
    const stored = (await reqJson<InvestmentWorkflowResponse>(h.app,admin.jar,url+"/workflow")).data;
    expect(stored.editable).toBe(false);
    expect(stored.flow?.adopted).toBe("2");
    expect((await run(admin.jar,16,"rules",{lateDays:null,milestoneDays:null})).status).toBe(404);
    expect((await save(3)).status).toBe(404);
    expect((await reqJson(h.app,reviewer.jar,url+"/workflow")).status).toBe(404);
    expect((await reqJson(h.app,admin.jar,root+"/portfolios",{method:"POST",body:{name:"Planning",projectIds:[]}})).status).toBe(201);
    expect((await archive(3,false)).status).toBe(409);
    expect((await archive(3,false,admin.jar,"Restored")).data.portfolio.version).toBe(4);
    expect((await queue(admin.jar)).data.items.map(i=>i.type)).toEqual(["late"]);
    expect((await run(admin.jar,16,"rules",{lateDays:null,milestoneDays:null})).data.notices).toEqual([]);
    expect((await queue(admin.jar)).data.items).toEqual([]);

    const q2 = url.replace("Q1","Q2");
    const put = (jar:CookieJar,path:string,body:unknown)=>reqJson<InvestmentWorkflowResponse>(h.app,jar,path,{method:"PUT",body});
    expect((await put(admin.jar,q2,{revision:0,plan})).status).toBe(200);
    const act = (jar:CookieJar,action:string,version:number,reason="",revision=1)=>
      put(jar,q2+"/workflow",{action,version,reason,revision,...actors});
    expect((await act(admin.jar,"submit",0)).status).toBe(200);
    expect((await act(reviewer.jar,"defer",1,"wait")).status).toBe(409);
    expect((await act(reviewer.jar,"review",1)).status).toBe(200);
    expect((await act(approver.jar,"defer",2)).status).toBe(400);
    const deferred = await act(approver.jar,"defer",2,"Next period");
    expect(deferred.data.flow).toMatchObject({stage:"deferred",adopted:null});
    expect((await act(admin.jar,"submit",3)).status).toBe(409);
    plan.recommended="1";
    expect((await put(admin.jar,q2,{revision:1,plan})).status).toBe(200);
    const submitted = await act(admin.jar,"submit",3,"",2);
    expect(submitted.data.previous?.plan.recommended).toBe("2");
    expect(submitted.data.proposal?.plan.recommended).toBe("1");

    // Both paths must lock the same portfolio, even for its very first submission.
    const concurrent = (await reqJson<PortfolioResponse>(h.app,admin.jar,root + "/portfolios",
      { method:"POST",body:{ name:"Concurrent",projectIds:[] } })).data.portfolio;
    const raceUrl = root + "/portfolios/" + concurrent.id;
    const comparison = raceUrl + "/investments/2024-Q1";
    expect((await put(admin.jar,comparison,{revision:0,plan})).status).toBe(200);
    const [submit,remove] = await Promise.all([
      put(admin.jar,comparison+"/workflow",{action:"submit",version:0,revision:1,...actors}),
      reqJson(h.app,admin.jar,raceUrl+"?expectedVersion=1",{method:"DELETE"}),
    ]);
    expect([[200,409],[404,200]]).toContainEqual([submit.status,remove.status]);
    const refreshed = (await reqJson<PortfolioListResponse>(h.app,admin.jar,root+"/portfolios")).data;
    expect(refreshed.portfolios.find(p=>p.id===concurrent.id)?.deletionProtected).toBe(submit.status===200 ? true : undefined);
  });

  it("restricts quarterly comparisons, rejects stale edits and checks private sources again for history", async () => {
    const h = await createHarness();
    const admin = await bootstrapAndSignUp(h, "invest@example.com", "Planner", true);
    const reader = await bootstrapAndSignUp(h, "read@example.com", "Reader");
    const viewer = await bootstrapAndSignUp(h, "viewer@example.com", "Viewer");
    const ws = (await reqJson<CreateWorkspaceResponse>(h.app, admin.jar, "/api/v1/workspaces",
      { method: "POST", body: { name: "Team", slug: "team" } })).data.workspace;
    await addWorkspaceMember(h, ws.id, reader.userId, "member");
    await addWorkspaceMember(h, ws.id, viewer.userId, "viewer");
    const root = "/api/v1/workspaces/" + ws.id;
    const project = (await reqJson<ProjectResponse>(h.app, admin.jar, root + "/projects",
      { method: "POST", body: { name: "Restricted", visibility: "private" } })).data.project;
    const portfolio = (await reqJson<PortfolioResponse>(h.app, admin.jar, root + "/portfolios", {
      method: "POST", body: { name: "Planning", projectIds: [project.id] },
    })).data.portfolio;
    const url = root + "/portfolios/" + portfolio.id + "/investments/2027-Q1";
    const read = (jar: CookieJar, query = "") => reqJson<InvestmentResponse>(h.app, jar, url + query);
    let id = 0;
    const plan = newInvestmentPlan(admin.userId, () => String(++id));
    const save = (revision: number, jar = admin.jar) => reqJson<InvestmentResponse>(h.app, jar, url,
      { method: "PUT", body: { revision, plan } });
    expect((await read(reader.jar)).status).toBe(404);
    expect((await reqJson(h.app, admin.jar, url, {
      method: "PUT", body: { revision: 0, plan, results: [{ cost: 123 }] },
    })).status).toBe(400);
    expect((await save(0,reader.jar)).status).toBe(404);
    plan.readers = [reader.userId];
    plan.budget = 5000000;
    plan.items.push({ id: "fixed", name: "Secret", cost: 2500000, days: [], fixed: true,
      proposer: "Editor", benefit: "", projectId: project.id });
    const first = await save(0);
    expect(first.data.snapshot?.results[0]?.cost).toBe(2500000);
    const summary = await reqJson(h.app, admin.jar, url + "/summary");
    expect(summary.status).toBe(200);
    expect(summary.data).toMatchObject({ quarter: "2027-Q1", plan: {
      stage: "draft", budget: 5000000, cost: null, revision: 1,
    } });
    const hidden = await reqJson(h.app, viewer.jar, url + "/summary");
    expect(hidden.status).toBe(404);
    expect(hidden.data).not.toHaveProperty("plan");
    const outlook = (jar:CookieJar)=>reqJson<import("@prood/contracts").PortfolioOutlook>(h.app,jar,
      root+"/portfolio-outlook?ids="+portfolio.id+"&from=2026-Q4&to=2027-Q1");
    expect((await outlook(admin.jar)).data.rows).toMatchObject([{stage:"draft",quarter:"2027-Q1",cost:2500000}]);
    expect((await outlook(reader.jar)).data.rows).toEqual([]);
    expect((await outlook(viewer.jar)).status).toBe(404);
    expect((await read(viewer.jar)).status).toBe(404);
    const restricted = await read(reader.jar);
    expect(restricted.status).toBe(404);
    expect(JSON.stringify(restricted)).not.toContain("2500000");
    expect((await save(0)).status).toBe(409);
    plan.items = [];
    expect((await save(1)).status).toBe(200);
    expect((await read(reader.jar)).data.editable).toBe(false);
    expect((await read(reader.jar, "?revision=1")).status).toBe(404);
    const verifyDeniedQuarterPut = await guardRejectedWrite(h.db, portfolioTargets, {
      workspace_id: ws.id, event_type: "investment.save.denied", channel: "web",
      actor_user_id: reader.userId, target_id: ws.id, reason_code: "FORBIDDEN",
    }, "investment.save");
    expect((await save(2, reader.jar)).status).toBe(404);
    await verifyDeniedQuarterPut();
    expect((await read(admin.jar, "?revision=1")).data.snapshot).toEqual(first.data.snapshot);
    plan.visible = ["1","1"];
    expect((await save(2)).status).toBe(400);
    plan.visible = ["2","1"];
    plan.owner = reader.userId;
    plan.readers = [];
    const race = await Promise.all([save(2),save(2)]);
    expect(race.map(r => r.status).sort()).toEqual([200,409]);
    expect((await save(3,reader.jar)).status).toBe(200);
    expect((await read(admin.jar)).data.latest).toBe(4);
  });

  it("keeps private reports and drafts out of intake and enforces publication and submission rights", async () => {
    const h = await createHarness();
    const admin = await bootstrapAndSignUp(h, "reports@example.com", "Admin", true);
    const member = await bootstrapAndSignUp(h, "request@example.com", "Requester");
    const viewer = await bootstrapAndSignUp(h, "read@example.com", "Viewer");
    const ws = (await reqJson<CreateWorkspaceResponse>(h.app, admin.jar, "/api/v1/workspaces",
      { method: "POST", body: { name: "Team", slug: "team" } })).data.workspace;
    await addWorkspaceMember(h, ws.id, member.userId, "member");
    await addWorkspaceMember(h, ws.id, viewer.userId, "viewer");
    const root = "/api/v1/workspaces/" + ws.id;
    const project = (await reqJson<ProjectResponse>(h.app, admin.jar, root + "/projects",
      { method: "POST", body: { name: "Confidential", visibility: "private" } })).data.project;
    const base = "/api/v1/projects/" + project.id;
    const write = (body: object, jar = admin.jar) => reqJson<PlanningResponse>(h.app, jar,
      base + "/planning", { method: "PUT", body });
    const portfolio = (await reqJson<PortfolioResponse>(h.app, admin.jar, root + "/portfolios", {
      method: "POST", body: { name: "Weekly", projectIds: [project.id] },
    })).data.portfolio;
    const rollup = async (jar = admin.jar, query = "") => (await reqJson<PortfolioRollupResponse>(h.app,
      jar, root + "/portfolios/" + portfolio.id + "/rollup" + query)).data;
    const report = { health: "at_risk", progress: "Private status", concerns: "Budget", next: "Discuss" };
    const draft = await write({ ...report, action: "draft", revision: 0 });
    expect(draft.data.published).toEqual([]);
    expect((await rollup()).projects[0]).toMatchObject({ reportStale: true, reportDate: null });
    expect(draft.data.editor?.draft).toMatchObject(report);
    const verifyPublish = await guardRejectedWrite(h.db, portfolioTargets);
    expect((await write({ ...report, action: "publish" })).status).toBe(400);
    await verifyPublish();
    expect((await write({ ...report, action: "publish", revision: 0 })).status).toBe(409);
    await verifyPublish();
    const published = await write({ ...report, action: "publish", revision: 1 });
    expect(published.data.published).toMatchObject([report]);
    expect(published.data.editor?.draft).toBeNull();
    expect((await rollup()).projects[0]).toMatchObject({ reportStale: false, reportDate: published.data.published[0]!.date });
    expect((await rollup(admin.jar, "?asOfDate=2099-01-01")).projects[0]?.reportStale).toBe(true);
    expect((await rollup(member.jar)).projects).toEqual([]);
    const grant = await reqJson(h.app, admin.jar, base + "/members", {
      method: "POST", body: { userId: viewer.userId, role: "viewer" },
    });
    expect(grant.status).toBe(201);
    await write({ ...report, action: "draft", revision: 2, progress: "Unpublished change" });
    const visible = (await reqJson<PlanningResponse>(h.app, viewer.jar, base + "/planning")).data;
    expect(visible.published).toMatchObject([report]);
    expect(visible.editor).toBeUndefined();
    expect(JSON.stringify(visible)).not.toContain("Unpublished change");
    const query = "?review=true&digest=true";
    const digest = await rollup(admin.jar, query);
    expect(digest.projects[0]?.summary?.progress).toBe("Private status");
    expect(JSON.stringify(digest)).not.toContain("Unpublished change");
    expect((await rollup(member.jar, query)).projects).toEqual([]);
    const readOnly = await rollup(viewer.jar, query);
    expect(readOnly.projects[0]?.reportHealth).toBe("at_risk");
    expect(JSON.stringify(readOnly)).not.toContain("Unpublished change");
    expect(readOnly.projects[0]?.summary).toBeUndefined();
    const verifyDeniedPersonalListsPut = await guardRejectedWrite(h.db, portfolioTargets, {
      workspace_id: ws.id, event_type: "personal_list.save.denied", channel: "web",
      actor_user_id: viewer.userId, target_id: ws.id, reason_code: "FORBIDDEN",
    }, "personal_list.save");
    expect((await reqJson(h.app, viewer.jar, root + "/me/personal-lists", {
      method: "PUT", body: { userId: viewer.userId, kind: "pf-drafts", revision: 0,
        items: [{ id: portfolio.id, projects: [project.id], changes: "", concerns: "", decisions: "" }] },
    })).status).toBe(403);
    await verifyDeniedPersonalListsPut();
    const profile = { action: "profile", priority: "high", leadId: admin.userId };
    const verifyProfile = await guardRejectedWrite(h.db, portfolioTargets);
    expect((await write({ ...profile, revision: 2 })).status).toBe(409);
    await verifyProfile();
    expect((await write({ ...profile, revision: 3, leadId: viewer.userId })).status).toBe(400);
    await verifyProfile();
    expect((await write({ ...profile, revision: 3 })).data.editor?.draft?.progress).toBe("Unpublished change");
    expect((await reqJson(h.app, member.jar, base + "/planning")).status).toBe(404);
    const form = { action: "form", name: "Support", descriptionRequired: true, dueRequired: false, enabled: true, revision: 0 };
    const verifyDeniedPlanningPut = await guardRejectedWrite(h.db, portfolioTargets, null);
    expect((await write(form, member.jar)).status).toBe(404);
    await verifyDeniedPlanningPut();
    const configured = await write(form);
    const token = configured.data.editor?.form?.token;
    expect(token).toBeTruthy();
    const catalog = await reqJson(h.app, member.jar, root + "/requests");
    expect(JSON.stringify(catalog.data)).not.toContain(project.id);
    expect(JSON.stringify(catalog.data)).not.toContain("Private status");
    const send = (description: string, jar = member.jar) => reqJson(h.app, jar, root + "/requests",
      { method: "POST", body: { token, key: "stable-request-key", title: "Help", description, dueOn: null } });
    expect((await send("")).status).toBe(400);
    expect((await send("Hello", viewer.jar)).status).toBe(404);
    const responses = await Promise.all([send("Hello"), send("Hello")]);
    for (const res of responses) {
      expect(res.status).toBe(200);
      expect(res.data).toEqual({ contractVersion: expect.anything(), accepted: true });
    }
    const tasks = (await reqJson<TaskListResponse>(h.app, admin.jar, base + "/tasks")).data.tasks;
    expect(tasks).toMatchObject([{ title: "Help", description: "Hello", createdBy: member.userId }]);
    expect((await reqJson(h.app, member.jar, base + "/tasks")).status).toBe(404);
    expect((await send("Different")).status).toBe(409);
    const policy = (await reqJson<{ generation: string; serverTimeMs: number }>(h.app, member.jar, "/api/v1/replay-policy")).data;
    const key = "p1." + policy.generation + "." + policy.serverTimeMs + "." + crypto.randomUUID();
    const submit = (k: string) => reqJson(h.app, member.jar, root + "/requests",
      { method: "POST", body: { token, key: k, title: "New", description: "Hello", dueOn: null } });
    expect((await submit(key)).status).toBe(200);
    expect((await submit(key)).status).toBe(200);
    expect((await submit(key.replace(policy.generation, "b".repeat(32)))).status).toBe(409);
    expect((await reqJson<TaskListResponse>(h.app, admin.jar, base + "/tasks")).data.tasks).toHaveLength(2);
    expect((await write({ action: "form", revision: 1, enabled: false })).status).toBe(200);
    const verifyDisabled = await guardRejectedWrite(h.db, [...taskTargets, ...portfolioTargets, "issue_key_counters"], null);
    expect((await send("Hello")).status).toBe(404);
    await verifyDisabled();
  });

});
