import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSystemIdGenerator,
  type AuditLogReaderPort,
} from "@prood/application";
import {
  MCP_READ_SCOPE,
  type ApiErrorResponse,
  type CreateWorkspaceResponse,
  type DbDriverKind,
  type InstanceSignupPolicyResponse,
  type MeResponse,
  type ProjectResponse,
} from "@prood/contracts";
import {
  type ProjectId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp, createNodeAppListener } from "@prood/server";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const AUTH_SECRET = "prood-stage2-hardening-test-secret-32chars!";
const PASSWORD = "Stage2HardeningPassword123!";
const FIXED_NOW = new Date("2026-12-01T12:00:00.000Z");

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function createIsolatedDb(): Promise<KyselyBackedDatabaseClient> {
  if (targetDb === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-stage2-hardening-"));
    const client = createSqliteDatabase({
      filePath: join(dir, "prood.sqlite"),
      busyTimeoutMs: 5000,
      maxRetryAttempts: 6,
      retryBaseDelayMs: 25,
    });
    cleanups.push(async () => {
      await client.close();
      rmSync(dir, { recursive: true, force: true });
    });
    await client.migrate();
    return client;
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL must be set when PROOD_TEST_DB=postgres");
  }
  const schema = `prood_s2h_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  await createPostgresSchema(connectionString, schema);
  const client = createPostgresDatabase({
    connectionString,
    schema,
    maxRetryAttempts: 6,
    retryBaseDelayMs: 25,
  });
  cleanups.push(async () => {
    await client.close();
    await dropPostgresSchema(connectionString, schema);
  });
  await client.migrate();
  return client;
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
  size(): number {
    return this.cookies.size;
  }
}

interface RevokeCall {
  workspaceId: WorkspaceId;
  projectId?: ProjectId;
  actorUserId: UserId;
}

async function startHardeningServer(
  db: KyselyBackedDatabaseClient,
  options?: {
    maxUnauthenticatedClients?: number;
    maxRegistrationsPerWindow?: number;
    failAuditRevoke?: boolean;
  },
) {
  const idGenerator = createSystemIdGenerator();
  const clock = { now: () => new Date(FIXED_NOW.getTime()) };
  const httpServer: HttpServer = createServer();
  await new Promise<void>((resolveListen) =>
    httpServer.listen(0, "127.0.0.1", resolveListen),
  );
  const address = httpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected ephemeral TCP port");
  }
  const baseURL = `http://127.0.0.1:${address.port}`;
  cleanups.push(async () => {
    await new Promise<void>((resolveClose) => {
      httpServer.close(() => resolveClose());
      httpServer.closeAllConnections?.();
    });
  });

  const revokeCalls: RevokeCall[] = [];
  const auditLog: AuditLogReaderPort = {
    viewerTokenTtlSeconds: 300,
    async searchProjectScope() {
      return { events: [], hasMore: false, nextCursor: null };
    },
    async searchWorkspaceScope() {
      return { events: [], hasMore: false, nextCursor: null };
    },
    async revokeViewerSessions(input) {
      revokeCalls.push(input);
      if (options?.failAuditRevoke) {
        throw new Error("Retraced temporarily unavailable");
      }
    },
  };

  const auth = createBetterAuthAdapter({
    db,
    baseURL,
    secret: AUTH_SECRET,
    trustedOrigins: [baseURL],
    clock,
    dcrPolicy: {
      maxUnauthenticatedClients: options?.maxUnauthenticatedClients ?? 2,
      maxRegistrationsPerWindow: options?.maxRegistrationsPerWindow ?? 2,
      unusedClientTtlMs: 86_400_000,
    },
  });

  const app = createApp({
    clock,
    dbHealth: db,
    auth,
    uow: db.uow,
    idGenerator,
    trustedOrigins: [baseURL],
    auditLog,
  });
  httpServer.on("request", createNodeAppListener(app));

  async function signIn(email: string, password: string) {
    const jar = new CookieJar();
    const res = await fetch(`${baseURL}/api/auth/sign-in/email`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: baseURL,
      },
      body: JSON.stringify({ email, password }),
    });
    jar.updateFrom(res);
    const body = (await res.json().catch(() => null)) as unknown;
    return { status: res.status, jar, body, headers: res.headers };
  }

  async function apiJson<T>(
    method: string,
    path: string,
    jar?: CookieJar,
    json?: unknown,
  ): Promise<{ status: number; data: T }> {
    const res = await fetch(`${baseURL}${path}`, {
      method,
      headers: {
        origin: baseURL,
        ...(jar ? { cookie: jar.toHeader() } : {}),
        ...(json !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    const text = await res.text();
    return {
      status: res.status,
      data: (text ? JSON.parse(text) : null) as T,
    };
  }

  async function bootstrapAdmin(email: string, displayName: string) {
    // Issue initial bootstrap token directly via DB-backed work use case route setup
    const tokenRes = await db.uow.run(async (repos) => {
      const { createWorkUseCases } = await import("@prood/application");
      return { repos, createWorkUseCases };
    });
    const work = tokenRes.createWorkUseCases({
      uow: db.uow,
      idGenerator,
      clock,
      auth,
    });
    const issued = await work.issueBootstrapToken();
    expect(issued.ok).toBe(true);
    if (!issued.ok) throw new Error("bootstrap token failed");

    const created = await apiJson<{ user: { id: UserId } }>(
      "POST",
      "/api/v1/bootstrap/admin",
      undefined,
      {
        token: issued.data.token,
        email,
        displayName,
        password: PASSWORD,
      },
    );
    expect(created.status).toBe(201);
    const login = await signIn(email, PASSWORD);
    expect(login.status).toBe(200);
    return { userId: created.data.user.id, jar: login.jar, email };
  }

  async function inviteAndAccept(
    adminJar: CookieJar,
    workspaceId: WorkspaceId,
    email: string,
    displayName: string,
    role: "admin" | "member" | "viewer",
  ) {
    const inv = await apiJson<{ token: string }>(
      "POST",
      `/api/v1/workspaces/${workspaceId}/invitations`,
      adminJar,
      { email, role },
    );
    expect(inv.status).toBe(201);
    const acc = await apiJson<{ user: { id: UserId } }>(
      "POST",
      "/api/v1/invitations/accept",
      undefined,
      { token: inv.data.token, displayName, password: PASSWORD },
    );
    expect(acc.status).toBe(201);
    const login = await signIn(email, PASSWORD);
    expect(login.status).toBe(200);
    return { userId: acc.data.user.id, jar: login.jar, email };
  }

  return {
    baseURL,
    auth,
    revokeCalls,
    signIn,
    apiJson,
    bootstrapAdmin,
    inviteAndAccept,
  };
}

describe(`Stage 2 independent review hardening (${targetDb})`, () => {
  it("declines OAuth clients requiring remote services", async () => {
    const server = await startHardeningServer(await createIsolatedDb(), {
      maxUnauthenticatedClients: 5,
      maxRegistrationsPerWindow: 5,
    });
    for (const field of ["jwks_uri", "backchannel_logout_uri"]) {
      const response = await fetch(`${server.baseURL}/api/auth/oauth2/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "remote-services",
          redirect_uris: ["http://127.0.0.1:49152/callback"],
          token_endpoint_auth_method: "none",
          [field]: "https://client.example.org/service",
        }),
      });
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("Remote client services are unsupported");
    }
  });

  it("blocks Authorization header bypass of unauthenticated OAuth DCR limits", async () => {
    const db = await createIsolatedDb();
    const server = await startHardeningServer(db, {
      maxUnauthenticatedClients: 2,
      maxRegistrationsPerWindow: 2,
    });

    const register = (name: string, authHeader?: string) =>
      fetch(`${server.baseURL}/api/auth/oauth2/register`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(authHeader ? { authorization: authHeader } : {}),
        },
        body: JSON.stringify({
          client_name: name,
          redirect_uris: ["http://127.0.0.1:49152/callback"],
          grant_types: ["authorization_code"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
          scope: `openid profile email ${MCP_READ_SCOPE}`,
        }),
      });

    expect([200, 201]).toContain((await register("anon-1")).status);
    expect([200, 201]).toContain((await register("anon-2")).status);

    // Non-Bearer Authorization headers previously bypassed handleUnauthenticatedDcr
    // while @better-auth/oauth-provider silently ignored them and created clients.
    const bypassBasic = await register("bypass-basic", "Basic dGVzdDp0ZXN0");
    expect(bypassBasic.status).toBe(429);

    const bypassCustom = await register("bypass-custom", "Custom spoofed");
    expect(bypassCustom.status).toBe(429);

    const bypassBearer = await register("bypass-bearer", "Bearer invalid-token");
    expect(bypassBearer.status).toBe(429);

    expect(await server.auth.countUnauthenticatedDcrClients!()).toBe(2);
  });

  it("restricts GET /api/v1/admin/settings/signup-policy to instance admins", async () => {
    const db = await createIsolatedDb();
    const server = await startHardeningServer(db);
    const instanceAdmin = await server.bootstrapAdmin(
      "inst-admin@example.com",
      "Instance Admin",
    );

    const wsRes = await server.apiJson<CreateWorkspaceResponse>(
      "POST",
      "/api/v1/workspaces",
      instanceAdmin.jar,
      { name: "Policy WS", slug: "policy-ws" },
    );
    expect(wsRes.status).toBe(201);
    const workspaceId = wsRes.data.workspace.id;

    const wsAdmin = await server.inviteAndAccept(
      instanceAdmin.jar,
      workspaceId,
      "ws-admin@example.com",
      "WS Admin",
      "admin",
    );
    const member = await server.inviteAndAccept(
      instanceAdmin.jar,
      workspaceId,
      "member@example.com",
      "Member",
      "member",
    );
    const viewer = await server.inviteAndAccept(
      instanceAdmin.jar,
      workspaceId,
      "viewer@example.com",
      "Viewer",
      "viewer",
    );

    // Instance admin can read policy
    const allowed = await server.apiJson<InstanceSignupPolicyResponse>(
      "GET",
      "/api/v1/admin/settings/signup-policy",
      instanceAdmin.jar,
    );
    expect(allowed.status).toBe(200);
    expect(allowed.data.policy.signupMode).toBe("invite_only");

    // Non-instance-admins (including workspace admin, member, viewer) are denied with 403
    for (const caller of [wsAdmin, member, viewer]) {
      const denied = await server.apiJson<ApiErrorResponse>(
        "GET",
        "/api/v1/admin/settings/signup-policy",
        caller.jar,
      );
      expect(denied.status).toBe(403);
      expect(denied.data.error.code).toBe("FORBIDDEN");
      const events = await db.kysely.selectFrom("outbox_events")
        .select(["target_type", "target_id", "outcome", "reason_code"])
        .where("event_type", "=", "instance.signup_policy.read.denied")
        .where("actor_user_id", "=", caller.userId).execute();
      expect(events).toEqual([{ target_type: "instance", target_id: null, outcome: "denied", reason_code: "FORBIDDEN" }]);
    }
    const denials = await db.kysely.selectFrom("outbox_events").select("event_id")
      .where("event_type", "=", "instance.signup_policy.read.denied").execute();
    expect(denials).toHaveLength(3);
  });

  it("prevents unauthenticated disabled-user enumeration on sign-in while blocking valid-password disabled logins cleanly", async () => {
    const db = await createIsolatedDb();
    const server = await startHardeningServer(db);
    const admin = await server.bootstrapAdmin(
      "admin-enum@example.com",
      "Admin Enum",
    );

    const wsRes = await server.apiJson<CreateWorkspaceResponse>(
      "POST",
      "/api/v1/workspaces",
      admin.jar,
      { name: "Enum WS", slug: "enum-ws" },
    );
    const workspaceId = wsRes.data.workspace.id;
    const victim = await server.inviteAndAccept(
      admin.jar,
      workspaceId,
      "disabled-victim@example.com",
      "Disabled Victim",
      "member",
    );

    const disableRes = await server.apiJson(
      "POST",
      `/api/v1/workspaces/${workspaceId}/members/${victim.userId}/disable`,
      admin.jar,
      {},
    );
    expect(disableRes.status).toBe(200);

    // Wrong password for disabled user must match nonexistent user (401, NOT 403)
    const wrongForDisabled = await server.signIn(
      victim.email,
      "DefinitelyWrongPassword123!",
    );
    const wrongForUnknown = await server.signIn(
      "nobody-exists@example.com",
      "DefinitelyWrongPassword123!",
    );
    expect(wrongForDisabled.status).toBe(401);
    expect(wrongForUnknown.status).toBe(401);
    expect(wrongForDisabled.status).toBe(wrongForUnknown.status);

    // Valid password for disabled user returns 403 error.userDisabled with NO session cookie or DB session
    const validForDisabled = await server.signIn(victim.email, PASSWORD);
    expect(validForDisabled.status).toBe(403);
    expect(
      (validForDisabled.body as ApiErrorResponse).error.messageKey,
    ).toBe("error.userDisabled");
    expect(validForDisabled.jar.size()).toBe(0);

    const authUser = await db.kysely
      .selectFrom("auth_user")
      .select("id")
      .where("email", "=", victim.email)
      .executeTakeFirstOrThrow();
    const lingeringSessions = await db.kysely
      .selectFrom("auth_session")
      .select("id")
      .where("userId", "=", authUser.id)
      .execute();
    expect(lingeringSessions).toHaveLength(0);

    // Session cookie from before disabling remains rejected
    const meRes = await server.apiJson<MeResponse>(
      "GET",
      "/api/v1/me",
      victim.jar,
    );
    expect(meRes.status).toBe(401);
  });

  it("revokes Retraced viewer sessions on demotion, removal, and disable without failing mutations if Retraced is down", async () => {
    const db = await createIsolatedDb();
    const server = await startHardeningServer(db, { failAuditRevoke: true });
    const admin = await server.bootstrapAdmin(
      "audit-admin@example.com",
      "Audit Admin",
    );

    const wsRes = await server.apiJson<CreateWorkspaceResponse>(
      "POST",
      "/api/v1/workspaces",
      admin.jar,
      { name: "Audit Revoke WS", slug: "audit-revoke-ws" },
    );
    const workspaceId = wsRes.data.workspace.id;

    const projRes = await server.apiJson<ProjectResponse>(
      "POST",
      `/api/v1/workspaces/${workspaceId}/projects`,
      admin.jar,
      { name: "Scoped Project", visibility: "private", kind: "general" },
    );
    expect(projRes.status).toBe(201);
    const projectId = projRes.data.project.id;

    const target = await server.inviteAndAccept(
      admin.jar,
      workspaceId,
      "proj-admin@example.com",
      "Project Admin",
      "member",
    );

    // Grant project admin, then demote -> triggers project-scoped viewer-session revocation
    expect(
      (
        await server.apiJson(
          "POST",
          `/api/v1/projects/${projectId}/members`,
          admin.jar,
          { userId: target.userId, role: "admin" },
        )
      ).status,
    ).toBe(201);

    server.revokeCalls.length = 0;
    const demoteProj = await server.apiJson(
      "PATCH",
      `/api/v1/projects/${projectId}/members/${target.userId}`,
      admin.jar,
      { expectedMembershipVersion: await displayedMembership(server, `/api/v1/projects/${projectId}/members`, admin.jar, target.userId), role: "member" },
    );
    expect(demoteProj.status).toBe(200);
    expect(server.revokeCalls).toContainEqual({
      workspaceId,
      projectId,
      actorUserId: target.userId,
    });

    // Promote back to project admin, then disable user -> revokes workspace & project viewer sessions
    expect(
      (
        await server.apiJson(
          "PATCH",
          `/api/v1/projects/${projectId}/members/${target.userId}`,
          admin.jar,
          { expectedMembershipVersion: await displayedMembership(server, `/api/v1/projects/${projectId}/members`, admin.jar, target.userId), role: "admin" },
        )
      ).status,
    ).toBe(200);

    server.revokeCalls.length = 0;
    const disable = await server.apiJson(
      "POST",
      `/api/v1/workspaces/${workspaceId}/members/${target.userId}/disable`,
      admin.jar,
      {},
    );
    expect(disable.status).toBe(200);
    expect(server.revokeCalls).toContainEqual({
      workspaceId,
      actorUserId: target.userId,
    });
    expect(server.revokeCalls).toContainEqual({
      workspaceId,
      projectId,
      actorUserId: target.userId,
    });

    // Re-enable and remove from workspace -> revokes workspace & project viewer sessions
    expect(
      (
        await server.apiJson(
          "POST",
          `/api/v1/workspaces/${workspaceId}/members/${target.userId}/enable`,
          admin.jar,
          {},
        )
      ).status,
    ).toBe(200);

    server.revokeCalls.length = 0;
    const removeWs = await server.apiJson(
      "DELETE",
      `/api/v1/workspaces/${workspaceId}/members/${target.userId}?expectedMembershipVersion=${encodeURIComponent(await displayedMembership(server, `/api/v1/workspaces/${workspaceId}/members`, admin.jar, target.userId))}`,
      admin.jar,
    );
    expect(removeWs.status).toBe(200);
    expect(server.revokeCalls).toContainEqual({
      workspaceId,
      actorUserId: target.userId,
    });
    expect(server.revokeCalls).toContainEqual({
      workspaceId,
      projectId,
      actorUserId: target.userId,
    });
  });
});


async function displayedMembership(server: Awaited<ReturnType<typeof startHardeningServer>>, path: string, jar: CookieJar, id: string) {
  type Members = { members: { userId: string; membershipVersion?: string }[] };
  const response = await server.apiJson<Members>("GET", path, jar);
  const version = response.data.members.find(m => m.userId === id)?.membershipVersion;
  if (!version) throw new Error("missing displayed membership");
  return version;
}
