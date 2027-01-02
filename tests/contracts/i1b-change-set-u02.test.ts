import { guardRejectedWrite, approvalTargets } from "./rejected-write.js";
import { grantTestClient } from "../grant-mcp.js";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import {
  createDraflowHostAdapter,
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkflowApprovalUseCases,
  createWorkUseCases,
  PROOD_AGENT_CHANGE_ROUTE_RULE,
  type WorkflowApprovalUseCases,
} from "@prood/application";
import {
  MCP_READ_SCOPE,
  MCP_WRITE_SCOPE,
  type ApprovalRequestDetailResponse,
  type ApprovalSnapshotResponse,
  type ChangeSetRequestResponse,
  type DbDriverKind,
  type ListApprovalRequestsResponse,
  type ListChangeSetRequestsResponse,
  type McpToolErrorPayload,
  type MeResponse,
  type TaskDto,
} from "@prood/contracts";
import type { UserId, WorkspaceId } from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createProodMcpServer } from "@prood/integration-mcp-sdk";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import { enableExampleDomainSignups } from "./v12-helpers.js";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
  exportPostgresSchemaSnapshot,
  importPostgresSchemaSnapshot,
} from "@prood/persistence-postgres";
import {
  backupSqliteDatabase,
  createSqliteDatabase,
  restoreSqliteDatabase,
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

const AUTH_SECRET = "prood-i1b-04-u02-test-secret-at-least-32-chars";
const signal = () => new AbortController().signal;
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

interface IsolatedDb {
  client: KyselyBackedDatabaseClient;
  dir: string;
  sqlitePath?: string;
  pgSchema?: string;
}

async function createIsolatedDb(): Promise<IsolatedDb> {
  const dir = mkdtempSync(join(tmpdir(), "prood-i1b-04-"));
  if (targetDb === "sqlite") {
    const sqlitePath = join(dir, "prood.sqlite");
    const client = createSqliteDatabase({ filePath: sqlitePath });
    await client.migrate();
    cleanups.push(async () => {
      await client.close();
      rmSync(dir, { recursive: true, force: true });
    });
    return { client, dir, sqlitePath };
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is required when PROOD_TEST_DB=postgres");
  }
  const pgSchema = `prood_i1b_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  await createPostgresSchema(url, pgSchema);
  const client = createPostgresDatabase({ connectionString: url, schema: pgSchema });
  await client.migrate();
  cleanups.push(async () => {
    await client.close();
    await dropPostgresSchema(url, pgSchema);
    rmSync(dir, { recursive: true, force: true });
  });
  return { client, dir, pgSchema };
}

class CookieJar {
  private cookies = new Map<string, string>();

  updateFrom(res: Response): void {
    for (const raw of res.headers.getSetCookie()) {
      const first = raw.split(";")[0];
      if (!first) continue;
      const eq = first.indexOf("=");
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const val = first.slice(eq + 1).trim();
      if (val === "") this.cookies.delete(name);
      else this.cookies.set(name, val);
    }
  }

  toHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
}

function createPkcePair() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

async function startHarnessServer(
  db: KyselyBackedDatabaseClient,
  clock: { now: () => Date },
) {
  await enableExampleDomainSignups(db);
  const httpServer: HttpServer = createServer();
  await new Promise<void>((resolveListen) => {
    httpServer.listen(0, "127.0.0.1", () => resolveListen());
  });
  cleanups.push(
    () =>
      new Promise<void>((resolveClose, rejectClose) => {
        httpServer.closeAllConnections?.();
        httpServer.close((err) => (err ? rejectClose(err) : resolveClose()));
      }),
  );

  const address = httpServer.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind ephemeral HTTP port");
  }
  const baseURL = `http://127.0.0.1:${address.port}`;
  const mcpResource = `${baseURL}/mcp`;
  const idGenerator = createSystemIdGenerator();
  const realtimeHub = createRealtimeHub();
  const auth = createBetterAuthAdapter({
    db,
    secret: AUTH_SECRET,
    baseURL,
    trustedOrigins: [baseURL],
    mcpResource,
  });
  const workUseCases = createWorkUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
    auth,
  });
  const workflowApprovals: WorkflowApprovalUseCases =
    createWorkflowApprovalUseCases({
      uow: db.uow,
      idGenerator,
      clock,
      realtimeHub,
    });
  const mcpHandler = createProodMcpServer({
    resource: mcpResource,
    tokenVerifier: auth,
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
    workflowApprovals,
    trustedOrigins: [baseURL],
  });
  cleanups.push(async () => {
    await mcpHandler.close?.();
  });

  const app = createApp({
    clock,
    dbHealth: db,
    auth,
    uow: db.uow,
    idGenerator,
    mcpAuth: auth,
    mcpHandler,
    trustedOrigins: [baseURL],
    realtimeHub,
    workflowApprovals,
  });
  mountWebShellAssets(app, resolve(process.cwd(), "apps/web/dist"));
  httpServer.on("request", createNodeAppListener(app));

  async function signUpUser(email: string, name: string) {
    const jar = new CookieJar();
    const res = await fetch(`${baseURL}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: baseURL },
      body: JSON.stringify({
        email,
        password: "i1b-test-password-123",
        name,
      }),
    });
    expect(res.status).toBe(200);
    jar.updateFrom(res);
    const meRes = await fetch(`${baseURL}/api/v1/me`, {
      headers: { cookie: jar.toHeader() },
    });
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as MeResponse;
    return { jar, userId: me.user.id, email: me.user.email };
  }

  async function webFetch(
    jar: CookieJar,
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<Response> {
    return fetch(`${baseURL}${path}`, {
      method: init.method ?? "GET",
      headers: {
        origin: baseURL,
        cookie: jar.toHeader(),
        ...(init.body !== undefined
          ? { "content-type": "application/json" }
          : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  }

  async function issueOAuthAccessToken(jar: CookieJar, scope: string) {
    const redirectUri = "http://127.0.0.1:49155/callback";
    const asMeta = (await (
      await fetch(`${baseURL}/.well-known/oauth-authorization-server`)
    ).json()) as {
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
    };
    const regRes = await fetch(asMeta.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "Prood Agent Client",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        scope,
      }),
    });
    expect(regRes.status).toBe(201);
    const clientReg = (await regRes.json()) as { client_id: string };
    await grantTestClient(db.uow, clientReg.client_id);

    const { verifier, challenge } = createPkcePair();
    const state = randomBytes(12).toString("hex");
    const authUrl = new URL(asMeta.authorization_endpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientReg.client_id);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("scope", scope);
    authUrl.searchParams.set("resource", mcpResource);
    authUrl.searchParams.set("state", state);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");

    const authRes = await fetch(authUrl.toString(), {
      method: "GET",
      headers: { accept: "text/html", cookie: jar.toHeader() },
      redirect: "manual",
    });
    jar.updateFrom(authRes);
    const location =
      authRes.status === 200
        ? ((await authRes.json()) as { url?: string }).url
        : authRes.headers.get("location");
    expect(location).toBeTruthy();

    const redirectTarget = new URL(location!, baseURL);
    let code = redirectTarget.searchParams.get("code");
    if (!code) {
      const consentRes = await fetch(`${baseURL}/api/auth/oauth2/consent`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: baseURL,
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

    const tokenRes = await fetch(asMeta.token_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: code!,
        redirect_uri: redirectUri,
        client_id: clientReg.client_id,
        code_verifier: verifier,
        resource: mcpResource,
      }).toString(),
    });
    expect(tokenRes.status).toBe(200);
    const tokenJson = (await tokenRes.json()) as { access_token: string };
    return { accessToken: tokenJson.access_token, clientId: clientReg.client_id };
  }

  async function connectMcpClient(accessToken: string) {
    const client = new Client(
      { name: "i1b-test-client", version: "1.0.0" },
      { capabilities: {} },
    );
    const transport = new StreamableHTTPClientTransport(new URL(mcpResource), {
      requestInit: {
        headers: {
          authorization: `Bearer ${accessToken}`,
        },
      },
    });
    await client.connect(transport);
    cleanups.push(async () => {
      await transport.close().catch(() => undefined);
    });
    return client;
  }

  return {
    baseURL,
    idGenerator,
    workUseCases,
    workflowApprovals,
    signUpUser,
    webFetch,
    issueOAuthAccessToken,
    connectMcpClient,
  };
}

function parseMcpJson<T>(res: { content: Array<{ type: string; text?: string }> }): T {
  const first = res.content[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") {
    throw new Error("Expected text MCP response");
  }
  return JSON.parse(first.text) as T;
}

describe(`I1b-04 Agent Change Set & U-02 Contracts (${targetDb})`, () => {
  it("requests a multi-field change set via MCP, freezes immutable snapshot, routes via agent-change.route, approves on reviewer step, and applies atomically", async () => {
    const { client: db, dir, sqlitePath, pgSchema } = await createIsolatedDb();
    const clock = { now: () => new Date() };
    const harness = await startHarnessServer(db, clock);

    const requester = await harness.signUpUser("i1b-req@example.com", "Requester Alice");
    const approver = await harness.signUpUser("i1b-app@example.com", "Approver Bob");
    const outsider = await harness.signUpUser("i1b-out@example.com", "Member Carol");
    const foreign = await harness.signUpUser("i1b-for@example.com", "Foreign Dan");

    await db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(
        requester.userId,
        true,
        clock.now().toISOString(),
      );
    });
    const reqActor = {
      userId: requester.userId,
      actorType: "user" as const,
      channel: "web" as const,
    };
    const wsRes = await harness.workUseCases.createWorkspace(reqActor, {
      slug: `i1b-ws-${Date.now()}`,
      name: "I1b ChangeSet WS",
    });
    expect(wsRes.ok).toBe(true);
    if (!wsRes.ok) throw new Error("workspace create failed");
    const wsId = wsRes.data.workspace.id;

    // Add approver & outsider as workspace members
    await db.uow.run(async (repos) => {
      for (const uid of [approver.userId, outsider.userId]) {
        await repos.memberships.create({
          id: harness.idGenerator.next("mbr"),
          workspaceId: wsId,
          userId: uid,
          role: "member",
          createdAt: clock.now().toISOString(),
        });
      }
    });

    const projRes = await harness.workUseCases.createProject(reqActor, wsId, {
      name: "Agent Ops",
      kind: "general",
      visibility: "workspace",
    });
    expect(projRes.ok).toBe(true);
    if (!projRes.ok) throw new Error("project create failed");
    const projectId = projRes.data.project.id;
    const statuses = await db.uow.run((repos) =>
      repos.statuses.listByProject(projectId),
    );
    const todoStatus = statuses.find((s) => s.category === "todo")!;
    const doneStatus = statuses.find((s) => s.category === "done")!;

    const tasks: TaskDto[] = [];
    for (let i = 1; i <= 5; i += 1) {
      const tRes = await harness.workUseCases.createTask(reqActor, projectId, {
        title: `Agent Target ${i}`,
        statusId: todoStatus.id,
        dueOn: "2027-04-10",
      });
      expect(tRes.ok).toBe(true);
      if (tRes.ok) tasks.push(tRes.data.task);
    }

    // Seed both policies from I1b spec (synthetic approvers without requester)
    await harness.workflowApprovals.upsertPolicy({
      workspaceId: wsId,
      policyId: "agent-change.workspace-admin",
      revision: 1,
      mode: "single",
      approvalMs: 86_400_000,
      approvers: [approver.userId],
    });
    await harness.workflowApprovals.upsertPolicy({
      workspaceId: wsId,
      policyId: "agent-change.project-lead",
      revision: 1,
      mode: "single",
      approvalMs: 86_400_000,
      approvers: [outsider.userId],
    });

    // OAuth read-only token must fail prood:write scope check on request_task_change_set
    const readOAuth = await harness.issueOAuthAccessToken(
      requester.jar,
      MCP_READ_SCOPE,
    );
    const readMcp = await harness.connectMcpClient(readOAuth.accessToken);
    await expect(
      readMcp.callTool({
        name: "request_task_change_set",
        arguments: { idempotencyKey: "test-retry-2",
          workspaceId: wsId,
          changes: [{ taskId: tasks[0]!.id, dueOn: "2027-04-20" }],
        },
      }),
    ).rejects.toThrow(/insufficient_scope|prood:write/);

    // OAuth prood:write token delegated by requester
    const writeOAuth = await harness.issueOAuthAccessToken(
      requester.jar,
      MCP_WRITE_SCOPE,
    );
    const writeMcp = await harness.connectMcpClient(writeOAuth.accessToken);

    const foreignOAuth = await harness.issueOAuthAccessToken(foreign.jar, MCP_WRITE_SCOPE);
    const foreignClient = await harness.connectMcpClient(foreignOAuth.accessToken);
    const verifyForeignChange = await guardRejectedWrite(db, approvalTargets, {
      workspace_id: wsId, event_type: "changeSet.request.denied", channel: "api",
      actor_user_id: foreign.userId, target_id: tasks[0]!.id, reason_code: "FORBIDDEN",
    });
    const refused = await foreignClient.callTool({
      name: "request_task_change_set",
      arguments: { workspaceId: wsId, idempotencyKey: "foreign-change-set",
        changes: [{ taskId: tasks[0]!.id, dueOn: "2027-04-20" }] },
    });
    expect(refused.isError).toBe(true);
    await verifyForeignChange();
    const audit = () => db.uow.run(repos => repos.outbox.listByWorkspace(wsId));
    expect((await audit()).filter(e => e.eventType === "changeSet.request.denied")).toEqual([
      expect.objectContaining({ actorUserId: foreign.userId, outcome: "denied", reasonCode: "FORBIDDEN" }),
    ]);

    // Invalid requests: duplicate task, empty array, 21 items -> error, nothing queued
    const dupRes = await writeMcp.callTool({
      name: "request_task_change_set",
      arguments: { idempotencyKey: "test-retry-1",
        workspaceId: wsId,
        changes: [
          { taskId: tasks[0]!.id, dueOn: "2027-04-20" },
          { taskId: tasks[0]!.id, dueOn: "2027-04-21" },
        ],
      },
    });
    expect(dupRes.isError).toBe(true);

    const emptyRes = await writeMcp.callTool({
      name: "request_task_change_set",
      arguments: { idempotencyKey: "test-retry-0",
        workspaceId: wsId,
        changes: [],
      },
    });
    expect(emptyRes.isError).toBe(true);

    // Valid 5-task change set touching status, assignee, and dueOn; held pending!
    const callArgs = {
      workspaceId: wsId,
      reason: "Bulk triage sprint dates and owners",
      idempotencyKey: "cs-req-5",
      changes: [
        {
          taskId: tasks[0]!.id,
          statusId: doneStatus.id,
          assigneeId: approver.userId,
          dueOn: "2027-04-25",
        },
        { taskId: tasks[1]!.id, statusId: doneStatus.id },
        { taskId: tasks[2]!.id, assigneeId: outsider.userId },
        { taskId: tasks[3]!.id, dueOn: "2027-04-28" },
        { taskId: tasks[4]!.id, dueOn: "2027-04-30" },
      ],
    };
    const { idempotencyKey: _key, ...withoutKey } = callArgs;
    for (const args of [
      withoutKey,
      { ...callArgs, changes: [{ ...callArgs.changes[0], dueDate: "2027-04-26" }] },
    ]) {
      const rejected = await writeMcp.callTool({
        name: "request_task_change_set", arguments: args,
      });
      expect(rejected.isError).toBe(true);
    }
    const submitChange = async () => {
      const result = await writeMcp.callTool({ name: "request_task_change_set", arguments: callArgs });
      expect(result.isError).not.toBe(true);
      return parseMcpJson<ChangeSetRequestResponse>(result as { content: Array<{ type: string; text?: string }> });
    };
    const pair = await Promise.all([submitChange(), submitChange()]);
    expect(pair.map(r => r.idempotentReplay).sort()).toEqual([false, true]);
    expect(pair[0].request.operationId).toBe(pair[1].request.operationId);
    const createdPayload = pair.find(r => !r.idempotentReplay)!;
    expect(createdPayload.idempotentReplay).toBe(false);
    expect(createdPayload.request.status).toBe("pending");
    expect(createdPayload.request.agent).toBe(writeOAuth.clientId);
    expect(createdPayload.request.requesterUserId).toBe(requester.userId);
    expect(createdPayload.request.targetCount).toBe(5);
    expect(createdPayload.request.immutableSnapshotRef).toMatch(/^asn_/);
    expect(createdPayload.request.snapshotDigest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const opId = createdPayload.request.operationId;
    const snapshotRef = createdPayload.request.immutableSnapshotRef!;

    // Idempotent replay via MCP returns the same operationId
    const mcpReplay = await writeMcp.callTool({
      name: "request_task_change_set",
      arguments: callArgs,
    });
    expect(mcpReplay.isError).not.toBe(true);
    const replayPayload = parseMcpJson<ChangeSetRequestResponse>(mcpReplay as { content: Array<{ type: string; text?: string }> });
    expect(replayPayload.idempotentReplay).toBe(true);
    expect(replayPayload.request.operationId).toBe(opId);

    // Different args with same idempotencyKey -> 409 conflict error
    const mcpConflict = await writeMcp.callTool({
      name: "request_task_change_set",
      arguments: {
        ...callArgs,
        reason: "Different reason",
      },
    });
    expect(mcpConflict.isError).toBe(true);
    const errPayload = parseMcpJson<McpToolErrorPayload>(mcpConflict as { content: Array<{ type: string; text?: string }> });
    expect(errPayload.error.code).toBe("IDEMPOTENCY_CONFLICT");

    // Tasks must remain unchanged until approved + applied
    const liveTask0 = await db.uow.run((repos) =>
      repos.tasks.findById(tasks[0]!.id),
    );
    expect(liveTask0?.statusId).toBe(todoStatus.id);
    expect(liveTask0?.assigneeId).toBeNull();
    expect(liveTask0?.dueOn).toBe("2027-04-10");

    // Host adapter: resolveRule routes targetCount=5 to workspaceAdmin
    const adapter = createDraflowHostAdapter(
      {
        uow: db.uow,
        idGenerator: harness.idGenerator,
        clock,
      },
      wsId,
    );
    const rule = await adapter.resolveRule({ id: "agent-change.route", revision: 1 }, signal());
    expect(rule).toEqual(PROOD_AGENT_CHANGE_ROUTE_RULE);

    // Claim D-B3 delivery
    const claimed = await adapter.delivery.claim({
      leaseToken: "worker-1",
      leaseMs: 30_000,
    });
    expect(claimed).toBeDefined();
    expect(claimed?.eventType).toBe("operation.requested");
    if (claimed?.eventType === "operation.requested") {
      expect(claimed.payload.operationId).toBe(opId);
      expect(claimed.payload.operationType).toBe("agent.taskChangeSet");
      expect(claimed.payload.facts).toEqual({ targetCount: 5 });
      expect((claimed.payload.subject as { agent: string }).agent).toBe(
        writeOAuth.clientId,
      );
      expect(
        (claimed.payload.subject as { changes: unknown[] }).changes,
      ).toHaveLength(5);
    }
    expect(
      await adapter.delivery.confirm({
        deliveryId: claimed!.deliveryId,
        leaseToken: "worker-1",
        receipt: "run:run-cs-1",
      }),
    ).toBe(true);

    // Create approval on step `reviewer`
    const aprCreated = await adapter.approvals.create(
      {
        tenantId: wsId,
        operationId: opId,
        approvalStepId: "reviewer",
        occurrence: 1,
        policyId: "agent-change.workspace-admin",
        policyRevision: 1,
        runId: "run-cs-1",
        nodeId: "review",
      },
      `apr:${opId}`,
      signal(),
    );
    expect(aprCreated.status).toBe("created");
    if (aprCreated.status !== "created") throw new Error("expected created");
    const requestId = aprCreated.requestId;

    // U-02 HTTP authorization: outsider & foreign cannot read request detail or snapshot
    const wsQuery = `?workspaceId=${encodeURIComponent(wsId)}`;
    expect(
      (
        await harness.webFetch(
          foreign.jar,
          `/api/v1/approval-requests/${encodeURIComponent(requestId)}${wsQuery}`,
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await harness.webFetch(
          outsider.jar,
          `/api/v1/approval-requests/${encodeURIComponent(requestId)}${wsQuery}`,
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await harness.webFetch(
          outsider.jar,
          `/api/v1/approval-snapshots/${encodeURIComponent(snapshotRef)}${wsQuery}`,
        )
      ).status,
    ).toBe(403);

    const snapshotDenial = await db.kysely.selectFrom("outbox_events").selectAll()
      .where("event_type", "=", "approval.snapshot.read.denied").executeTakeFirstOrThrow();
    expect(snapshotDenial).toMatchObject({
      actor_user_id: outsider.userId, target_id: snapshotRef, reason_code: "FORBIDDEN", outcome: "denied",
    });
    expect(JSON.parse(snapshotDenial.payload_json)).toEqual({
      schemaVersion: 1, workspaceId: wsId, actorUserId: outsider.userId, snapshotId: snapshotRef,
    });

    // Approver sees change set in pending approval-requests + detail + snapshot
    const inboxListRes = await harness.webFetch(
      approver.jar,
      `/api/v1/approval-requests${wsQuery}`,
    );
    expect(inboxListRes.status).toBe(200);
    const inboxListJson =
      (await inboxListRes.json()) as ListApprovalRequestsResponse;
    expect(inboxListJson.items).toHaveLength(1);
    expect(inboxListJson.items[0]).toMatchObject({
      requestId,
      operationId: opId,
      operationType: "agent.taskChangeSet",
      agent: writeOAuth.clientId,
      targetCount: 5,
      immutableSnapshotRef: snapshotRef,
    });

    const detailRes = await harness.webFetch(
      approver.jar,
      `/api/v1/approval-requests/${encodeURIComponent(requestId)}${wsQuery}`,
    );
    expect(detailRes.status).toBe(200);
    const detailJson = (await detailRes.json()) as ApprovalRequestDetailResponse;
    expect(detailJson.approval.immutableSnapshotRef).toBe(snapshotRef);
    expect(detailJson.approval.snapshot?.payload.changes).toHaveLength(5);
    expect(detailJson.approval.snapshot?.payload.changes[0]?.fields).toEqual([
      expect.objectContaining({
        field: "status",
        before: todoStatus.name,
        after: doneStatus.name,
      }),
      expect.objectContaining({
        field: "assignee",
        before: null,
        after: "Approver Bob",
      }),
      expect.objectContaining({
        field: "dueOn",
        before: "2027-04-10",
        after: "2027-04-25",
      }),
    ]);

    // Requester (delegator) and outsider cannot approve via HTTP
    expect(
      (
        await harness.webFetch(
          requester.jar,
          `/api/v1/approval-requests/${encodeURIComponent(requestId)}/answer${wsQuery}`,
          { method: "POST", body: { answer: "approve", requestKey: "rk-req" } },
        )
      ).status,
    ).toBe(403);

    // Approver approves
    const ansRes = await harness.webFetch(
      approver.jar,
      `/api/v1/approval-requests/${encodeURIComponent(requestId)}/answer${wsQuery}`,
      { method: "POST", body: { answer: "approve", requestKey: "rk-bob" } },
    );
    expect(ansRes.status).toBe(200);
    const ansJson = (await ansRes.json()) as {
      status: string;
      result: string;
      receiptId: string;
      immutableSnapshotRef: string;
    };
    expect(ansJson).toMatchObject({
      status: "accepted",
      result: "approved",
      immutableSnapshotRef: snapshotRef,
    });

    // Receipt includes immutableSnapshotRef
    const receipt = await harness.workflowApprovals.getReceipt(wsId, requestId);
    expect(receipt?.immutableSnapshotRef).toBe(snapshotRef);
    expect(receipt?.receiptId).toBe(ansJson.receiptId);

    const reader = {
      organization: wsId,
      receipt: () => ({ eventKey: claimed!.eventId, revision: 1 }),
      replayDecision: async () => ({
        status: "matched" as const, revision: 1, comparedRevision: 1,
        differences: [], privateEvidence: "must not leave the host",
      }),
    };
    const verify = harness.workflowApprovals.verifyDraflowDecision;
    expect(await verify(reqActor, wsId, reader, "run-cs-1")).toEqual({
      status: "matched", revision: 1, comparedRevision: 1, differences: [],
    });
    expect(await verify(reqActor, wsId, reader, "unconfirmed")).toEqual({
      status: "unavailable", reason: "missing",
    });
    expect(await verify(reqActor, wsId, reader, "run-cs-1", 2)).toEqual({
      status: "unavailable", reason: "integrity",
    });

    // Mutate task 0's description (unrelated field) -> should NOT block apply
    await harness.workUseCases.updateTask(reqActor, tasks[0]!.id, {
      description: "Non-subject note update",
    });

    // A timeout after all writes have been staged must leave the command
    // uncommitted. A retry with the same id must still be able to apply it.
    const controller = new AbortController();
    const timedOut = createDraflowHostAdapter({
      uow: db.uow,
      clock,
      idGenerator: harness.idGenerator,
      faultHooks: { beforeCommit: () => controller.abort() },
    }, wsId);
    const command = {
      type: "apply", commandId: "cmd-apply-cs-1", operationId: opId, input: {},
    } as const;
    await expect(timedOut.commands.execute(command, controller.signal))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(await adapter.commands.result(command, signal())).toEqual({ status: "unknown" });
    const rolledBack = await db.uow.run(async (repos) =>
      Promise.all(tasks.map((task) => repos.tasks.findById(task.id))),
    );
    expect(rolledBack.every((task) => task?.subjectContentVersion === 1)).toBe(true);

    // Execute host command `apply`
    const simultaneous = await Promise.all([0, 1].map(() => adapter.commands.execute(command, signal())));
    for (const outcome of simultaneous) {
      expect(outcome).toMatchObject({ status: "succeeded", data: { appliedCount: 5 } });
    }
    expect(simultaneous.map(r => r.status === "succeeded" && r.replayed).sort()).toEqual([false, true]);
    expect(await adapter.commands.execute(command, signal())).toMatchObject({
      status: "succeeded", replayed: true,
    });
    expect(await adapter.commands.execute({ ...command, input: { changed: true } }, signal()))
      .toEqual({ status: "refused", reason: "conflict" });

    const events = await audit();
    expect(events.filter(e => e.eventType === "changeSet.requested")).toEqual([
      expect.objectContaining({ actorUserId: requester.userId, targetId: opId, outcome: "succeeded" }),
    ]);
    expect(events.filter(e => e.eventType === "task.changeSetApplied" && e.outcome === "succeeded")
      .map(e => e.targetId).sort()).toEqual(tasks.map(t => t.id).sort());

    // Verify all 5 tasks updated atomically and subjectContentVersion bumped
    const afterTasks = await db.uow.run(async (repos) =>
      Promise.all(tasks.map((t) => repos.tasks.findById(t.id))),
    );
    expect(afterTasks[0]).toMatchObject({
      statusId: doneStatus.id,
      assigneeId: approver.userId,
      dueOn: "2027-04-25",
      subjectContentVersion: 2,
    });
    expect(afterTasks[1]).toMatchObject({
      statusId: doneStatus.id,
      subjectContentVersion: 2,
    });
    expect(afterTasks[2]).toMatchObject({
      assigneeId: outsider.userId,
      subjectContentVersion: 2,
    });
    expect(afterTasks[3]).toMatchObject({
      dueOn: "2027-04-28",
      subjectContentVersion: 2,
    });
    expect(afterTasks[4]).toMatchObject({
      dueOn: "2027-04-30",
      subjectContentVersion: 2,
    });

    // Change-set list & detail HTTP endpoints show `applied` and immutable snapshot stays unchanged
    const csListRes = await harness.webFetch(
      requester.jar,
      `/api/v1/change-set-requests${wsQuery}`,
    );
    expect(csListRes.status).toBe(200);
    const csList = (await csListRes.json()) as ListChangeSetRequestsResponse;
    expect(csList.items).toHaveLength(1);
    expect(csList.items[0]?.status).toBe("applied");

    // Rename task 0 and change its due date AFTER apply -> snapshot must remain strictly immutable!
    await harness.workUseCases.updateTask(reqActor, tasks[0]!.id, {
      title: "Renamed Later",
      dueOn: "2027-12-31",
    });
    const snapRes = await harness.webFetch(
      approver.jar,
      `/api/v1/approval-snapshots/${encodeURIComponent(snapshotRef)}${wsQuery}`,
    );
    expect(snapRes.status).toBe(200);
    const snapJson = (await snapRes.json()) as ApprovalSnapshotResponse;
    expect(snapJson.snapshot.snapshotId).toBe(snapshotRef);
    expect(snapJson.snapshot.payload.changes[0]?.taskTitle).toBe(
      "Agent Target 1",
    );
    expect(snapJson.snapshot.payload.changes[0]?.fields[2]).toEqual({
      field: "dueOn",
      before: "2027-04-10",
      after: "2027-04-25",
    });

    // Encrypted backup & restore preserves change set, receipt immutableSnapshotRef, and snapshot
    const key = { kind: "raw-key" as const, keyBytes: new Uint8Array(randomBytes(32)) };
    let restoredDb: KyselyBackedDatabaseClient;
    if (targetDb === "sqlite") {
      const backupPath = join(dir, "cs-bak.enc");
      const restoredPath = join(dir, "cs-restored.sqlite");
      await backupSqliteDatabase({
        sourcePath: sqlitePath!,
        outputPath: backupPath,
        encryptionKey: key,
      });
      await restoreSqliteDatabase({
        inputPath: backupPath,
        targetPath: restoredPath,
        decryptionKey: key,
      });
      restoredDb = createSqliteDatabase({ filePath: restoredPath });
      cleanups.push(() => restoredDb.close());
    } else {
      const url = process.env.DATABASE_URL!;
      const snapshotPath = join(dir, "cs-pg.enc");
      const dstSchema = `prood_i1br_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      await exportPostgresSchemaSnapshot({
        connectionString: url,
        schema: pgSchema!,
        outputPath: snapshotPath,
        encryptionKey: key,
      });
      await createPostgresSchema(url, dstSchema);
      restoredDb = createPostgresDatabase({ connectionString: url, schema: dstSchema });
      cleanups.push(async () => {
        await restoredDb.close();
        await dropPostgresSchema(url, dstSchema);
      });
      await restoredDb.migrate();
      await importPostgresSchemaSnapshot({
        connectionString: url,
        schema: dstSchema,
        inputPath: snapshotPath,
        decryptionKey: key,
      });
    }

    const restoredWorkflow = createWorkflowApprovalUseCases({
      uow: restoredDb.uow,
      idGenerator: harness.idGenerator,
      clock,
    });
    const restoredDetail = await restoredWorkflow.getApprovalRequestDetail(
      { userId: approver.userId, actorType: "user", channel: "web" },
      wsId,
      requestId,
    );
    expect(restoredDetail.ok).toBe(true);
    if (restoredDetail.ok) {
      expect(restoredDetail.data.approval.immutableSnapshotRef).toBe(snapshotRef);
      expect(restoredDetail.data.approval.receipt?.immutableSnapshotRef).toBe(
        snapshotRef,
      );
      expect(restoredDetail.data.approval.snapshot?.contentDigest).toBe(
        snapJson.snapshot.contentDigest,
      );
    }

    // The same operation is silently filtered in a list but audited on explicit access.
    const listPath = "/api/v1/change-set-requests";
    const detailPath = listPath + "/" + encodeURIComponent(opId) + wsQuery;
    expect((await harness.webFetch(outsider.jar, detailPath)).status).toBe(200);
    const privatized = await harness.workUseCases.updateProject(reqActor, projectId, {
      expectedVersion: projRes.data.project.version, visibility: "private",
    });
    expect(privatized.ok).toBe(true);
    const deniedReads = () => db.kysely.selectFrom("outbox_events").selectAll()
      .where("actor_user_id", "=", outsider.userId)
      .where("action", "in", ["changeSet.list", "changeSet.read"]).where("outcome", "=", "denied").execute();
    const filtered = await harness.webFetch(outsider.jar, listPath + wsQuery);
    expect(filtered.status).toBe(200);
    expect(await filtered.json()).toMatchObject({ items: [] });
    expect(await deniedReads()).toHaveLength(0);
    const hidden = await harness.webFetch(outsider.jar, detailPath);
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toEqual({
      contractVersion: 1, error: { code: "NOT_FOUND", messageKey: "error.notFound" },
    });
    const denied = await deniedReads();
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({
      action: "changeSet.read", target_id: opId, reason_code: "FORBIDDEN", workspace_id: wsId,
    });
    expect(JSON.parse(denied[0]!.payload_json)).toEqual({
      schemaVersion: 1, workspaceId: wsId, actorUserId: outsider.userId, operationId: opId,
    });
    const revoked = await db.kysely.deleteFrom("workspace_memberships")
      .where("workspace_id", "=", wsId).where("user_id", "=", requester.userId).executeTakeFirst();
    expect(Number(revoked.numDeletedRows)).toBe(1);
    const verifyRevoked = await guardRejectedWrite(db, approvalTargets, {
      workspace_id: wsId, event_type: "changeSet.request.denied", channel: "api",
      actor_user_id: requester.userId, target_id: tasks[0]!.id, reason_code: "FORBIDDEN",
    });
    const rejected = await writeMcp.callTool({ name: "request_task_change_set", arguments: callArgs });
    expect(rejected.isError).toBe(true);
    await verifyRevoked();
  });

  it.each(["assignee", "due date", "due date reverted", "membership"] as const)("refuses the entire approved change set after a change to %s", async (change) => {
    const { client: db } = await createIsolatedDb();
    const clock = { now: () => new Date(Date.UTC(2027, 4, 1, 9, 0, 0, 0)) };
    const ids = createSystemIdGenerator();
    const work = createWorkUseCases({ uow: db.uow, idGenerator: ids, clock });
    const approvals = createWorkflowApprovalUseCases({
      uow: db.uow,
      idGenerator: ids,
      clock,
    });

    const wsId = ids.next("wks") as WorkspaceId;
    const reqId = ids.next("usr") as UserId;
    const appId = ids.next("usr") as UserId;
    const nowIso = clock.now().toISOString();
    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wsId,
        slug: "i1b-stale-ws",
        name: "Stale WS",
        createdAt: nowIso,
      });
      for (const [uid, role] of [
        [reqId, "admin"],
        [appId, "member"],
      ] as const) {
        await repos.users.create({
          id: uid,
          email: `${uid}@example.test`,
          displayName: uid,
          createdAt: nowIso,
        });
        await repos.memberships.create({
          id: ids.next("mbr"),
          workspaceId: wsId,
          userId: uid,
          role,
          createdAt: nowIso,
        });
      }
    });

    const reqActor = {
      userId: reqId,
      actorType: "user" as const,
      channel: "web" as const,
    };
    const proj = await work.createProject(reqActor, wsId, { name: "Stale Proj" });
    if (!proj.ok) throw new Error("proj failed");
    const t1 = await work.createTask(reqActor, proj.data.project.id, {
      title: "Task One",
      dueOn: "2027-05-10",
    });
    const t2 = await work.createTask(reqActor, proj.data.project.id, {
      title: "Task Two",
      dueOn: "2027-05-11",
    });
    if (!t1.ok || !t2.ok) throw new Error("task failed");

    await approvals.upsertPolicy({
      workspaceId: wsId,
      policyId: "agent-change.project-lead",
      revision: 1,
      mode: "single",
      approvalMs: 86_400_000,
      approvers: [appId],
    });

    const op = await approvals.openChangeSetOperation({
      workspaceId: wsId,
      requesterUserId: reqId,
      agentId: "agent-client-1",
      changes: [
        { taskRef: t1.data.task.id, dueOn: "2027-05-20" },
        { taskRef: t2.data.task.id, assigneeId: appId },
      ],
    });

    const port = approvals.createApprovalPort(wsId);
    const review = {
      tenantId: wsId,
      operationId: op.id,
      approvalStepId: "reviewer",
      occurrence: 1,
      policyId: "agent-change.project-lead",
      policyRevision: 1,
      runId: "r-stale",
      nodeId: "review",
    };
    const controller = new AbortController();
    const interrupted = createDraflowHostAdapter({
      uow: db.uow, idGenerator: ids, clock,
      faultHooks: { beforeCommit: () => controller.abort() },
    }, wsId);
    await expect(interrupted.approvals.create(review, `apr:${op.id}`, controller.signal))
      .rejects.toMatchObject({ name: "AbortError" });
    const created = await port.create(
      review,
      `apr:${op.id}`,
      signal(),
    );
    if (created.status !== "created") throw new Error("expected created");

    if (change === "membership") {
      expect(await approvals.cancelApprovalByActor({ workspaceId: wsId, actorUserId: appId,
        requestId: created.requestId })).toEqual({ status: "denied", reason: "forbidden" });
      expect(await approvals.cancelOperation({ tenantId: wsId, actor: appId, operationId: op.id,
        commandId: "wrong-requester", reason: "withdrawn" })).toMatchObject({ status: "rejected", reason: "forbidden" });
      expect(await port.query(created.requestId, signal())).toMatchObject({ status: "pending" });
    }
    const cancel = new AbortController();
    const canceled = createDraflowHostAdapter({
      uow: db.uow, idGenerator: ids, clock,
      faultHooks: { beforeCommit: () => cancel.abort() },
    }, wsId);
    await expect(canceled.approvals.cancel(created.requestId, "cancel-stale", cancel.signal))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(await port.query(created.requestId, signal())).toMatchObject({ status: "pending" });

    const answer = await approvals.answerApproval({
      workspaceId: wsId,
      actorUserId: appId,
      requestId: created.requestId,
      answer: "approve",
      requestKey: `ans:${created.requestId}`,
    });

    expect(answer).toMatchObject({ status: "accepted", result: "approved" });
    const first = t1.data.task;
    const second = t2.data.task;
    if (change === "membership") {
      await db.uow.run(repos => repos.memberships.deleteByWorkspaceAndUser(wsId, reqId));
    } else if (change === "assignee") {
      expect((await work.updateTask(reqActor, second.id, {
        assigneeId: reqId, expectedVersion: second.version,
      })).ok).toBe(true);
    } else {
      const edit = await work.updateTask(reqActor, first.id, {
        dueOn: "2027-05-12", expectedVersion: first.version,
      });
      if (!edit.ok) throw new Error("Failed to edit approved target");
      if (change === "due date reverted") {
        expect((await work.updateTask(reqActor, first.id, {
          dueOn: first.dueOn, expectedVersion: edit.data.task.version,
        })).ok).toBe(true);
      }
    }
    // Refusal may be recorded, but cannot modify either task or emit a task update.
    const taskState = async () => ({
      tasks: await db.kysely.selectFrom("tasks").selectAll().orderBy("id").execute(),
      updates: await db.kysely.selectFrom("outbox_events").select("event_id")
        .where("event_type", "=", "task.updated").orderBy("event_id").execute(),
    });
    const before = await taskState();
    if (change === "due date reverted") {
      expect(before.tasks.find(row => row.id === first.id)).toMatchObject({
        due_on: first.dueOn, version: first.version + 2,
      });
    }
    const cmdPort = approvals.createHostCommandPort(wsId);
    const outcome = await cmdPort.execute(
      { type: "apply", commandId: "apply-stale", operationId: op.id, input: {} },
      signal(),
    );
    if (change === "membership") {
      expect(outcome).toEqual({ status: "refused", reason: "forbidden" });
      const denied = await db.uow.run(repos => repos.outbox.listByWorkspace(wsId));
      for (const [eventType, actorUserId] of [
        ["approval.cancel.denied", appId], ["operation.cancel.denied", appId],
        ["approval.operation.execute.denied", reqId],
      ]) {
        expect(denied.filter(e => e.eventType === eventType)).toEqual([
          expect.objectContaining({ actorUserId, reasonCode: "FORBIDDEN", outcome: "denied" }),
        ]);
      }
      expect(await taskState()).toEqual(before);
      return;
    }
    expect(outcome).toEqual({ status: "refused", reason: "stale_subject" });

    expect(await taskState()).toEqual(before);
    const [after1, after2] = await db.uow.run(async (repos) => [
      await repos.tasks.findById(first.id),
      await repos.tasks.findById(second.id),
    ]);
    expect(after1?.dueOn).toBe(change === "due date" ? "2027-05-12" : "2027-05-10");
    expect(after2?.assigneeId).toBe(change === "assignee" ? reqId : null);
  });

  it("refuses apply with not_found when purging a non-first target task cascades its change row", async () => {
    const { client: db } = await createIsolatedDb();
    const clock = { now: () => new Date("2027-06-01T09:00:00.000Z") };
    const ids = createSystemIdGenerator();
    const work = createWorkUseCases({ uow: db.uow, idGenerator: ids, clock });
    const approvals = createWorkflowApprovalUseCases({
      uow: db.uow,
      idGenerator: ids,
      clock,
    });

    const wsId = ids.next("wks");
    const reqId = ids.next("usr");
    const appId = ids.next("usr");
    const nowIso = clock.now().toISOString();
    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wsId,
        slug: "i1b-purge-ws",
        name: "Purge WS",
        createdAt: nowIso,
      });
      for (const [uid, role] of [
        [reqId, "admin"],
        [appId, "member"],
      ] as const) {
        await repos.users.create({
          id: uid,
          email: `${uid}@example.test`,
          displayName: uid,
          createdAt: nowIso,
        });
        await repos.memberships.create({
          id: ids.next("mbr"),
          workspaceId: wsId,
          userId: uid,
          role,
          createdAt: nowIso,
        });
      }
    });

    const reqActor = {
      userId: reqId,
      actorType: "user" as const,
      channel: "web" as const,
    };
    const proj = await work.createProject(reqActor, wsId, { name: "Purge Proj" });
    if (!proj.ok) throw new Error("proj failed");
    const t1 = await work.createTask(reqActor, proj.data.project.id, {
      title: "Keep Task",
      dueOn: "2027-06-10",
    });
    const t2 = await work.createTask(reqActor, proj.data.project.id, {
      title: "Purge Target Task",
      dueOn: "2027-06-11",
    });
    if (!t1.ok || !t2.ok) throw new Error("task failed");

    await approvals.upsertPolicy({
      workspaceId: wsId,
      policyId: "agent-change.project-lead",
      revision: 1,
      mode: "single",
      approvalMs: 86_400_000,
      approvers: [appId],
    });

    const op = await approvals.openChangeSetOperation({
      workspaceId: wsId,
      requesterUserId: reqId,
      agentId: "agent-purge-1",
      changes: [
        { taskRef: t1.data.task.id, dueOn: "2027-06-20" },
        { taskRef: t2.data.task.id, dueOn: "2027-06-21" },
      ],
    });

    const port = approvals.createApprovalPort(wsId);
    const created = await port.create(
      {
        tenantId: wsId,
        operationId: op.id,
        approvalStepId: "reviewer",
        occurrence: 1,
        policyId: "agent-change.project-lead",
        policyRevision: 1,
        runId: "r-purge",
        nodeId: "review",
      },
      `apr:${op.id}`,
      signal(),
    );
    if (created.status !== "created") throw new Error("expected created");

    await approvals.answerApproval({
      workspaceId: wsId,
      actorUserId: appId,
      requestId: created.requestId,
      answer: "approve",
      requestKey: `ans:${created.requestId}`,
    });

    // Soft-delete and permanently purge the non-first target task before apply
    const delRes = await work.deleteTask(reqActor, t2.data.task.id, { expectedVersion: t2.data.task.version });
    expect(delRes.ok).toBe(true);
    const purgeRes = await work.purgeTrashItem(
      reqActor,
      wsId,
      "task",
      t2.data.task.id,
    );
    expect(purgeRes.ok).toBe(true);

    const cmdPort = approvals.createHostCommandPort(wsId);
    const outcome = await cmdPort.execute(
      { type: "apply", commandId: "apply-purged", operationId: op.id, input: {} },
      signal(),
    );
    expect(outcome).toEqual({ status: "refused", reason: "not_found" });

    // Task One must remain untouched and operation must not be committed
    const [after1, afterOp] = await db.uow.run(async (repos) => [
      await repos.tasks.findById(t1.data.task.id),
      await repos.approvalOperations.findByWorkspaceAndId(wsId, op.id),
    ]);
    expect(after1?.dueOn).toBe("2027-06-10");
    expect(afterOp?.state).toBe("open");
  });

  it("routes approved status and assignee change-set updates through project automation", async () => {
    const { client: db } = await createIsolatedDb();
    const clock = { now: () => new Date("2027-07-01T09:00:00.000Z") };
    const ids = createSystemIdGenerator();
    const work = createWorkUseCases({ uow: db.uow, idGenerator: ids, clock });
    const approvals = createWorkflowApprovalUseCases({
      uow: db.uow,
      idGenerator: ids,
      clock,
    });

    const wsId = ids.next("wks");
    const reqId = ids.next("usr");
    const appId = ids.next("usr");
    const nowIso = clock.now().toISOString();
    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wsId,
        slug: "i1b-auto-ws",
        name: "Auto WS",
        createdAt: nowIso,
      });
      for (const [uid, role] of [
        [reqId, "admin"],
        [appId, "member"],
      ] as const) {
        await repos.users.create({
          id: uid,
          email: `${uid}@example.test`,
          displayName: uid,
          createdAt: nowIso,
        });
        await repos.memberships.create({
          id: ids.next("mbr"),
          workspaceId: wsId,
          userId: uid,
          role,
          createdAt: nowIso,
        });
      }
    });

    const reqActor = {
      userId: reqId,
      actorType: "user" as const,
      channel: "web" as const,
    };
    const proj = await work.createProject(reqActor, wsId, { name: "Auto Proj" });
    if (!proj.ok) throw new Error("proj failed");
    const statuses = await db.uow.run((repos) =>
      repos.statuses.listByProject(proj.data.project.id),
    );
    const doneStatus = statuses.find((s) => s.category === "done")!;
    const t1 = await work.createTask(reqActor, proj.data.project.id, {
      title: "Automated Task",
    });
    if (!t1.ok) throw new Error("task failed");

    await db.uow.run(async (repos) => {
      await repos.automation.save(
        {
          project: proj.data.project.id,
          rule: "auto-on-done",
          revision: 1,
          delegation: 1,
          actor: reqId,
          enabled: true,
          definition: {
            when: "status.changed",
            to: doneStatus.id,
            action: { field: "assigneeId", value: reqId },
          },
        },
        0,
      );
      await repos.automation.save(
        {
          project: proj.data.project.id,
          rule: "auto-on-assign",
          revision: 1,
          delegation: 1,
          actor: reqId,
          enabled: true,
          definition: {
            when: "assignee.changed",
            to: appId,
            action: { field: "statusId", value: doneStatus.id },
          },
        },
        0,
      );
    });

    await approvals.upsertPolicy({
      workspaceId: wsId,
      policyId: "agent-change.project-lead",
      revision: 1,
      mode: "single",
      approvalMs: 86_400_000,
      approvers: [appId],
    });

    const op = await approvals.openChangeSetOperation({
      workspaceId: wsId,
      requesterUserId: reqId,
      agentId: "agent-auto-1",
      changes: [
        {
          taskRef: t1.data.task.id,
          statusId: doneStatus.id,
          assigneeId: appId,
        },
      ],
    });

    const port = approvals.createApprovalPort(wsId);
    const created = await port.create(
      {
        tenantId: wsId,
        operationId: op.id,
        approvalStepId: "reviewer",
        occurrence: 1,
        policyId: "agent-change.project-lead",
        policyRevision: 1,
        runId: "r-auto",
        nodeId: "review",
      },
      `apr:${op.id}`,
      signal(),
    );
    if (created.status !== "created") throw new Error("expected created");

    await approvals.answerApproval({
      workspaceId: wsId,
      actorUserId: appId,
      requestId: created.requestId,
      answer: "approve",
      requestKey: `ans:${created.requestId}`,
    });

    const cmdPort = approvals.createHostCommandPort(wsId);
    const outcome = await cmdPort.execute(
      { type: "apply", commandId: "apply-auto", operationId: op.id, input: {} },
      signal(),
    );
    expect(outcome).toMatchObject({ status: "succeeded", data: { appliedCount: 1 } });

    const routedStatus = await db.uow.run((repos) =>
      repos.automation.routed(proj.data.project.id, t1.data.task.id, "auto-on-done"),
    );
    const routedAssignee = await db.uow.run((repos) =>
      repos.automation.routed(proj.data.project.id, t1.data.task.id, "auto-on-assign"),
    );
    expect(routedStatus).toHaveLength(1);
    expect(routedStatus[0]?.delivery.proposal.fields).toEqual({
      statusId: doneStatus.id,
      assigneeId: appId,
    });
    expect(routedAssignee).toHaveLength(1);
  });

  it("resolves idempotent change-set replays before validating mutable target values and normalizes legacy v24 queued deliveries", async () => {
    const { client: db } = await createIsolatedDb();
    const clock = { now: () => new Date("2027-08-01T09:00:00.000Z") };
    const ids = createSystemIdGenerator();
    const work = createWorkUseCases({ uow: db.uow, idGenerator: ids, clock });
    const approvals = createWorkflowApprovalUseCases({
      uow: db.uow,
      idGenerator: ids,
      clock,
    });

    const wsId = ids.next("wks");
    const reqId = ids.next("usr");
    const nowIso = clock.now().toISOString();
    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wsId,
        slug: "i1b-replay-norm-ws",
        name: "Replay Norm WS",
        createdAt: nowIso,
      });
      await repos.users.create({
        id: reqId,
        email: `${reqId}@example.test`,
        displayName: reqId,
        createdAt: nowIso,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: wsId,
        userId: reqId,
        role: "admin",
        createdAt: nowIso,
      });
    });

    const reqActor = {
      userId: reqId,
      actorType: "user" as const,
      channel: "web" as const,
    };
    const agentActor = {
      userId: reqId,
      actorType: "agent" as const,
      channel: "mcp" as const,
      clientId: "agent-replay-1",
    };
    const proj = await work.createProject(reqActor, wsId, { name: "Replay Proj" });
    if (!proj.ok) throw new Error("proj failed");
    const taskRes = await work.createTask(reqActor, proj.data.project.id, {
      title: "Rescheduled Task",
      startOn: "2027-08-10",
      dueOn: "2027-08-20",
    });
    if (!taskRes.ok) throw new Error("task failed");

    const first = await approvals.requestAgentTaskChangeSet(agentActor, {
      workspaceId: wsId,
      agentId: "agent-replay-1",
      reason: "Move due date before task moves later",
      idempotencyKey: "cs-idem-after-reschedule",
      changes: [{ taskRef: taskRes.data.task.id, dueOn: "2027-08-25" }],
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.idempotentReplay).toBe(false);

    // Move task's startOn/dueOn past 2027-08-25 so a fresh request for 2027-08-25 would fail date-range validation
    const moved = await work.updateTask(reqActor, taskRes.data.task.id, {
      startOn: "2027-08-26",
      dueOn: "2027-08-30",
    });
    expect(moved.ok).toBe(true);

    // Clear delivery queue so we can also verify legacy payload normalization below cleanly
    await db.uow.run(async (repos) => {
      const d = await repos.workflowDeliveries.claimNext({
        workspaceId: wsId,
        leaseToken: "drain",
        nowMs: clock.now().getTime(),
        leaseExpiresAtMs: clock.now().getTime() + 10_000,
      });
      if (d) {
        await repos.workflowDeliveries.confirm({
          workspaceId: wsId,
          deliveryId: d.id,
          leaseToken: "drain",
          receipt: "drained",
          confirmedAt: nowIso,
        });
      }
    });

    // Retry exact same idempotencyKey + payload -> must replay original operation instead of 400
    const retry = await approvals.requestAgentTaskChangeSet(agentActor, {
      workspaceId: wsId,
      agentId: "agent-replay-1",
      reason: "Move due date before task moves later",
      idempotencyKey: "cs-idem-after-reschedule",
      changes: [{ taskRef: taskRes.data.task.id, dueOn: "2027-08-25" }],
    });
    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(retry.data.idempotentReplay).toBe(true);
    expect(retry.data.request.operationId).toBe(first.data.request.operationId);

    // Legacy v24 unconfirmed due-change delivery enqueued prior to v25 upgrade
    const legacyOpId = ids.next("opr");
    await db.uow.run(async (repos) => {
      await repos.workflowDeliveries.enqueue({
        id: ids.next("wfd"),
        workspaceId: wsId,
        eventId: ids.next("evt"),
        eventType: "operation.requested",
        payloadJson: JSON.stringify({
          tenantId: wsId,
          operationId: legacyOpId,
          resourceType: "task",
          resourceId: taskRes.data.task.id,
          previousSubject: "2027-08-20",
          requestedSubject: "2027-08-29",
          subjectContentVersion: 1,
          delayDays: 9,
        }),
        createdAt: nowIso,
      });
    });

    const claimed = await approvals.claimWorkflowDelivery({
      workspaceId: wsId,
      leaseToken: "worker-upgrade-1",
      leaseMs: 30_000,
    });
    expect(claimed).toEqual({
      deliveryId: expect.any(String),
      eventId: expect.any(String),
      attempt: 1,
      eventType: "operation.requested",
      payload: {
        tenantId: wsId,
        operationId: legacyOpId,
        operationType: "task.dueChange",
        resourceType: "task",
        resourceId: taskRes.data.task.id,
        subject: {
          previousDueOn: "2027-08-20",
          requestedDueOn: "2027-08-29",
        },
        subjectContentVersion: 1,
        facts: {
          delayDays: 9,
        },
      },
    });
  });
});
