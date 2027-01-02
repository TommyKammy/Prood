import { fixtureWrite } from "../fixture-submission.js";
import { guardRejectedWrite } from "./rejected-write.js";
import { grantTestClient } from "../grant-mcp.js";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkflowApprovalUseCases,
  type McpTokenVerifier,
  type OutboxEventRecord,
  type WorkflowApprovalUseCases,
} from "@prood/application";
import {
  CONTRACT_VERSION,
  MCP_READ_SCOPE,
  MCP_REQUIRED_WHOAMI_SCOPE,
  MCP_WRITE_SCOPE,
  type CreateWorkspaceResponse,
  type DueChangeRequestResponse,
  type ListApprovalDelegationsResponse,
  type MeResponse,
  type ProjectResponse,
  type TaskResponse,
  type UpdateUserOutOfOfficeResponse,
  type UserProfileResponse,
  type WorkspaceMemberListResponse,
} from "@prood/contracts";
import type { TaskPublicId, UserId, WorkspaceId } from "@prood/domain";
import { createProodAccessKitEvaluator } from "@prood/integration-accesskit";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createProodMcpServer } from "@prood/integration-mcp-sdk";
import { createOtelTelemetry } from "@prood/integration-otel";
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
import { createProodWorker } from "@prood/worker";

const AUTH_SECRET = "test-secret-for-stage5b-pr41-profile-ooo-001";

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
  sqlitePath: string | null;
  db: KyselyBackedDatabaseClient;
  app: ReturnType<typeof createApp>;
  workflowApprovals: WorkflowApprovalUseCases;
  clock: { now: () => Date };
  advanceMs: (delta: number) => void;
  close(): Promise<void>;
}

const activeHarnesses: Harness[] = [];
const cleanups: Array<() => Promise<void>> = [];
const extraTempDirs: string[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  while (activeHarnesses.length > 0) {
    await activeHarnesses.pop()!.close();
  }
  while (extraTempDirs.length > 0) {
    rmSync(extraTempDirs.pop()!, { recursive: true, force: true });
  }
});

