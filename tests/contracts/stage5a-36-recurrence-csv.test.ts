import { fixtureWrite } from "../fixture-submission.js";
import { guardRejectedWrite, taskTargets } from "./rejected-write.js";
import { grantTestClient } from "../grant-mcp.js";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createRetentionPurgeUseCase,
  createSystemIdGenerator,
  createWorkUseCases,
  deliverNext,
  type McpTokenVerifier,
  type RuleDefinition,
} from "@prood/application";
import {
  MCP_READ_SCOPE,
  MCP_REQUIRED_WHOAMI_SCOPE,
  MCP_WRITE_SCOPE,
  type ApiErrorResponse,
  type BulkTaskEditResponse,
  type CreateWorkspaceResponse,
  type DeleteTaskRecurrenceResponse,
  type GenerateCsvExportResponse,
  type ImportTasksCsvResponse,
  type ProjectResponse,
  type ProjectSectionResponse,
  type StartCsvExportResponse,
  type TaskListResponse,
  type TaskRecurrenceResponse,
  type TaskResponse,
} from "@prood/contracts";
import {
  CSV_IMPORT_MAX_BYTES,
  CSV_IMPORT_MAX_ROWS,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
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
  exportPostgresSchemaSnapshot,
  importPostgresSchemaSnapshot,
} from "@prood/persistence-postgres";
import {
  backupSqliteDatabase,
  createSqliteDatabase,
  restoreSqliteDatabase,
} from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";

const AUTH_SECRET = "test-secret-for-stage5a-pr36-recurrence-csv-contracts";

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
  clock: { now: () => Date; advanceMs: (ms: number) => void };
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

async function createHarness(): Promise<Harness> {
  const driver = targetDriver();
  let currentMs = Date.parse("2026-12-07T02:00:00.000Z");
  const clock = {
    now: () => new Date(currentMs),
    advanceMs: (ms: number) => {
      currentMs += ms;
    },
  };

  let db: KyselyBackedDatabaseClient;
  let tempDir: string | null = null;
  let schemaName: string | null = null;

  if (driver === "sqlite") {
    tempDir = mkdtempSync(join(tmpdir(), "prood-5a-36-sqlite-"));
    db = createSqliteDatabase({ filePath: join(tempDir, "prood.sqlite") });
  } else {
    const databaseUrl = process.env.DATABASE_URL;
    if (!databaseUrl) {
      throw new Error("DATABASE_URL is required for PROOD_TEST_DB=postgres");
    }
    schemaName = `prood_5a_36_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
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
  const app = createApp({
    clock,
    dbHealth: { driver, ping: () => db.ping() },
    uow: db.uow,
    idGenerator,
    auth,
    trustedOrigins: ["http://prood.test"],
    realtimeHub: createRealtimeHub(),
    realtime: { pollIntervalMs: 40, heartbeatIntervalMs: 15_000 },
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

async function signUpUser(
  h: Harness,
  email: string,
  name: string,
  isInstanceAdmin = false,
): Promise<{ jar: CookieJar; userId: UserId }> {
  const jar = new CookieJar();
  const res = await h.app.request("http://prood.test/api/auth/sign-up/email", {
    method: "POST",
    headers: {
      origin: "http://prood.test",
      "content-type": "application/json",
    },
    body: JSON.stringify({ email, password: "Password123!", name }),
  });
  expect(res.status).toBe(200);
  jar.updateFrom(res);
  const me = await h.app.request("http://prood.test/api/v1/me", {
    headers: { cookie: jar.toHeader() },
  });
  expect(me.status).toBe(200);
  const body = (await me.json()) as { user: { id: UserId } };
  if (isInstanceAdmin) {
    await h.db.kysely
      .updateTable("users")
      .set({ is_instance_admin: 1 })
      .where("id", "=", body.user.id)
      .execute();
  }
  return { jar, userId: body.user.id };
}

async function api<T>(
  h: Harness,
  jar: CookieJar | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; headers: Headers; data: T }> {
  const headers: Record<string, string> = {
    origin: "http://prood.test",
  };
  if (jar) headers.cookie = jar.toHeader();
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await h.app.request(`http://prood.test${path}`, fixtureWrite(path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  }));
  if (jar) jar.updateFrom(res);
  const text = await res.text();
  return {
    status: res.status,
    headers: res.headers,
    data: (text ? JSON.parse(text) : {}) as T,
  };
}

interface ParsedSseFrame {
  id: string | null;
  event: string;
  data: unknown;
}

async function connectSse(
  h: Harness,
  jar: CookieJar,
  workspaceId: WorkspaceId,
) {
  const controller = new AbortController();
  const res = await h.app.request(
    `http://prood.test/api/v1/workspaces/${workspaceId}/events`,
    {
      method: "GET",
      headers: {
        accept: "text/event-stream",
        cookie: jar.toHeader(),
      },
      signal: controller.signal,
    },
  );
  expect(res.status).toBe(200);
  expect(res.body).toBeTruthy();

  const frames: ParsedSseFrame[] = [];
  let closed = false;
  const waiters: Array<() => void> = [];
  const notify = () => {
    for (const waiter of waiters.splice(0)) waiter();
  };
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  void (async () => {
    let buffer = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index: number;
        while ((index = buffer.indexOf("\n\n")) !== -1) {
          const block = buffer.slice(0, index);
          buffer = buffer.slice(index + 2);
          if (!block.trim() || block.startsWith(":")) continue;
          let id: string | null = null;
          let event = "message";
          const dataLines: string[] = [];
          for (const line of block.split("\n")) {
            if (line.startsWith(":")) continue;
            const colon = line.indexOf(":");
            const field = colon === -1 ? line : line.slice(0, colon);
            const rawValue = colon === -1 ? "" : line.slice(colon + 1);
            const value = rawValue.startsWith(" ")
              ? rawValue.slice(1)
              : rawValue;
            if (field === "id") id = value;
            else if (field === "event") event = value;
            else if (field === "data") dataLines.push(value);
          }
          if (dataLines.length > 0) {
            const rawData = dataLines.join("\n");
            let parsed: unknown = rawData;
            try {
              parsed = JSON.parse(rawData);
            } catch {
              // keep raw string
            }
            frames.push({ id, event, data: parsed });
            notify();
          }
        }
      }
    } catch {
      // expected on abort
    } finally {
      closed = true;
      notify();
    }
  })();

  return {
    frames,
    async waitForFrame(
      predicate: (f: ParsedSseFrame) => boolean,
      label: string,
      timeoutMs = 8_000,
    ) {
      const existing = frames.find(predicate);
      if (existing) return existing;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = frames.find(predicate);
        if (hit) return hit;
        if (closed) throw new Error(`SSE closed before frame: ${label}`);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 40);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      throw new Error(
        `Timed out waiting for SSE (${label}). Seen: ${JSON.stringify(frames)}`,
      );
    },
    close() {
      controller.abort();
      void reader.cancel().catch(() => {});
    },
  };
}

describe("Stage 5A PR 36 Contracts: Task Recurrence & CSV Export/Import", () => {
  it("supports recurrence CRUD, version conflicts, chained completion spawning, idempotent uncomplete/re-complete, bulk complete, stale assignee safety, and MCP tools", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h, "admin@example.com", "Admin", true);
    const member = await signUpUser(h, "member@example.com", "Member");
    const viewer = await signUpUser(h, "viewer@example.com", "Viewer");
    const outsider = await signUpUser(h, "outsider@example.com", "Outsider");

    const wsId = (
      await api<CreateWorkspaceResponse>(h, admin.jar, "POST", "/api/v1/workspaces", {
        name: "Recurrence WS",
        slug: "rec-ws",
      })
    ).data.workspace.id;

    for (const u of [
      { userId: member.userId, role: "member" },
      { userId: viewer.userId, role: "viewer" },
    ]) {
      const mRes = await api(
        h,
        admin.jar,
        "POST",
        `/api/v1/workspaces/${wsId}/members`,
        u,
      );
      expect(mRes.status).toBe(201);
    }

    const project = (
      await api<ProjectResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/workspaces/${wsId}/projects`,
        { name: "Ops Cadence", visibility: "workspace" },
      )
    ).data.project;

    const section = (
      await api<ProjectSectionResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/projects/${project.id}/sections`,
        { name: "Weekly Rituals" },
      )
    ).data.section;

    const taskA = (
      await api<TaskResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/projects/${project.id}/tasks`,
        {
          title: "Standup Notes",
          description: "Prepare blockers",
          sectionId: section.id,
          assigneeId: member.userId,
          startOn: "2026-12-01",
          dueOn: "2026-12-03",
        },
      )
    ).data.task;

    // Initial GET is null; viewer cannot write; outsider sees 404
    const initialGet = await api<TaskRecurrenceResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/tasks/${taskA.id}/recurrence`,
    );
    expect(initialGet.status).toBe(200);
    expect(initialGet.data.recurrence).toBeNull();

    const verifyViewerRule = await guardRejectedWrite(h.db, taskTargets, {
      workspace_id: wsId, event_type: "task_recurrence.denied", channel: "web",
      actor_user_id: viewer.userId, target_id: taskA.id, reason_code: "FORBIDDEN",
    });
    const viewerPut = await api<ApiErrorResponse>(
      h,
      viewer.jar,
      "PUT",
      `/api/v1/tasks/${taskA.id}/recurrence`,
      { frequency: "daily", interval: 1 },
    );
    expect(viewerPut.status).toBe(403);
    await verifyViewerRule();

    const outsiderGet = await api<ApiErrorResponse>(
      h,
      outsider.jar,
      "GET",
      `/api/v1/tasks/${taskA.id}/recurrence`,
    );
    expect(outsiderGet.status).toBe(404);

    // Create rule with maxOccurrences = 2
    const put1 = await api<TaskRecurrenceResponse>(
      h,
      admin.jar,
      "PUT",
      `/api/v1/tasks/${taskA.id}/recurrence`,
      {
        frequency: "daily",
        interval: 2,
        endMode: "max_occurrences",
        maxOccurrences: 2,
        enabled: true,
      },
    );
    expect(put1.status).toBe(200);
    expect(put1.data.recurrence?.version).toBe(1);
    expect(put1.data.recurrence?.occurrencesCreated).toBe(0);

    // Stale expectedVersion returns 409 VERSION_CONFLICT
    const put2 = await api<TaskRecurrenceResponse>(
      h,
      admin.jar,
      "PUT",
      `/api/v1/tasks/${taskA.id}/recurrence`,
      {
        frequency: "daily",
        interval: 3,
        endMode: "max_occurrences",
        maxOccurrences: 2,
        expectedVersion: 1,
        expectedRecurrenceId: put1.data.recurrence!.id,
      },
    );
    expect(put2.status).toBe(200);
    expect(put2.data.recurrence?.version).toBe(2);

    const stalePut = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "PUT",
      `/api/v1/tasks/${taskA.id}/recurrence`,
      {
        frequency: "daily",
        interval: 4,
        expectedVersion: 1,
        expectedRecurrenceId: put1.data.recurrence!.id,
      },
    );
    expect(stalePut.status).toBe(409);
    expect(stalePut.data.error.code).toBe("VERSION_CONFLICT");

    // Complete taskA -> spawns taskB preserving duration, section, assignee, and transferring recurrence
    const completeA = await api<TaskResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/tasks/${taskA.id}`,
      {
        completedAt: "2026-12-03T10:00:00.000Z",
        expectedVersion: taskA.version,
      },
    );
    expect(completeA.status).toBe(200);
    const taskB = completeA.data.nextRecurringTask!;
    const recurrenceEvents = await h.db.uow.run(r => r.outbox.listAll());
    expect(recurrenceEvents).toContainEqual(expect.objectContaining({
      eventType: "task_recurrence.denied", actorUserId: viewer.userId, targetId: taskA.id, outcome: "denied",
    }));
    for (const [eventType, count] of [["task_recurrence.upserted", 2], ["task_recurrence.triggered", 1]] as const) {
      expect(recurrenceEvents.filter(e => e.eventType === eventType && e.actorUserId === admin.userId &&
        e.targetId === put1.data.recurrence!.id && e.outcome === "succeeded"), eventType).toHaveLength(count);
    }
    expect(taskB).toBeTruthy();
    expect(taskB.title).toBe("Standup Notes");
    expect(taskB.description).toBe("Prepare blockers");
    expect(taskB.sectionId).toBe(section.id);
    expect(taskB.assigneeId).toBe(member.userId);
    // 2026-12-03 + 3 days = 2026-12-06, startOn preserves 2-day duration = 2026-12-04
    expect(taskB.dueOn).toBe("2026-12-06");
    expect(taskB.startOn).toBe("2026-12-04");
    expect(taskB.completedAt).toBeNull();

    // Uncompleting & re-completing taskA does NOT spawn a duplicate
    const reopenA = await api<TaskResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/tasks/${taskA.id}`,
      {
        completedAt: null,
        expectedVersion: completeA.data.task.version,
      },
    );
    expect(reopenA.status).toBe(200);
    const reCompleteA = await api<TaskResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/tasks/${taskA.id}`,
      {
        completedAt: "2026-12-03T11:00:00.000Z",
        expectedVersion: reopenA.data.task.version,
      },
    );
    expect(reCompleteA.status).toBe(200);
    expect(reCompleteA.data.nextRecurringTask).toBeUndefined();

    // Remove assignee member from workspace BEFORE completing taskB -> stale assignee degrades to null cleanly
    const disableMember = await api(
      h,
      admin.jar,
      "DELETE",
      `/api/v1/workspaces/${wsId}/members/${member.userId}?expectedMembershipVersion=${encodeURIComponent(
        (await api<{members: {userId: string; membershipVersion: string}[]}>(
          h, admin.jar, "GET", `/api/v1/workspaces/${wsId}/members`,
        )).data.members.find(m => m.userId === member.userId)!.membershipVersion,
      )}`,
    );
    expect(disableMember.status).toBe(200);

    const completeB = await api<TaskResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/tasks/${taskB.id}`,
      {
        completedAt: "2026-12-06T10:00:00.000Z",
        expectedVersion: taskB.version,
      },
    );
    expect(completeB.status).toBe(200);
    const taskC = completeB.data.nextRecurringTask!;
    expect(taskC).toBeTruthy();
    expect(taskC.dueOn).toBe("2026-12-09");
    expect(taskC.assigneeId).toBeNull();

    // Completing taskC hits maxOccurrences=2 -> no taskD spawned
    const completeC = await api<TaskResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/tasks/${taskC.id}`,
      {
        completedAt: "2026-12-09T10:00:00.000Z",
        expectedVersion: taskC.version,
      },
    );
    expect(completeC.status).toBe(200);
    expect(completeC.data.nextRecurringTask).toBeUndefined();

    // Bulk complete also triggers recurrence on a fresh task
    const bulkSrc = (
      await api<TaskResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/projects/${project.id}/tasks`,
        { title: "Bulk Recurring", dueOn: "2026-12-10" },
      )
    ).data.task;
    await api(h, admin.jar, "PUT", `/api/v1/tasks/${bulkSrc.id}/recurrence`, {
      frequency: "daily",
      interval: 1,
    });
    const bulkRes = await api<BulkTaskEditResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${project.id}/tasks/bulk`,
      {
        action: "complete",
        taskIds: [bulkSrc.id], expectedVersions: { [bulkSrc.id]: bulkSrc.version },
      },
    );
    expect(bulkRes.status).toBe(200);

    const listAfterBulk = await api<TaskListResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/projects/${project.id}/tasks`,
    );
    expect(
      listAfterBulk.data.tasks.some(
        (t) => t.title === "Bulk Recurring" && t.dueOn === "2026-12-11",
      ),
    ).toBe(true);

    // MCP integration for recurrence tools (and verify CSV export is absent from MCP)
    const identityRow = await h.db.kysely
      .selectFrom("auth_identities")
      .select("auth_subject")
      .where("user_id", "=", admin.userId)
      .executeTakeFirstOrThrow();

    const tokenVerifier: McpTokenVerifier = {
      async verifyBearerToken(headers) {
        const auth = headers.get("authorization");
        if (auth !== "Bearer admin-token" && auth !== "Bearer read-token") {
          return {
            ok: false,
            status: 401,
            error: "invalid_token",
            description: "Invalid token",
          };
        }
        return {
          ok: true,
          token: {
            subject: identityRow.auth_subject,
            clientId: "mcp-test",
            scopes:
              auth === "Bearer read-token"
                ? [MCP_REQUIRED_WHOAMI_SCOPE, MCP_READ_SCOPE]
                : [MCP_REQUIRED_WHOAMI_SCOPE, MCP_READ_SCOPE, MCP_WRITE_SCOPE],
            audience: "http://prood.test/mcp",
            expiresAt: Math.floor(h.clock.now().getTime() / 1000) + 3600,
            issuer: "http://prood.test",
            email: "admin@example.com",
            emailVerified: true,
            name: "Admin",
          },
        };
      },
      getProtectedResourceMetadata: () => ({}),
      getAuthorizationServerMetadata: async () => ({}),
    };
    await grantTestClient(h.db.uow, "mcp-test");
    const mcp = createProodMcpServer({
      resource: "http://prood.test/mcp",
      trustedOrigins: ["http://prood.test"],
      uow: h.db.uow,
      idGenerator: h.idGenerator,
      clock: h.clock,
      tokenVerifier,
      realtimeHub: createRealtimeHub(),
    });

    const init = await mcp.handleRequest(
      new Request("http://prood.test/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer admin-token",
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 0,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "1.0.0" },
          },
        }),
      }),
    );
    expect(init.status).toBe(200);
    const sid = init.headers.get("mcp-session-id")!;

    const toolsListRes = await parseMcpJsonOrSse(
      await mcp.handleRequest(
        new Request("http://prood.test/mcp", {
          method: "POST",
          headers: {
            authorization: "Bearer admin-token",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-session-id": sid,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/list",
            params: {},
          }),
        }),
      ),
    );
    const toolNames = (
      (toolsListRes.result as { tools: Array<{ name: string }> })?.tools ?? []
    ).map((t) => t.name);
    expect(toolNames).toContain("get_task_recurrence");
    expect(toolNames).toContain("upsert_task_recurrence");
    expect(toolNames).toContain("delete_task_recurrence");
    expect(toolNames.some((n) => n.includes("csv_export"))).toBe(false);

    const mcpTask = (
      await api<TaskResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/projects/${project.id}/tasks`,
        { title: "MCP Recurring", dueOn: "2026-12-15" },
      )
    ).data.task;

    const mcpUpsert = await parseMcpJsonOrSse(
      await mcp.handleRequest(
        new Request("http://prood.test/mcp", {
          method: "POST",
          headers: {
            authorization: "Bearer admin-token",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-session-id": sid,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "upsert_task_recurrence",
              arguments: { taskRef: mcpTask.id, frequency: "weekly", interval: 1 },
            },
          }),
        }),
      ),
    );
    expect(mcpUpsert.error).toBeUndefined();

    const mcpGet = await parseMcpJsonOrSse(
      await mcp.handleRequest(
        new Request("http://prood.test/mcp", {
          method: "POST",
          headers: {
            authorization: "Bearer admin-token",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-session-id": sid,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "get_task_recurrence",
              arguments: { taskRef: mcpTask.id },
            },
          }),
        }),
      ),
    );
    expect(JSON.stringify(mcpGet.result)).toContain("weekly");

    const path = `/api/v1/tasks/${mcpTask.id}/recurrence`;
    const readRule = async () => {
      const result = await api<TaskRecurrenceResponse>(h, admin.jar, "GET", path);
      expect(result.status).toBe(200);
      if (!result.data.recurrence) throw new Error("Missing recurrence");
      const { id, version } = result.data.recurrence;
      return { expectedRecurrenceId: id, expectedVersion: version };
    };
    const state = async () => ({
      rules: await h.db.kysely.selectFrom("task_recurrences").selectAll().orderBy("id").execute(),
      events: await h.db.kysely.selectFrom("outbox_events").select("event_id")
        .where("outcome", "=", "succeeded").orderBy("event_id").execute(),
    });
    const remove = (body: Record<string, unknown>) =>
      api<DeleteTaskRecurrenceResponse>(h, admin.jar, "DELETE", path, body);
    const original = await readRule();
    expect(JSON.stringify(mcpGet.result)).toContain(original.expectedRecurrenceId);
    const verifyDelete = await guardRejectedWrite(h.db, taskTargets);
    const beforeDelete = await state();
    for (const body of [{}, { expectedVersion: 1 }, { ...original, expectedVersion: 0 },
      { ...original, expectedRecurrenceId: "invalid" }, { ...original, extra: true }]) {
      expect((await remove(body)).status).toBe(400);
      await verifyDelete();
    }
    const stale = await remove({ ...original, expectedVersion: original.expectedVersion + 1 });
    expect(stale.status).toBe(409);
    expect(stale.data).toMatchObject({ error: { code: "VERSION_CONFLICT", currentVersion: original.expectedVersion } });
    await verifyDelete();
    expect(await state()).toEqual(beforeDelete);

    const concurrent = await Promise.all([remove(original), remove(original)]);
    expect(concurrent.map(r => r.status)).toEqual([200, 200]);
    expect(concurrent.map(r => r.data.deleted).sort()).toEqual([false, true]);
    const events = await h.db.kysely.selectFrom("outbox_events").select("event_id")
      .where("event_type", "=", "task_recurrence.deleted").where("target_id", "=", mcpTask.id).execute();
    expect(events).toHaveLength(1);

    const recreated = await api<TaskRecurrenceResponse>(h, admin.jar, "PUT", path, { frequency: "daily" });
    expect(recreated.data.recurrence?.version).toBe(original.expectedVersion);
    const replacement = await readRule();
    expect(replacement.expectedRecurrenceId).not.toBe(original.expectedRecurrenceId);
    const verifyRule = await guardRejectedWrite(h.db, taskTargets);
    const beforeReplay = await state();
    expect((await remove(original)).status).toBe(409);

    let rpcId = 10;
    const mcpRule = async (args: Record<string, unknown>, name = "delete_task_recurrence") => {
      const rpc = await parseMcpJsonOrSse(await mcp.handleRequest(new Request("http://prood.test/mcp", {
        method: "POST",
        headers: {
          authorization: "Bearer admin-token", "content-type": "application/json",
          accept: "application/json, text/event-stream", "mcp-session-id": sid,
        },
        body: JSON.stringify({
          jsonrpc: "2.0", id: rpcId++, method: "tools/call",
          params: { name, arguments: { taskRef: mcpTask.id, ...args } },
        }),
      })));
      return rpc.result as { isError?: boolean; content: Array<{ text: string }> };
    };
    const missing = await mcpRule({ expectedRecurrenceId: replacement.expectedRecurrenceId });
    expect(missing.isError).toBe(true);
    expect(missing.content[0]?.text).toContain("expectedVersion");
    await verifyRule();
    for (const args of [original, { ...replacement, expectedVersion: replacement.expectedVersion + 1 }]) {
      const conflict = await mcpRule(args);
      expect(conflict.isError).toBe(true);
      expect(conflict.content[0]?.text).toContain("VERSION_CONFLICT");
      await verifyRule();
    }
    // A delayed update from a previous incarnation must not overwrite the new rule either.
    const edit = (args: Record<string, unknown>) =>
      api<ApiErrorResponse>(h, admin.jar, "PUT", path, { frequency: "weekly", ...args });
    expect((await edit({ expectedVersion: replacement.expectedVersion })).status).toBe(400);
    await verifyRule();
    expect((await edit({ expectedRecurrenceId: replacement.expectedRecurrenceId })).status).toBe(400);
    await verifyRule();
    expect((await edit(original)).status).toBe(409);
    await verifyRule();
    const missingEdit = await mcpRule({
      frequency: "weekly", expectedRecurrenceId: replacement.expectedRecurrenceId,
    }, "upsert_task_recurrence");
    expect(missingEdit.isError).toBe(true);
    expect(JSON.parse(missingEdit.content[0]!.text).error.status).toBe(400);
    await verifyRule();
    const staleEdit = await mcpRule({ ...original, frequency: "weekly" }, "upsert_task_recurrence");
    expect(staleEdit.isError).toBe(true);
    expect(staleEdit.content[0]?.text).toContain("VERSION_CONFLICT");
    await verifyRule();
    expect(await state()).toEqual(beforeReplay);
    const edited = await mcpRule({ ...replacement, frequency: "weekly" }, "upsert_task_recurrence");
    expect(edited.isError).toBeFalsy();
    const latest = await readRule();
    expect(latest.expectedVersion).toBe(replacement.expectedVersion + 1);
    expect(latest.expectedRecurrenceId).toBe(replacement.expectedRecurrenceId);
    const success = await mcpRule(latest);
    expect(success.isError).toBeFalsy();
    expect(JSON.parse(success.content[0]!.text)).toMatchObject({ deleted: true, taskId: mcpTask.id });
  });

  it("enforces 3-stage re-authorized CSV export (SEC-08/AC-13) including revocation, cross-user isolation, single-use replay, and formula defense", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h, "admin@example.com", "Admin", true);
    const reader = await signUpUser(h, "reader@example.com", "Reader");
    const other = await signUpUser(h, "other@example.com", "Other");

    const wsId = (
      await api<CreateWorkspaceResponse>(h, admin.jar, "POST", "/api/v1/workspaces", {
        name: "Export WS",
        slug: "exp-ws",
      })
    ).data.workspace.id;

    for (const userId of [reader.userId, other.userId]) {
      await api(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/members`, {
        userId,
        role: "viewer",
      });
    }

    const project = (
      await api<ProjectResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/workspaces/${wsId}/projects`,
        { name: "Security Audit", visibility: "workspace" },
      )
    ).data.project;

    await api(h, admin.jar, "POST", `/api/v1/projects/${project.id}/tasks`, {
      title: `=cmd|' /C calc'!A0`,
      description: `  +SUM(A1:A2)`,
    });

    // Happy 3-stage path by reader
    const s1 = await api<StartCsvExportResponse>(
      h,
      reader.jar,
      "POST",
      `/api/v1/projects/${project.id}/csv-exports`,
      { format: "csv" },
    );
    expect(s1.status).toBe(201);
    expect(s1.data.exportJob.status).toBe("pending");

    // Cross-user theft at Stage 2 denied 403
    const verifyExport = await guardRejectedWrite(h.db, ["csv_export_jobs"], {
      workspace_id: wsId, event_type: "csv_export.denied", channel: "web",
      actor_user_id: other.userId, target_id: s1.data.exportJob.id, reason_code: "FORBIDDEN",
    });
    const crossGen = await api<ApiErrorResponse>(
      h,
      other.jar,
      "POST",
      s1.data.generatePath,
      { downloadToken: s1.data.downloadToken },
    );
    expect(crossGen.status).toBe(403);
    await verifyExport();
    expect(await h.db.uow.run(r => r.outbox.listAll())).toContainEqual(expect.objectContaining({
      eventType: "csv_export.denied", targetId: s1.data.exportJob.id, actorUserId: other.userId, outcome: "denied",
    }));

    // Stage 2 Generate
    const generate = () => api<GenerateCsvExportResponse>(
      h,
      reader.jar,
      "POST",
      s1.data.generatePath,
      { downloadToken: s1.data.downloadToken },
    );
    const generatePair = await Promise.all([generate(), generate()]);
    expect(generatePair.map(r => r.status).sort()).toEqual([200, 409]);
    const s2 = generatePair.find(r => r.status === 200)!;
    expect(s2.status).toBe(200);
    expect(s2.data.exportJob.status).toBe("ready");
    expect(s2.data.exportJob.rowCount).toBe(1);

    // Stage 3 Deliver with hardened headers & formula neutralization
    const deliver = () => h.app.request(`http://prood.test${s1.data.downloadPath}`, {
      method: "POST",
      headers: {
        origin: "http://prood.test",
        cookie: reader.jar.toHeader(),
        "content-type": "application/json",
      },
      body: JSON.stringify({ downloadToken: s1.data.downloadToken }),
    });
    const deliverPair = await Promise.all([deliver(), deliver()]);
    expect(deliverPair.map(r => r.status).sort()).toEqual([200, 409]);
    const s3Res = deliverPair.find(r => r.status === 200)!;
    expect(s3Res.status).toBe(200);
    const csvEvents = await h.db.uow.run(r => r.outbox.listAll());
    for (const eventType of ["csv_export.started", "csv_export.generated", "csv_export.delivered"]) {
      expect(csvEvents.filter(e => e.eventType === eventType && e.targetId === s1.data.exportJob.id), eventType)
        .toEqual([expect.objectContaining({ actorUserId: reader.userId, outcome: "succeeded" })]);
    }
    expect(s3Res.headers.get("content-type")).toContain("text/csv");
    expect(s3Res.headers.get("content-disposition")).toContain("attachment");
    expect(s3Res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(s3Res.headers.get("cache-control")).toBe("no-store");
    const csvText = await s3Res.text();
    expect(csvText).toContain(`'=cmd|' /C calc'!A0`);
    expect(csvText).toContain(`'  +SUM(A1:A2)`);

    // Single-use replay at Stage 3 returns 409 CONFLICT
    const replay = await api<ApiErrorResponse>(
      h,
      reader.jar,
      "POST",
      s1.data.downloadPath,
      { downloadToken: s1.data.downloadToken },
    );
    expect(replay.status).toBe(409);

    // Stage 2 & Stage 3 re-authorization: membership revoked mid-flight blocks BOTH
    const revStart = await api<StartCsvExportResponse>(
      h,
      reader.jar,
      "POST",
      `/api/v1/projects/${project.id}/csv-exports`,
      {},
    );
    expect(revStart.status).toBe(201);

    const revStartReady = await api<StartCsvExportResponse>(
      h,
      reader.jar,
      "POST",
      `/api/v1/projects/${project.id}/csv-exports`,
      {},
    );
    await api<GenerateCsvExportResponse>(
      h,
      reader.jar,
      "POST",
      revStartReady.data.generatePath,
      { downloadToken: revStartReady.data.downloadToken },
    );

    // Revoke reader from workspace
    await api(
      h,
      admin.jar,
      "DELETE",
      `/api/v1/workspaces/${wsId}/members/${reader.userId}?expectedMembershipVersion=${encodeURIComponent(
        (await api<{members: {userId: string; membershipVersion: string}[]}>(
          h, admin.jar, "GET", `/api/v1/workspaces/${wsId}/members`,
        )).data.members.find(m => m.userId === reader.userId)!.membershipVersion,
      )}`,
    );

    const revokedStage2 = await api<ApiErrorResponse>(
      h,
      reader.jar,
      "POST",
      revStart.data.generatePath,
      { downloadToken: revStart.data.downloadToken },
    );
    expect(revokedStage2.status).toBe(403);

    const revokedStage3 = await api<ApiErrorResponse>(
      h,
      reader.jar,
      "POST",
      revStartReady.data.downloadPath,
      { downloadToken: revStartReady.data.downloadToken },
    );
    expect(revokedStage3.status).toBe(403);

    // Expiry blocks generation after TTL (5 minutes)
    const expStart = await api<StartCsvExportResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${project.id}/csv-exports`,
      {},
    );
    h.clock.advanceMs(6 * 60 * 1000);
    const expiredGen = await api<ApiErrorResponse>(
      h,
      admin.jar,
      "POST",
      expStart.data.generatePath,
      { downloadToken: expStart.data.downloadToken },
    );
    expect(expiredGen.status).toBe(409);
  });

  it("enforces bounded atomic CSV import (SEC-12/AC-18) including real-byte stream limit with forged header and full transaction rollback", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h, "admin@example.com", "Admin", true);
    const viewer = await signUpUser(h, "viewer@example.com", "Viewer");

    const wsId = (
      await api<CreateWorkspaceResponse>(h, admin.jar, "POST", "/api/v1/workspaces", {
        name: "Import WS",
        slug: "imp-ws",
      })
    ).data.workspace.id;
    await api(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/members`, {
      userId: viewer.userId,
      role: "viewer",
    });

    const project = (
      await api<ProjectResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/workspaces/${wsId}/projects`,
        { name: "Import Target", visibility: "workspace" },
      )
    ).data.project;

    const section = (
      await api<ProjectSectionResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/projects/${project.id}/sections`,
        { name: "Phase 1" },
      )
    ).data.section;

    const todoStatusName = project.statuses[0]!.name;

    // Missing custom upload header -> 400
    const missingHeader = await h.app.request(
      `http://prood.test/api/v1/projects/${project.id}/tasks/import-csv`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "text/csv; charset=utf-8",
        },
        body: "title\nShouldFail",
      },
    );
    expect(missingHeader.status).toBe(400);

    // Viewer denied -> 403
    const verifyImport = await guardRejectedWrite(h.db, taskTargets, {
      workspace_id: wsId, event_type: "task.csv_import.denied", channel: "web",
      actor_user_id: viewer.userId, target_id: project.id, reason_code: "FORBIDDEN",
    });
    const viewerRes = await h.app.request(
      `http://prood.test/api/v1/projects/${project.id}/tasks/import-csv`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: viewer.jar.toHeader(),
          "content-type": "text/csv; charset=utf-8",
          "x-prood-upload": "1",
        },
        body: "title\nViewerTask",
      },
    );
    expect(viewerRes.status).toBe(403);
    await verifyImport();
    expect(await h.db.uow.run(r => r.outbox.listAll())).toContainEqual(expect.objectContaining({
      eventType: "task.csv_import.denied", actorUserId: viewer.userId, targetId: project.id,
      outcome: "denied", reasonCode: "FORBIDDEN",
    }));

    // Oversized stream with forged small Content-Length -> 413 PAYLOAD_TOO_LARGE
    const overBytes = new Uint8Array(CSV_IMPORT_MAX_BYTES + 2048);
    overBytes.fill(0x61); // 'a'
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("title\n"));
        controller.enqueue(overBytes);
        controller.close();
      },
    });
    const tooLargeRes = await h.app.request(
      `http://prood.test/api/v1/projects/${project.id}/tasks/import-csv`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "text/csv; charset=utf-8",
          "x-prood-upload": "1",
          "content-length": "12",
        },
        body: stream,
        duplex: "half",
      } as RequestInit,
    );
    expect(tooLargeRes.status).toBe(413);

    const unknownColumn = await h.app.request(
      `http://prood.test/api/v1/projects/${project.id}/tasks/import-csv`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "text/csv; charset=utf-8",
          "x-prood-upload": "1",
        },
        body: "title,cf: typo\nFirst,\nSecond,private-value",
      },
    );
    expect(unknownColumn.status).toBe(400);
    const rejection = await unknownColumn.json();
    expect(rejection).toMatchObject({ error: { details: { errors: [{ row: 1, field: "cf: typo" }] } } });
    expect(JSON.stringify(rejection)).not.toContain("private-value");

    // Atomic rollback: row 2 valid, row 3 has unknown status -> 400 + 0 tasks created
    const partialBadCsv = [
      "title,status,section",
      `Valid Before Fail,${todoStatusName},${section.name}`,
      "Bad Status Row,NonExistentStatus,Phase 1",
    ].join("\n");
    const badRes = await h.app.request(
      `http://prood.test/api/v1/projects/${project.id}/tasks/import-csv`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "text/csv; charset=utf-8",
          "x-prood-upload": "1",
        },
        body: partialBadCsv,
      },
    );
    expect(badRes.status).toBe(400);
    const badBody = (await badRes.json()) as ApiErrorResponse;
    expect(
      (badBody.error.details?.errors as Array<{ row: number; field: string }>)?.[0]
        ?.field,
    ).toBe("status");

    const afterRollback = await api<TaskListResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/projects/${project.id}/tasks`,
    );
    expect(afterRollback.data.tasks).toHaveLength(0);

    // Over max rows -> 400 and 0 tasks created
    const overRowsCsv = [
      "title",
      ...Array.from({ length: CSV_IMPORT_MAX_ROWS + 1 }, (_, i) => `R${i}`),
    ].join("\n");
    const overRowsRes = await h.app.request(
      `http://prood.test/api/v1/projects/${project.id}/tasks/import-csv`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "text/csv; charset=utf-8",
          "x-prood-upload": "1",
        },
        body: overRowsCsv,
      },
    );
    expect(overRowsRes.status).toBe(400);

    // Happy import persists all tasks in target section/status
    const validCsv = [
      "title,description,status,section,task_kind,progress,start_on,due_on",
      `Imported One,Details,${todoStatusName},${section.name},task,50,2026-12-01,2026-12-05`,
      `Imported Gate,,${todoStatusName},,milestone,100,,2026-12-10`,
    ].join("\r\n");
    const okRes = await h.app.request(
      `http://prood.test/api/v1/projects/${project.id}/tasks/import-csv`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "text/csv; charset=utf-8",
          "x-prood-upload": "1",
        },
        body: validCsv,
      },
    );
    expect(okRes.status).toBe(201);
    const okBody = (await okRes.json()) as ImportTasksCsvResponse;
    expect(okBody.importedCount).toBe(2);
    expect((await h.db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.eventType === "task.csv_imported" && e.targetId === project.id))
      .toEqual([expect.objectContaining({ actorUserId: admin.userId, outcome: "succeeded" })]);
    expect(okBody.tasks[0]?.sectionId).toBe(section.id);
    expect(okBody.tasks[1]?.taskKind).toBe("milestone");
  });

  it("upgrades cleanly v37 -> v38 and preserves task_recurrences, task_recurrence_runs, and csv_export_jobs across backup/restore", async () => {
    const driver = targetDriver();
    const idGen = createSystemIdGenerator();
    const now = "2026-12-07T02:00:00.000Z";
    const keyMaterial = parseBackupKeyMaterial(randomBytes(32).toString("hex"));

    async function seedRecurrenceAndExport(db: KyselyBackedDatabaseClient) {
      const upgraded = await db.migrate();
      expect(upgraded).toEqual({ appliedVersions: [38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });
      const rerun = await db.migrate();
      expect(rerun).toEqual({ appliedVersions: [], currentVersion: 90 });

      const wksId = idGen.next("wks");
      const prjId = idGen.next("prj");
      const tskId = idGen.next("tsk");
      const spawnedTskId = idGen.next("tsk");
      const rcrId = idGen.next("rcr");
      const runId = idGen.next("rcr");
      const slotKey = "2026-12-10";
      const cexId = idGen.next("cex");

      await db.uow.run(async (repos) => {
        await repos.workspaces.create({
          id: wksId,
          slug: "mig38",
          name: "Mig38",
          createdAt: now,
        });
        await repos.projects.create({
          id: prjId,
          workspaceId: wksId,
          kind: "general",
          name: "P38",
          description: "",
          visibility: "workspace",
          color: null,
          icon: null,
          projectStatus: null,
          createdAt: now,
        });
        await repos.tasks.create({
          id: tskId,
          workspaceId: wksId,
          projectId: prjId,
          parentTaskId: null,
          sectionId: null,
          title: "Seeded Recurrence Task",
          description: "",
          statusId: null,
          assigneeId: null,
          startOn: null,
          dueOn: "2026-12-10",
          position: 1000,
          taskKind: "task",
          progress: 0,
          sortOrder: "a0",
          createdBy: null,
          createdAt: now,
        });
        await repos.taskRecurrences.create({
          id: rcrId,
          taskId: tskId,
          workspaceId: wksId,
          projectId: prjId,
          frequency: "weekly",
          interval: 1,
          daysOfWeekJson: "[1,3]",
          dayOfMonth: null,
          endMode: "never",
          endDate: null,
          maxOccurrences: null,
          enabled: true,
          createdAt: now,
        });
        await repos.tasks.create({
          id: spawnedTskId,
          workspaceId: wksId,
          projectId: prjId,
          parentTaskId: null,
          sectionId: null,
          title: "Spawned Recurrence Task",
          description: "",
          statusId: null,
          assigneeId: null,
          startOn: null,
          dueOn: "2026-12-17",
          position: 2000,
          taskKind: "task",
          progress: 0,
          sortOrder: "a1",
          createdBy: null,
          createdAt: now,
        });
        await repos.taskRecurrences.recordRun({
          id: runId,
          recurrenceId: rcrId,
          workspaceId: wksId,
          projectId: prjId,
          slotKey,
          sourceTaskId: tskId,
          spawnedTaskId: spawnedTskId,
          createdAt: now,
        });
        await repos.csvExportJobs.create({
          id: cexId,
          workspaceId: wksId,
          projectId: prjId,
          requestedByUserId: null,
          tokenHash: "abc123",
          format: "csv",
          expiresAt: "2026-12-07T02:05:00.000Z",
          createdAt: now,
        });
      });

      return { tskId, spawnedTskId, rcrId, slotKey, cexId };
    }

    if (driver === "sqlite") {
      const dir = mkdtempSync(join(tmpdir(), "prood-36-mig-sqlite-"));
      extraTempDirs.push(dir);
      const srcPath = join(dir, "src.sqlite");
      const dstPath = join(dir, "dst.sqlite");
      const bakPath = join(dir, "bak.enc");

      const srcDb = createSqliteDatabase({ filePath: srcPath });
      await srcDb.migrate({ targetVersion: 37 });
      const seeded = await seedRecurrenceAndExport(srcDb);

      const bak = await backupSqliteDatabase({
        sourcePath: srcPath,
        outputPath: bakPath,
        encryptionKey: keyMaterial,
        nextEpoch: idGen.next("epc"),
      });
      expect(bak.schemaVersion).toBe(90);
      await srcDb.close();

      await restoreSqliteDatabase({
        inputPath: bakPath,
        targetPath: dstPath,
        decryptionKey: keyMaterial,
        overwrite: true,
      });
      const dstDb = createSqliteDatabase({ filePath: dstPath });
      try {
        await dstDb.uow.run(async (repos) => {
          expect(
            (await repos.taskRecurrences.findByTaskId(seeded.tskId))?.frequency,
          ).toBe("weekly");
          const restoredRun = await repos.taskRecurrences.findRunBySlot(
            seeded.rcrId,
            seeded.slotKey,
          );
          expect(restoredRun).not.toBeNull();
          expect(restoredRun?.sourceTaskId).toBe(seeded.tskId);
          expect(restoredRun?.spawnedTaskId).toBe(seeded.spawnedTskId);
          expect(
            (await repos.csvExportJobs.findById(seeded.cexId))?.status,
          ).toBe("pending");
        });
      } finally {
        await dstDb.close();
      }
    } else {
      const databaseUrl = process.env.DATABASE_URL!;
      const srcSchema = `prood_36_src_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
      const dstSchema = `prood_36_dst_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
      extraSchemas.push(srcSchema, dstSchema);
      await createPostgresSchema(databaseUrl, srcSchema);
      await createPostgresSchema(databaseUrl, dstSchema);

      const srcDb = createPostgresDatabase({
        connectionString: databaseUrl,
        schema: srcSchema,
      });
      await srcDb.migrate({ targetVersion: 37 });
      const seeded = await seedRecurrenceAndExport(srcDb);

      const pgDir = mkdtempSync(join(tmpdir(), "prood-36-pg-bak-"));
      extraTempDirs.push(pgDir);
      const bakPath = join(pgDir, "snap.enc");
      const exported = await exportPostgresSchemaSnapshot({
        connectionString: databaseUrl,
        schema: srcSchema,
        outputPath: bakPath,
        encryptionKey: keyMaterial,
      });
      expect(exported.schemaVersion).toBe(90);
      await srcDb.close();

      const dstDb = createPostgresDatabase({
        connectionString: databaseUrl,
        schema: dstSchema,
      });
      await dstDb.migrate();
      await importPostgresSchemaSnapshot({
        connectionString: databaseUrl,
        schema: dstSchema,
        inputPath: bakPath,
        decryptionKey: keyMaterial,
      });
      try {
        await dstDb.uow.run(async (repos) => {
          expect(
            (await repos.taskRecurrences.findByTaskId(seeded.tskId))?.frequency,
          ).toBe("weekly");
          const restoredRun = await repos.taskRecurrences.findRunBySlot(
            seeded.rcrId,
            seeded.slotKey,
          );
          expect(restoredRun).not.toBeNull();
          expect(restoredRun?.sourceTaskId).toBe(seeded.tskId);
          expect(restoredRun?.spawnedTaskId).toBe(seeded.spawnedTskId);
          expect(
            (await repos.csvExportJobs.findById(seeded.cexId))?.status,
          ).toBe("pending");
        });
      } finally {
        await dstDb.close();
      }
    }
  });

  it("delivers task_recurrence.* SSE events with project isolation, triggers recurrence only on explicit completion (Board & bulk setStatus), and resolves case-distinct CSV status/section names without collision", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h, "admin-p2@example.com", "Admin", true);
    const otherMember = await signUpUser(
      h,
      "member-p2@example.com",
      "OtherMember",
    );

    const wsId = (
      await api<CreateWorkspaceResponse>(h, admin.jar, "POST", "/api/v1/workspaces", {
        name: "Codex Fixes WS",
        slug: "codex-fixes-ws",
      })
    ).data.workspace.id;
    await api(h, admin.jar, "POST", `/api/v1/workspaces/${wsId}/members`, {
      userId: otherMember.userId,
      role: "member",
    });

    const privProject = (
      await api<ProjectResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/workspaces/${wsId}/projects`,
        { name: "Private Recurrence", visibility: "private" },
      )
    ).data.project;

    const doneStatus = privProject.statuses.find((s) => s.category === "done")!;
    expect(doneStatus).toBeTruthy();

    // 1) SSE realtime delivery of task_recurrence.upserted / triggered / deleted with privacy isolation
    const adminSse = await connectSse(h, admin.jar, wsId);
    const memberSse = await connectSse(h, otherMember.jar, wsId);
    try {
      await adminSse.waitForFrame((f) => f.event === "ready", "admin ready");
      await memberSse.waitForFrame((f) => f.event === "ready", "member ready");

      const statusTask = (
        await api<TaskResponse>(
          h,
          admin.jar,
          "POST",
          `/api/v1/projects/${privProject.id}/tasks`,
          { title: "Board Done Recurrence", dueOn: "2026-12-10" },
        )
      ).data.task;

      await api(
        h,
        admin.jar,
        "PUT",
        `/api/v1/tasks/${statusTask.id}/recurrence`,
        { frequency: "daily", interval: 2 },
      );

      await adminSse.waitForFrame(
        (f) =>
          f.event === "change" &&
          (f.data as { eventType?: string; taskId?: string }).eventType ===
            "task_recurrence.upserted" &&
          (f.data as { taskId?: string }).taskId === statusTask.id,
        "task_recurrence.upserted",
      );

      // A board move alone must not spawn the next occurrence.
      const movedToDone = await api<TaskResponse>(
        h,
        admin.jar,
        "PATCH",
        `/api/v1/tasks/${statusTask.id}`,
        { statusId: doneStatus.id, expectedVersion: statusTask.version },
      );
      expect(movedToDone.status).toBe(200);
      expect(movedToDone.data.nextRecurringTask).toBeFalsy();
      expect(movedToDone.data.task.completedAt).toBeNull();
      const explicit = await api<TaskResponse>(h, admin.jar, "PATCH", `/api/v1/tasks/${statusTask.id}`, {
        expectedVersion: movedToDone.data.task.version, completedAt: "2026-12-10T10:00:00Z",
      });
      expect(explicit.status).toBe(200);
      const nextFromStatus = explicit.data.nextRecurringTask!;
      expect(nextFromStatus).toBeTruthy();
      expect(nextFromStatus.dueOn).toBe("2026-12-12");

      await adminSse.waitForFrame(
        (f) =>
          f.event === "change" &&
          (f.data as { eventType?: string }).eventType ===
            "task_recurrence.triggered",
        "task_recurrence.triggered",
      );

      // Read the transferred rule before deleting it.
      const nextRulePath = `/api/v1/tasks/${nextFromStatus.id}/recurrence`;
      const nextRule = (await api<TaskRecurrenceResponse>(h, admin.jar, "GET", nextRulePath)).data.recurrence;
      if (!nextRule) throw new Error("Expected transferred recurrence");
      const removedRule = await api<DeleteTaskRecurrenceResponse>(h, admin.jar, "DELETE", nextRulePath, {
        expectedRecurrenceId: nextRule.id, expectedVersion: nextRule.version,
      });
      expect(removedRule.data.deleted).toBe(true);
      await adminSse.waitForFrame(
        (f) =>
          f.event === "change" &&
          (f.data as { eventType?: string; taskId?: string }).eventType ===
            "task_recurrence.deleted" &&
          (f.data as { taskId?: string }).taskId === nextFromStatus.id,
        "task_recurrence.deleted",
      );

      // Outsider in workspace must receive ZERO private project recurrence events
      await new Promise((r) => setTimeout(r, 120));
      const leakedToOther = memberSse.frames.filter(
        (f) =>
          f.event === "change" &&
          (f.data as { projectId?: string }).projectId === privProject.id,
      );
      expect(leakedToOther).toHaveLength(0);
    } finally {
      adminSse.close();
      memberSse.close();
    }

    // 3) Only explicit bulk completion spawns a new task.
    const bulkStatusTask = (
      await api<TaskResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/projects/${privProject.id}/tasks`,
        { title: "Bulk SetStatus Recurrence", dueOn: "2026-12-20" },
      )
    ).data.task;
    await api(
      h,
      admin.jar,
      "PUT",
      `/api/v1/tasks/${bulkStatusTask.id}/recurrence`,
      { frequency: "daily", interval: 1 },
    );
    const bulkStatusRes = await api<BulkTaskEditResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${privProject.id}/tasks/bulk`,
      { action: "setStatus", statusId: doneStatus.id, taskIds: [bulkStatusTask.id], expectedVersions: { [bulkStatusTask.id]: bulkStatusTask.version } },
    );
    expect(bulkStatusRes.status).toBe(200);
    expect(bulkStatusRes.data.tasks?.[0]?.completedAt).toBeNull();
    const beforeComplete = await api<TaskListResponse>(h, admin.jar, "GET", `/api/v1/projects/${privProject.id}/tasks`);
    expect(beforeComplete.data.tasks.filter(t => t.title === "Bulk SetStatus Recurrence")).toHaveLength(1);
    expect((await api<BulkTaskEditResponse>(h, admin.jar, "POST", `/api/v1/projects/${privProject.id}/tasks/bulk`,
      { action: "complete", taskIds: [bulkStatusTask.id], expectedVersions: { [bulkStatusTask.id]: bulkStatusRes.data.tasks![0]!.version } })).status).toBe(200);
    const tasksAfterBulkStatus = await api<TaskListResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/projects/${privProject.id}/tasks`,
    );
    expect(
      tasksAfterBulkStatus.data.tasks.some(
        (t) => t.title === "Bulk SetStatus Recurrence" && t.dueOn === "2026-12-21",
      ),
    ).toBe(true);

    // 4) Case-distinct status/section names: exact match wins, ambiguous case variant rejects atomically
    const upperReview = await api<{ status: { id: string; name: string } }>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${privProject.id}/statuses`,
      { name: "Review", category: "in_progress" },
    );
    expect(upperReview.status).toBe(201);
    const lowerReview = await api<{ status: { id: string; name: string } }>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${privProject.id}/statuses`,
      { name: "review", category: "in_progress" },
    );
    expect(lowerReview.status).toBe(201);

    const exactImportRes = await h.app.request(
      `http://prood.test/api/v1/projects/${privProject.id}/tasks/import-csv`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "text/csv; charset=utf-8",
          "x-prood-upload": "1",
        },
        body: "title,status\nExact Upper,Review\nExact Lower,review\n",
      },
    );
    expect(exactImportRes.status).toBe(201);
    const exactImported = (await exactImportRes.json()) as ImportTasksCsvResponse;
    expect(exactImported.tasks[0]?.statusId).toBe(upperReview.data.status.id);
    expect(exactImported.tasks[1]?.statusId).toBe(lowerReview.data.status.id);

    const ambiguousRes = await h.app.request(
      `http://prood.test/api/v1/projects/${privProject.id}/tasks/import-csv`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "text/csv; charset=utf-8",
          "x-prood-upload": "1",
        },
        body: "title,status\nValid Should Rollback,Review\nAmbiguous Row,REVIEW\n",
      },
    );
    expect(ambiguousRes.status).toBe(400);
    const listAfterAmbiguous = await api<TaskListResponse>(
      h,
      admin.jar,
      "GET",
      `/api/v1/projects/${privProject.id}/tasks`,
    );
    expect(
      listAfterAmbiguous.data.tasks.some(
        (t) => t.title === "Valid Should Rollback",
      ),
    ).toBe(false);

    // 5) CSV payload is reclaimed on delivery (csv_payload = null) and expired jobs purge via retention & startCsvExport
    const dlStart = await api<StartCsvExportResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${privProject.id}/csv-exports`,
      {},
    );
    expect(dlStart.status).toBe(201);
    await api<GenerateCsvExportResponse>(
      h,
      admin.jar,
      "POST",
      dlStart.data.generatePath,
      { downloadToken: dlStart.data.downloadToken },
    );
    const readyRow = await h.db.kysely
      .selectFrom("csv_export_jobs")
      .select(["csv_payload", "status"])
      .where("id", "=", dlStart.data.exportJob.id)
      .executeTakeFirstOrThrow();
    expect(readyRow.status).toBe("ready");
    expect(readyRow.csv_payload).toBeTruthy();

    const deliveredDlRes = await h.app.request(
      `http://prood.test${dlStart.data.downloadPath}`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ downloadToken: dlStart.data.downloadToken }),
      },
    );
    expect(deliveredDlRes.status).toBe(200);
    const deliveredRow = await h.db.kysely
      .selectFrom("csv_export_jobs")
      .select(["csv_payload", "status"])
      .where("id", "=", dlStart.data.exportJob.id)
      .executeTakeFirstOrThrow();
    expect(deliveredRow.status).toBe("delivered");
    expect(deliveredRow.csv_payload).toBeNull();

    // Advance past 5m TTL so both delivered and abandoned ready jobs become expired & get purged by retention
    const abandoned = await api<StartCsvExportResponse>(
      h,
      admin.jar,
      "POST",
      `/api/v1/projects/${privProject.id}/csv-exports`,
      {},
    );
    await api<GenerateCsvExportResponse>(
      h,
      admin.jar,
      "POST",
      abandoned.data.generatePath,
      { downloadToken: abandoned.data.downloadToken },
    );
    h.clock.advanceMs(6 * 60 * 1000);
    const purgeRes = await createRetentionPurgeUseCase({
      uow: h.db.uow,
      clock: h.clock,
    }).purge();
    expect(purgeRes.csvExportJobsPurged).toBeGreaterThanOrEqual(2);
    const remainingAbandoned = await h.db.kysely
      .selectFrom("csv_export_jobs")
      .select("id")
      .where("id", "=", abandoned.data.exportJob.id)
      .executeTakeFirst();
    expect(remainingAbandoned).toBeUndefined();

    // 6) Subtask recurrence preserves the subtask's own section (distinct or explicit null) vs parent section
    const secA = (
      await api<ProjectSectionResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/projects/${privProject.id}/sections`,
        { name: "Parent Section A" },
      )
    ).data.section;
    const secB = (
      await api<ProjectSectionResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/projects/${privProject.id}/sections`,
        { name: "Subtask Section B" },
      )
    ).data.section;

    const parentTask = (
      await api<TaskResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/projects/${privProject.id}/tasks`,
        { title: "Parent Task", sectionId: secA.id },
      )
    ).data.task;
    const subInB = (
      await api<TaskResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/projects/${privProject.id}/tasks`,
        {
          parentTaskId: parentTask.id,
          title: "Subtask Own B",
          sectionId: secB.id,
          dueOn: "2026-12-10",
        },
      )
    ).data.task;
    await api(h, admin.jar, "PUT", `/api/v1/tasks/${subInB.id}/recurrence`, {
      frequency: "daily",
      interval: 1,
    });
    const subBCompleted = await api<TaskResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/tasks/${subInB.id}`,
      {
        completedAt: "2026-12-10T09:00:00.000Z",
        expectedVersion: subInB.version,
      },
    );
    expect(subBCompleted.data.nextRecurringTask?.sectionId).toBe(secB.id);

    const subUnsectioned = (
      await api<TaskResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/projects/${privProject.id}/tasks`,
        {
          parentTaskId: parentTask.id,
          title: "Subtask Explicit Null",
          sectionId: null,
          dueOn: "2026-12-10",
        },
      )
    ).data.task;
    await api(
      h,
      admin.jar,
      "PUT",
      `/api/v1/tasks/${subUnsectioned.id}/recurrence`,
      { frequency: "daily", interval: 1 },
    );
    const subNullCompleted = await api<TaskResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/tasks/${subUnsectioned.id}`,
      {
        completedAt: "2026-12-10T09:00:00.000Z",
        expectedVersion: subUnsectioned.version,
      },
    );
    expect(subNullCompleted.data.nextRecurringTask?.sectionId).toBeNull();

    // 7) Done-only project leaves spawned occurrence unstatused (null) so it starts incomplete and chains cleanly
    const doneOnlyProject = (
      await api<ProjectResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/workspaces/${wsId}/projects`,
        { name: "Done-Only Project", visibility: "workspace" },
      )
    ).data.project;
    for (const st of doneOnlyProject.statuses) {
      if (st.category !== "done") {
        const current = (await h.db.uow.run(r => r.statuses.listByProject(doneOnlyProject.id))).find(s => s.id === st.id)!;
        const delSt = await api(
          h,
          admin.jar,
          "DELETE",
          `/api/v1/projects/${doneOnlyProject.id}/statuses/${st.id}`,
          { expectedFieldId: current.fieldId!, expectedFieldVersion: current.fieldVersion! },
        );
        expect(delSt.status).toBe(200);
      }
    }
    const doneOnlyTask = (
      await api<TaskResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/projects/${doneOnlyProject.id}/tasks`,
        { title: "Unstatused Spawn", statusId: null, dueOn: "2026-12-15" },
      )
    ).data.task;
    await api(
      h,
      admin.jar,
      "PUT",
      `/api/v1/tasks/${doneOnlyTask.id}/recurrence`,
      { frequency: "daily", interval: 2 },
    );
    const doneOnlyCompleted = await api<TaskResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/tasks/${doneOnlyTask.id}`,
      {
        completedAt: "2026-12-15T10:00:00.000Z",
        expectedVersion: doneOnlyTask.version,
      },
    );
    const spawnedUnstatused = doneOnlyCompleted.data.nextRecurringTask!;
    expect(spawnedUnstatused).toBeTruthy();
    expect(spawnedUnstatused.statusId).toBeNull();
    expect(spawnedUnstatused.completedAt).toBeNull();

    // Completing spawnedUnstatused chains cleanly into the 3rd occurrence
    const doneOnlySecond = await api<TaskResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/tasks/${spawnedUnstatused.id}`,
      {
        completedAt: "2026-12-17T10:00:00.000Z",
        expectedVersion: spawnedUnstatused.version,
      },
    );
    expect(doneOnlySecond.data.nextRecurringTask?.dueOn).toBe("2026-12-19");

    // 8. Status automation, replay and undo must leave the recurrence in place.
    const autoProject = (
      await api<ProjectResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/workspaces/${wsId}/projects`,
        { name: "Auto Recurrence Project", visibility: "workspace" },
      )
    ).data.project;
    const autoTodoStatus = autoProject.statuses.find(
      (s) => s.category === "todo",
    )!;
    const autoDoneStatus = autoProject.statuses.find(
      (s) => s.category === "done",
    )!;
    const autoTask = (
      await api<TaskResponse>(
        h,
        admin.jar,
        "POST",
        `/api/v1/projects/${autoProject.id}/tasks`,
        {
          title: "Auto Recurring Task",
          statusId: autoTodoStatus.id,
          dueOn: "2026-12-20",
        },
      )
    ).data.task;
    await api(
      h,
      admin.jar,
      "PUT",
      `/api/v1/tasks/${autoTask.id}/recurrence`,
      { frequency: "daily", interval: 3 },
    );

    const workDeps = {
      uow: h.db.uow,
      idGenerator: h.idGenerator,
      clock: h.clock,
    };
    const workUseCases = createWorkUseCases(workDeps);
    const adminActor = {
      userId: admin.userId,
      actorType: "user" as const,
      channel: "web" as const,
    };
    const completeRuleDef: RuleDefinition = {
      when: "assignee.changed",
      apply: true,
      reversible: true,
      action: { field: "statusId", value: autoDoneStatus.id },
    };
    const publishAutoRule = await workUseCases.manageAutomation(
      adminActor,
      autoProject.id,
      "complete_on_assign",
      {
        op: "publish",
        revision: 0,
        delegate: admin.userId,
        definition: completeRuleDef,
      },
    );
    expect(publishAutoRule.ok).toBe(true);

    // Assigning admin emits task.updated -> automation delivery moves autoTask to done
    const triggerAssign = await api<TaskResponse>(
      h,
      admin.jar,
      "PATCH",
      `/api/v1/tasks/${autoTask.id}`,
      { assigneeId: admin.userId, expectedVersion: autoTask.version },
    );
    expect(triggerAssign.status).toBe(200);

    let nextRunIdx = 0;
    const didDeliver = await deliverNext(
      workDeps,
      wsId,
      () => `auto_rcr_run_${++nextRunIdx}`,
    );
    expect(didDeliver).toBe(true);

    const outboxEvents = await h.db.uow.run((repos) =>
      repos.outbox.listByWorkspace(wsId),
    );
    const assignEvent = outboxEvents
      .filter(
        (ev) =>
          ev.eventType === "task.updated" &&
          ev.targetId === autoTask.id &&
          ev.channel === "web",
      )
      .at(-1)!;
    const intent = await h.db.uow.run((repos) =>
      repos.automation.intent(wsId, assignEvent.eventId, "complete_on_assign"),
    );
    expect(intent).toBeTruthy();

    const receiptBeforeExec = await h.db.uow.run((repos) =>
      repos.automation.lookup(wsId, "auto_rcr_run_1"),
    );
    expect(receiptBeforeExec).toBeTruthy();

    const execRes = await workUseCases.executeAutomation(
      wsId,
      assignEvent.eventId,
      "complete_on_assign",
      "auto_rcr_run_1",
      autoProject.id,
      1,
    );
    expect(execRes.status).toBe("applied");

    // The workflow changes without spawning a new occurrence.
    const autoListAfter = (
      await api<TaskListResponse>(
        h,
        admin.jar,
        "GET",
        `/api/v1/projects/${autoProject.id}/tasks`,
      )
    ).data.tasks;
    expect(autoListAfter).toHaveLength(1);
    expect(autoListAfter[0]).toMatchObject({ id: autoTask.id, statusId: autoDoneStatus.id, completedAt: null });
    const retainedRule = await api<TaskRecurrenceResponse>(h, admin.jar, "GET",
      `/api/v1/tasks/${autoTask.id}/recurrence`);
    expect(retainedRule.data.recurrence?.occurrencesCreated).toBe(0);

    // Idempotent replay of executeAutomation does not spawn a duplicate
    const replayExecRes = await workUseCases.executeAutomation(
      wsId,
      assignEvent.eventId,
      "complete_on_assign",
      "auto_rcr_run_1",
      autoProject.id,
      1,
    );
    expect(replayExecRes.status).toBe("applied");
    const autoListAfterReplay = (
      await api<TaskListResponse>(
        h,
        admin.jar,
        "GET",
        `/api/v1/projects/${autoProject.id}/tasks`,
      )
    ).data.tasks;
    expect(autoListAfterReplay).toHaveLength(1);

    // Undo restores status back to todo without triggering another occurrence
    const undoRes = await workUseCases.decideAutomation(
      adminActor,
      autoProject.id,
      "complete_on_assign",
      "auto_rcr_run_1",
      "undo",
    );
    expect(undoRes.ok).toBe(true);
    const autoTaskAfterUndo = (
      await api<TaskResponse>(h, admin.jar, "GET", `/api/v1/tasks/${autoTask.id}`)
    ).data.task;
    expect(autoTaskAfterUndo.statusId).toBe(autoTodoStatus.id);
    const autoListAfterUndo = (
      await api<TaskListResponse>(
        h,
        admin.jar,
        "GET",
        `/api/v1/projects/${autoProject.id}/tasks`,
      )
    ).data.tasks;
    expect(autoListAfterUndo).toHaveLength(1);
  });
});