async function createIsolatedDb(prefix: string): Promise<{
  driver: "sqlite" | "postgres";
  db: KyselyBackedDatabaseClient;
  tempDir: string | null;
  sqlitePath: string | null;
  schemaName: string | null;
}> {
  const driver = targetDriver();
  if (driver === "sqlite") {
    const tempDir = mkdtempSync(join(tmpdir(), `${prefix}-sqlite-`));
    const sqlitePath = join(tempDir, "prood.sqlite");
    const db = createSqliteDatabase({ filePath: sqlitePath });
    return { driver, db, tempDir, sqlitePath, schemaName: null };
  }
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required for PROOD_TEST_DB=postgres");
  }
  const schemaName = `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  await createPostgresSchema(databaseUrl, schemaName);
  const db = createPostgresDatabase({
    connectionString: databaseUrl,
    schema: schemaName,
  });
  return { driver, db, tempDir: null, sqlitePath: null, schemaName };
}

async function createHarness(options?: {
  telemetry?: ReturnType<typeof createOtelTelemetry>;
}): Promise<Harness> {
  let currentMs = Date.parse("2026-12-08T04:00:00.000Z");
  const clock = { now: () => new Date(currentMs++) };
  const iso = await createIsolatedDb("prood_5b_41");
  const { driver, db, tempDir, sqlitePath, schemaName } = iso;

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
  const authzEvaluator = createProodAccessKitEvaluator({
    mode: "dual",
    clock: clock.now,
  });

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
          clientId: "mcp-5b-41-client",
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

  const workflowApprovals = createWorkflowApprovalUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
    authzEvaluator,
  });

  await grantTestClient(db.uow, "mcp-5b-41-client");
  const mcpHandler = createProodMcpServer({
    resource: "http://prood.test/mcp",
    trustedOrigins: ["http://prood.test"],
    uow: db.uow,
    idGenerator,
    clock,
    tokenVerifier,
    realtimeHub,
    authzEvaluator,
    workflowApprovals,
    telemetry: options?.telemetry,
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
    workflowApprovals,
    telemetry: options?.telemetry,
    trustedOrigins: ["http://prood.test"],
    realtimeHub,
    routeRateLimit: false,
  });

  const harness: Harness = {
    driver,
    sqlitePath,
    db,
    app,
    workflowApprovals,
    clock,
    advanceMs(delta: number) {
      currentMs += delta;
    },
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
  extraHeaders?: Record<string, string>,
): Promise<{ status: number; data: T; headers: Headers }> {
  const headers: Record<string, string> = { ...extraHeaders };
  if (jar) {
    const cookie = jar.toHeader();
    if (cookie) headers.cookie = cookie;
  }
  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }
  if (method !== "GET" && method !== "HEAD") {
    headers.origin = "http://prood.test";
    headers["sec-fetch-site"] = "same-origin";
  }
  const res = await app.request(path, fixtureWrite(path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }));
  jar?.updateFrom(res);
  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data, headers: res.headers };
}

async function signUpUser(
  h: Harness,
  email: string,
  name: string,
  makeInstanceAdmin = false,
): Promise<{ userId: UserId; jar: CookieJar; authSubject: string }> {
  const jar = new CookieJar();
  const res = await h.app.request("/api/auth/sign-up/email", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://prood.test",
    },
    body: JSON.stringify({ email, password: "Password123!", name }),
  });
  expect(res.status).toBe(200);
  jar.updateFrom(res);
  const me = await httpJson<MeResponse>(h.app, jar, "GET", "/api/v1/me");
  expect(me.status).toBe(200);
  const userId = me.data.user.id;
  if (makeInstanceAdmin) {
    await h.db.kysely
      .updateTable("users")
      .set({ is_instance_admin: 1 })
      .where("id", "=", userId)
      .execute();
  }
  const identities = await h.db.uow.run((repos) =>
    repos.users.listAuthIdentitiesForUser(userId),
  );
  const authSubject = identities[0]!.authSubject;
  return { userId, jar, authSubject };
}

async function mcpCall(
  app: ReturnType<typeof createApp>,
  authSubject: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const initRes = await app.request("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer subject:${authSubject}`,
      origin: "http://prood.test",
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
  const sessionId = initRes.headers.get("mcp-session-id") ?? "";
  expect(sessionId).toBeTruthy();

  const callRes = await app.request("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer subject:${authSubject}`,
      "mcp-session-id": sessionId,
      origin: "http://prood.test",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  const parsed = await parseMcpJsonOrSse(callRes);
  const result = parsed.result as
    | { content?: Array<{ type: string; text: string }>; isError?: boolean }
    | undefined;
  if (result?.isError) {
    throw new Error(`MCP error: ${result.content?.[0]?.text ?? "unknown"}`);
  }
  const text = result?.content?.[0]?.text ?? "{}";
  return JSON.parse(text) as Record<string, unknown>;
}

const driver = targetDriver();

describe(`Stage 5B PR 41 Profile / OOO & OpenTelemetry (${driver})`, () => {
  it("upgrades non-destructively from v42 to v43 while preserving users and data", async () => {
    const iso = await createIsolatedDb("prood_5b_41_upgrade");
    cleanups.push(async () => {
      await iso.db.close();
      if (iso.tempDir) rmSync(iso.tempDir, { recursive: true, force: true });
      if (iso.schemaName && process.env.DATABASE_URL) {
        await dropPostgresSchema(process.env.DATABASE_URL, iso.schemaName);
      }
    });

    const v42 = await iso.db.migrate({ targetVersion: 42 });
    expect(v42.currentVersion).toBe(42);

    const ids = createSystemIdGenerator();
    const userId = ids.next("usr");
    const now = "2026-12-08T01:00:00.000Z";
    await iso.db.uow.run(async (repos) => {
      await repos.users.create({
        id: userId,
        email: "legacy-v42@example.com",
        displayName: "Legacy User",
        createdAt: now,
      });
    });

    const upgraded = await iso.db.migrate();
    expect(upgraded.appliedVersions).toEqual([43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90]);
    expect(upgraded.currentVersion).toBe(90);

    const found = await iso.db.uow.run((repos) => repos.users.findById(userId));
    expect(found).toMatchObject({
      id: userId,
      email: "legacy-v42@example.com",
      displayName: "Legacy User",
      title: null,
      department: null,
      bio: null,
      timezone: null,
      avatarColor: null,
      oooEnabled: false,
      oooStartsAt: null,
      oooEndsAt: null,
      oooMessage: null,
    });
  });

  it("edits user profile, toggles OOO with H2-P1 approval delegation lifecycle, preserves manual delegations, and isolates workspaces", async () => {
    const harness = await createHarness();
    const alice = await signUpUser(harness, "alice-pr41@example.com", "Alice", true);
    const bob = await signUpUser(harness, "bob-pr41@example.com", "Bob", true);
    const charlie = await signUpUser(harness, "charlie-pr41@example.com", "Charlie");

    const wsRes = await httpJson<CreateWorkspaceResponse>(
      harness.app,
      alice.jar,
      "POST",
      "/api/v1/workspaces",
      { slug: "pr41-alpha", name: "PR41 Alpha" },
    );
    expect(wsRes.status).toBe(201);
    const wsId = wsRes.data.workspace.id;

    // Create another isolated workspace where Alice is NOT a member and Bob is owner
    const wsOtherRes = await httpJson<CreateWorkspaceResponse>(
      harness.app,
      bob.jar,
      "POST",
      "/api/v1/workspaces",
      { slug: "pr41-other", name: "PR41 Other" },
    );
    expect(wsOtherRes.status).toBe(201);
    const otherWsId = wsOtherRes.data.workspace.id;

    // Add Bob and Charlie to wsId
    for (const userId of [bob.userId, charlie.userId]) {
      const addRes = await httpJson(
        harness.app,
        alice.jar,
        "POST",
        `/api/v1/workspaces/${wsId}/members`,
        { userId, role: "member" },
      );
      expect(addRes.status).toBe(201);
    }

    // 1. Profile edit + MeResponse reflection
    const profileTargets = ["users", "auth_user", "user_workspace_ooo_delegations", "approval_delegations"] as const;
    const verifyProfile = await guardRejectedWrite(harness.db, profileTargets);
    expect((await httpJson(harness.app, alice.jar, "PATCH", `/api/v1/me/profile?workspaceId=${wsId}`,
      { displayName: "Rejected" })).status).toBe(400);
    await verifyProfile();
    expect((await httpJson(harness.app, alice.jar, "PATCH", `/api/v1/me/profile?workspaceId=${wsId}`,
      { displayName: "Rejected", expectedUpdatedAt: "2000-01-01T00:00:00.000Z" })).status).toBe(409);
    await verifyProfile();
    const patchProfile = await httpJson<UserProfileResponse>(
      harness.app,
      alice.jar,
      "PATCH",
      `/api/v1/me/profile?workspaceId=${wsId}`,
      {
        expectedUpdatedAt: (await httpJson<{profile: {updatedAt: string}}>(
          harness.app, alice.jar, "GET", "/api/v1/me/profile",
        )).data.profile.updatedAt,
        displayName: "Alice Yamada",
        title: "Staff Platform Engineer",
        department: "Core Systems",
        bio: "Builds reliable workflows.",
        timezone: "Asia/Tokyo",
        avatarColor: "indigo",
      },
    );
    expect(patchProfile.status).toBe(200);
    expect((await harness.db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.eventType === "user.profile.updated" && e.actorUserId === alice.userId && e.outcome === "succeeded"))
      .toHaveLength(1);
    expect(patchProfile.data.profile).toMatchObject({
      displayName: "Alice Yamada",
      title: "Staff Platform Engineer",
      department: "Core Systems",
      bio: "Builds reliable workflows.",
      timezone: "Asia/Tokyo",
      avatarColor: "indigo",
      outOfOffice: { enabled: false, status: "off" },
    });

    const invalidTz = await httpJson(
      harness.app,
      alice.jar,
      "PATCH",
      "/api/v1/me/profile",
      {
        expectedUpdatedAt: (await httpJson<{profile: {updatedAt: string}}>(
          harness.app, alice.jar, "GET", "/api/v1/me/profile",
        )).data.profile.updatedAt, timezone: "+09:00" },
    );
    expect(invalidTz.status).toBe(400);

    const meRes = await httpJson<MeResponse>(harness.app, alice.jar, "GET", "/api/v1/me");
    expect(meRes.status).toBe(200);
    // Disabled/no-op telemetry must not emit invalid all-zero traceparent even if incoming header was set
    const noopTraceProbe = await httpJson<UserProfileResponse>(
      harness.app,
      alice.jar,
      "GET",
      `/api/v1/me/profile?workspaceId=${wsId}`,
      undefined,
      {
        "x-correlation-id": "cor_noop_probe",
        traceparent: "00-11223344556677889900aabbccddeeff-0011223344556677-01",
      },
    );
    expect(noopTraceProbe.status).toBe(200);
    expect(noopTraceProbe.headers.get("x-correlation-id")).toBe("cor_noop_probe");
    expect(noopTraceProbe.headers.get("traceparent")).toBeNull();
    expect(meRes.data.user).toMatchObject({
      displayName: "Alice Yamada",
      title: "Staff Platform Engineer",
      department: "Core Systems",
      timezone: "Asia/Tokyo",
      avatarColor: "indigo",
      outOfOffice: { enabled: false, status: "off" },
    });

    // Cross-workspace profile read denied for non-member workspace
    const crossWsProfile = await httpJson(
      harness.app,
      alice.jar,
      "GET",
      `/api/v1/me/profile?workspaceId=${otherWsId}`,
    );
    expect(crossWsProfile.status).toBe(403);

    // 2. Alice creates a manual H2-P1 delegation to Charlie BEFORE enabling OOO
    const manualStart = new Date(harness.clock.now().getTime() - 60_000).toISOString();
    const manualEnd = new Date(harness.clock.now().getTime() + 7200_000).toISOString();
    const manualDeleg = await httpJson<{ delegation: { id: string } }>(
      harness.app,
      alice.jar,
      "POST",
      `/api/v1/approval-delegations?workspaceId=${wsId}`,
      { toUserId: charlie.userId, startsAt: manualStart, endsAt: manualEnd },
    );
    expect(manualDeleg.status).toBe(201);
    const manualDelegationId = manualDeleg.data.delegation.id;

    // 3. Alice enables Out-of-Office with H2-P1 approval delegation to Bob
    const oooStart = new Date(harness.clock.now().getTime() - 60_000).toISOString();
    const oooEnd = new Date(harness.clock.now().getTime() + 3600_000).toISOString();
    const verifyAbsence = await guardRejectedWrite(harness.db, profileTargets);
    expect((await httpJson(harness.app, alice.jar, "PUT", "/api/v1/me/out-of-office",
      { enabled: false })).status).toBe(400);
    await verifyAbsence();
    const staleProfile = await httpJson(harness.app, alice.jar, "PUT", "/api/v1/me/out-of-office", {
      enabled: false, expectedUpdatedAt: "2000-01-01T00:00:00.000Z",
    });
    expect(staleProfile.status).toBe(409);
    await verifyAbsence();
    const oooRes = await httpJson<UpdateUserOutOfOfficeResponse>(
      harness.app,
      alice.jar,
      "PUT",
      "/api/v1/me/out-of-office",
      {
        expectedUpdatedAt: (await httpJson<{profile: {updatedAt: string}}>(
          harness.app, alice.jar, "GET", "/api/v1/me/profile",
        )).data.profile.updatedAt,
        enabled: true,
        startsAt: oooStart,
        endsAt: oooEnd,
        message: "On PTO this afternoon",
        workspaceId: wsId,
        delegateApprovalsToUserId: bob.userId,
      },
    );
    expect(oooRes.status).toBe(200);
    expect((await harness.db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.eventType === "user.out_of_office.updated" && e.actorUserId === alice.userId))
      .toEqual([expect.objectContaining({ targetId: alice.userId, outcome: "succeeded" })]);
    expect(oooRes.data.delegatedToUserId).toBe(bob.userId);
    expect(oooRes.data.delegationId).toBeTruthy();
    const oooDelegationId = oooRes.data.delegationId!;
    expect(oooRes.data.profile.outOfOffice).toMatchObject({
      enabled: true,
      status: "active",
      message: "On PTO this afternoon",
      delegatedToUserId: bob.userId,
      delegationId: oooDelegationId,
    });

    // A stale disable must preserve both the active delegate and the manual delegation.
    const verifyActiveAbsence = await guardRejectedWrite(harness.db, profileTargets);
    expect((await httpJson(harness.app, alice.jar, "PUT", "/api/v1/me/out-of-office", {
      enabled: false, expectedUpdatedAt: "2000-01-01T00:00:00.000Z",
    })).status).toBe(409);
    await verifyActiveAbsence();

    // Bob should NOT see Alice's wsId delegation inside otherWsId
    const otherMembers = await httpJson<WorkspaceMemberListResponse>(
      harness.app,
      bob.jar,
      "GET",
      `/api/v1/workspaces/${otherWsId}/members`,
    );
    expect(otherMembers.status).toBe(200);
    expect(otherMembers.data.members.some((m) => m.userId === alice.userId)).toBe(false);

    // Within wsId, members & MCP availability show Alice OOO + delegate Bob
    const wsMembers = await httpJson<WorkspaceMemberListResponse>(
      harness.app,
      bob.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/members`,
    );
    expect(wsMembers.status).toBe(200);
    const aliceMember = wsMembers.data.members.find((m) => m.userId === alice.userId);
    expect(aliceMember?.outOfOffice).toMatchObject({
      enabled: true,
      status: "active",
      delegatedToUserId: bob.userId,
      delegationId: oooDelegationId,
    });

    // Verify FastMCP tools return profile + member availability cleanly
    const mcpProfile = (await mcpCall(harness.app, alice.authSubject, "get_my_profile", {
      workspaceId: wsId,
    })) as unknown as UserProfileResponse;
    expect(mcpProfile.profile.displayName).toBe("Alice Yamada");
    expect(mcpProfile.profile.outOfOffice.delegationId).toBe(
      oooDelegationId,
    );

    const mcpAvail = await mcpCall(
      harness.app,
      bob.authSubject,
      "get_workspace_member_availability",
      { workspaceId: wsId, userId: alice.userId },
    );
    expect((mcpAvail.members as Array<{ outOfOffice?: { status: string } }>)[0]?.outOfOffice?.status).toBe(
      "active",
    );

    // 4. Verify H2-P1 workflow approval can actually be answered by delegate Bob on Alice's behalf
    await harness.workflowApprovals.upsertPolicy({
      workspaceId: wsId,
      policyId: "single",
      revision: 1,
      mode: "single",
      approvalMs: 60_000,
      approvers: [alice.userId],
    });
    const prjRes = await httpJson<ProjectResponse>(
      harness.app,
      alice.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Approvals Project", kind: "general", visibility: "workspace" },
    );
    expect(prjRes.status).toBe(201);
    const taskRes = await httpJson<TaskResponse>(
      harness.app,
      alice.jar,
      "POST",
      `/api/v1/projects/${prjRes.data.project.id}/tasks`,
      { title: "Review release checklist", dueOn: "2027-01-10" },
    );
    expect(taskRes.status).toBe(201);
    const dueReq = await httpJson<DueChangeRequestResponse>(
      harness.app,
      charlie.jar,
      "POST",
      `/api/v1/tasks/${taskRes.data.task.id as TaskPublicId}/due-change-requests?workspaceId=${wsId}`,
      { requestedDueOn: "2027-01-20" },
    );
    expect(dueReq.status).toBe(201);
    const createdApproval = await harness.workflowApprovals
      .createApprovalPort(wsId)
      .create(
        {
          tenantId: wsId,
          operationId: dueReq.data.request.operationId,
          approvalStepId: "manager",
          occurrence: 1,
          policyId: "single",
          policyRevision: 1,
          runId: `run-${dueReq.data.request.operationId}`,
          nodeId: "approve",
        },
        `create-${dueReq.data.request.operationId}`,
        new AbortController().signal,
      );
    expect(createdApproval.status).toBe("created");
    if (createdApproval.status !== "created") {
      throw new Error("Expected approval creation");
    }

    const bobAnswer = await httpJson<{ result: string }>(
      harness.app,
      bob.jar,
      "POST",
      `/api/v1/approval-requests/${createdApproval.requestId}/answer?workspaceId=${wsId}`,
      { answer: "approve", onBehalfOfUserId: alice.userId },
    );
    expect(bobAnswer.status).toBe(200);
    expect(bobAnswer.data.result).toBe("approved");

    // 4b. Multi-workspace OOO window synchronization:
    // Alice links Dave in wsB, then updates global OOO window from wsB without naming wsId/bob ->
    // wsId's linked delegation to Bob must atomically revoke & recreate with the new window
    // while keeping Charlie's manual delegation untouched.
    const dave = await signUpUser(harness, "dave-v43@example.com", "Dave Kato");
    const wsBRes = await httpJson<CreateWorkspaceResponse>(
      harness.app,
      alice.jar,
      "POST",
      "/api/v1/workspaces",
      { slug: "ws-b-v43", name: "Workspace B V43" },
    );
    expect(wsBRes.status).toBe(201);
    const wsBId = wsBRes.data.workspace.id;
    await httpJson(
      harness.app,
      alice.jar,
      "POST",
      `/api/v1/workspaces/${wsBId}/members`,
      { userId: dave.userId, role: "member" },
    );
    const oooWsB = await httpJson<UpdateUserOutOfOfficeResponse>(
      harness.app,
      alice.jar,
      "PUT",
      "/api/v1/me/out-of-office",
      {
        expectedUpdatedAt: (await httpJson<{profile: {updatedAt: string}}>(
          harness.app, alice.jar, "GET", "/api/v1/me/profile",
        )).data.profile.updatedAt,
        enabled: true,
        startsAt: oooStart,
        endsAt: oooEnd,
        message: "On PTO this afternoon",
        workspaceId: wsBId,
        delegateApprovalsToUserId: dave.userId,
      },
    );
    expect(oooWsB.status).toBe(200);
    const wsBInitialDelegId = oooWsB.data.delegationId!;

    const oooStart2 = new Date(harness.clock.now().getTime() - 30_000).toISOString();
    const oooEnd2 = new Date(harness.clock.now().getTime() + 5400_000).toISOString();
    const oooExtend = await httpJson<UpdateUserOutOfOfficeResponse>(
      harness.app,
      alice.jar,
      "PUT",
      "/api/v1/me/out-of-office",
      {
        expectedUpdatedAt: (await httpJson<{profile: {updatedAt: string}}>(
          harness.app, alice.jar, "GET", "/api/v1/me/profile",
        )).data.profile.updatedAt,
        enabled: true,
        startsAt: oooStart2,
        endsAt: oooEnd2,
        message: "Extended PTO window",
        workspaceId: wsBId,
      },
    );
    expect(oooExtend.status).toBe(200);
    expect(oooExtend.data.delegationId).toBeTruthy();
    expect(oooExtend.data.delegationId).not.toBe(wsBInitialDelegId);
    expect(oooExtend.data.delegatedToUserId).toBe(dave.userId);

    const wsAAfterExtend = await httpJson<ListApprovalDelegationsResponse>(
      harness.app,
      alice.jar,
      "GET",
      `/api/v1/approval-delegations?workspaceId=${wsId}`,
    );
    expect(wsAAfterExtend.status).toBe(200);
    const oldWsAOoo = wsAAfterExtend.data.granted.find((d) => d.id === oooDelegationId);
    expect(oldWsAOoo?.status).toBe("revoked");
    const newWsAOoo = wsAAfterExtend.data.granted.find(
      (d) => d.toUserId === bob.userId && d.status === "active",
    );
    expect(newWsAOoo).toBeDefined();
    expect(newWsAOoo!.startsAt).toBe(oooStart2);
    expect(newWsAOoo!.endsAt).toBe(oooEnd2);

    // 5. Turning OOO OFF revokes ONLY the OOO-linked delegation while leaving Charlie's manual delegation intact
    const oooOff = await httpJson<UpdateUserOutOfOfficeResponse>(
      harness.app,
      alice.jar,
      "PUT",
      "/api/v1/me/out-of-office",
      {
        expectedUpdatedAt: (await httpJson<{profile: {updatedAt: string}}>(
          harness.app, alice.jar, "GET", "/api/v1/me/profile",
        )).data.profile.updatedAt, enabled: false },
    );
    expect(oooOff.status).toBe(200);
    expect(oooOff.data.profile.outOfOffice.status).toBe("off");

    const delegList = await httpJson<ListApprovalDelegationsResponse>(
      harness.app,
      alice.jar,
      "GET",
      `/api/v1/approval-delegations?workspaceId=${wsId}`,
    );
    expect(delegList.status).toBe(200);
    const oooDelegRow = delegList.data.granted.find((d) => d.id === oooDelegationId);
    const updatedWsAOooRow = delegList.data.granted.find((d) => d.id === newWsAOoo!.id);
    const manualDelegRow = delegList.data.granted.find((d) => d.id === manualDelegationId);
    expect(oooDelegRow?.status).toBe("revoked");
    expect(updatedWsAOooRow?.status).toBe("revoked");
    expect(manualDelegRow?.status).toBe("active");

    const wsBAfterOff = await httpJson<ListApprovalDelegationsResponse>(
      harness.app,
      alice.jar,
      "GET",
      `/api/v1/approval-delegations?workspaceId=${wsBId}`,
    );
    expect(wsBAfterOff.data.granted.every((d) => d.status === "revoked")).toBe(true);

    // 6. Verify persistent workspace.member.updated realtime events were written for SSE subscribers
    const wsARealtime = await harness.db.uow.run((repos) =>
      repos.realtimeEvents.listAfterPosition({
        workspaceId: wsId,
        watermarkTxid: "0",
        watermarkSeq: 0,
        pendingTxids: [],
        limit: 100,
      }),
    );
    const aliceMemberEventsWsA = wsARealtime.events.filter(
      (ev) => ev.eventType === "workspace.member.updated" && ev.targetId === alice.userId,
    );
    expect(
      aliceMemberEventsWsA.some((ev) => ev.payload.reason === "profile_updated"),
    ).toBe(true);
    expect(
      aliceMemberEventsWsA.some((ev) => ev.payload.reason === "out_of_office_updated"),
    ).toBe(true);

    const wsBRealtime = await harness.db.uow.run((repos) =>
      repos.realtimeEvents.listAfterPosition({
        workspaceId: wsBId,
        watermarkTxid: "0",
        watermarkSeq: 0,
        pendingTxids: [],
        limit: 100,
      }),
    );
    expect(
      wsBRealtime.events.some(
        (ev) =>
          ev.eventType === "workspace.member.updated" &&
          ev.targetId === alice.userId &&
          ev.payload.reason === "out_of_office_updated",
      ),
    ).toBe(true);
  });

  it("propagates correlation IDs / traceparent, exports OTLP HTTP telemetry, keeps Collector outages isolated, and survives backup/restore", async () => {
    const collectorRequests: Array<{ url: string; body: Record<string, unknown> }> = [];
    let failCollector = false;
    const collector = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        if (failCollector) {
          res.statusCode = 503;
          res.end(JSON.stringify({ error: "unavailable" }));
          return;
        }
        try {
          collectorRequests.push({
            url: req.url ?? "/",
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>,
          });
        } catch {
          // ignore
        }
        res.statusCode = 200;
        res.end(JSON.stringify({ partialSuccess: {} }));
      });
    });
    await new Promise<void>((resolve) => collector.listen(0, "127.0.0.1", resolve));
    const port = (collector.address() as { port: number }).port;
    cleanups.push(() => new Promise((resolve) => collector.close(() => resolve())));

    const telemetry = createOtelTelemetry({
      enabled: true,
      serviceName: "prood-contract-server",
      tracesEndpoint: `http://127.0.0.1:${port}/v1/traces`,
      metricsEndpoint: `http://127.0.0.1:${port}/v1/metrics`,
      exportIntervalMs: 60_000,
      sampleRate: 1,
    });
    cleanups.push(() => telemetry.shutdown!());

    const harness = await createHarness({ telemetry });
    const incomingTraceparent = "00-11223344556677889900aabbccddeeff-0011223344556677-01";
    const alice = await signUpUser(harness, "otel-alice@example.com", "Otel Alice", true);

    const me = await httpJson<MeResponse>(
      harness.app,
      alice.jar,
      "GET",
      "/api/v1/me/profile",
      undefined,
      {
        "x-correlation-id": "cor_req_987",
        traceparent: incomingTraceparent,
      },
    );
    expect(me.status).toBe(200);
    expect(me.headers.get("x-correlation-id")).toBe("cor_req_987");
    expect(me.headers.get("traceparent")).toMatch(
      /^00-11223344556677889900aabbccddeeff-[0-9a-f]{16}-01$/,
    );

    // Worker outbox + telemetry resilience even when Collector returns 503
    const outboxDelivered: OutboxEventRecord[] = [];
    const worker = createProodWorker({
      uow: harness.db.uow,
      telemetry,
      outboxDispatcher: async (event) => {
        outboxDelivered.push(event);
      },
    });
    await httpJson<UserProfileResponse>(
      harness.app,
      alice.jar,
      "PATCH",
      "/api/v1/me/profile",
      {
        expectedUpdatedAt: (await httpJson<{profile: {updatedAt: string}}>(
          harness.app, alice.jar, "GET", "/api/v1/me/profile",
        )).data.profile.updatedAt, title: "SRE" },
    );

    await telemetry.flush!();
    expect(collectorRequests.some((r) => r.url === "/v1/traces")).toBe(true);
    expect(collectorRequests.some((r) => r.url === "/v1/metrics")).toBe(true);

    // Simulate Collector outage; outbox delivery & HTTP endpoints must continue working 100%
    failCollector = true;
    await worker.runOutboxBatchOnce();
    expect(outboxDelivered.some((e) => e.eventType === "user.profile.updated")).toBe(true);
    await expect(telemetry.flush!()).resolves.toBeUndefined();

    const healthDuringOutage = await httpJson<{ status: string }>(
      harness.app,
      null,
      "GET",
      "/healthz",
    );
    expect(healthDuringOutage.status).toBe(200);
    expect((await worker.getMetrics()).telemetry?.enabled).toBe(true);

    // SQLite encrypted backup & restore roundtrip verification for v43 profile & OOO tables
    if (harness.driver === "sqlite" && harness.sqlitePath) {
      const wsRes = await httpJson<CreateWorkspaceResponse>(
        harness.app,
        alice.jar,
        "POST",
        "/api/v1/workspaces",
        { slug: "backup-v43", name: "Backup V43" },
      );
      const bob = await signUpUser(harness, "otel-bob@example.com", "Otel Bob");
      await httpJson(
        harness.app,
        alice.jar,
        "POST",
        `/api/v1/workspaces/${wsRes.data.workspace.id}/members`,
        { userId: bob.userId, role: "member" },
      );
      await httpJson(
        harness.app,
        alice.jar,
        "PUT",
        "/api/v1/me/out-of-office",
        {
        expectedUpdatedAt: (await httpJson<{profile: {updatedAt: string}}>(
          harness.app, alice.jar, "GET", "/api/v1/me/profile",
        )).data.profile.updatedAt,
          enabled: true,
          message: "Backup preserved OOO",
          workspaceId: wsRes.data.workspace.id,
          delegateApprovalsToUserId: bob.userId,
        },
      );

      const dir = mkdtempSync(join(tmpdir(), "prood-v43-backup-"));
      extraTempDirs.push(dir);
      const backupFile = join(dir, "backup.enc");
      const restoreFile = join(dir, "restored.sqlite");
      const key = parseBackupKeyMaterial(Buffer.alloc(32, 7).toString("base64"));

      await backupSqliteDatabase({
        sourcePath: harness.sqlitePath,
        outputPath: backupFile,
        encryptionKey: key,
        clock: harness.clock,
      });
      await restoreSqliteDatabase({
        inputPath: backupFile,
        targetPath: restoreFile,
        decryptionKey: key,
      });

      const restoredDb = createSqliteDatabase({ filePath: restoreFile });
      cleanups.push(() => restoredDb.close());
      await restoredDb.migrate();
      const restoredUser = await restoredDb.uow.run((repos) =>
        repos.users.findById(alice.userId),
      );
      const restoredLinks = await restoredDb.uow.run((repos) =>
        repos.users.listOooDelegationLinksByUser!(alice.userId),
      );
      expect(restoredUser?.title).toBe("SRE");
      expect(restoredUser?.oooEnabled).toBe(true);
      expect(restoredUser?.oooMessage).toBe("Backup preserved OOO");
      expect(restoredLinks).toHaveLength(1);
    }
  });
});
