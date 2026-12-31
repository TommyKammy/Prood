import { fixtureWrite } from "../fixture-submission.js";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkUseCases,
  type UnitOfWork,
} from "@prood/application";
import {
  type DbDriverKind,
  type MeResponse,
  type ProjectResponse,
  type RealtimeChangeEventDto,
  type TaskResponse,
} from "@prood/contracts";
import { isValidEntityId, type UserId, type WorkspaceId } from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresRealtimeListener,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import {
  createApp,
  createNodeAppListener,
  shutdownServerResources,
} from "@prood/server";
import { enableExampleDomainSignups } from "./v12-helpers.js";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const AUTH_SECRET = "prood-stage2-13a-sse-load-sla-secret-32-chars!";
const RETENTION_NOW = "2026-11-30T12:00:00.000Z";

class CookieJar {
  private cookies = new Map<string, string>();

  updateFrom(res: Response): void {
    for (const header of res.headers.getSetCookie()) {
      const firstPart = header.split(";")[0];
      if (!firstPart) continue;
      const eqIdx = firstPart.indexOf("=");
      if (eqIdx <= 0) continue;
      const name = firstPart.slice(0, eqIdx).trim();
      const value = firstPart.slice(eqIdx + 1).trim();
      if (value === "") {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  toHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }
}

interface ParsedSseFrame {
  id: string | null;
  event: string;
  data: unknown;
}

interface SseHandle {
  status: number;
  frames: ParsedSseFrame[];
  waitForFrame(
    predicate: (frame: ParsedSseFrame) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<ParsedSseFrame>;
  close(): void;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

async function connectSseClient(url: string, jar: CookieJar): Promise<SseHandle> {
  const controller = new AbortController();
  const headers = new Headers();
  headers.set("accept", "text/event-stream");
  const cookieHeader = jar.toHeader();
  if (cookieHeader) headers.set("cookie", cookieHeader);

  const res = await fetch(url, {
    method: "GET",
    headers,
    signal: controller.signal,
  });

  const frames: ParsedSseFrame[] = [];
  let closed = !res.ok || !res.body;
  const frameWaiters: Array<() => void> = [];
  const notifyAll = () => {
    for (const waiter of frameWaiters.splice(0)) waiter();
  };
  const markClosed = () => {
    closed = true;
    notifyAll();
  };

  if (res.ok && res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    void (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const normalized = buffer.replace(/\r\n/g, "\n");
          let rest = normalized;
          let sepIdx: number;
          while ((sepIdx = rest.indexOf("\n\n")) !== -1) {
            const block = rest.slice(0, sepIdx);
            rest = rest.slice(sepIdx + 2);
            if (!block.trim() || block.startsWith(":")) continue;
            let id: string | null = null;
            let event = "message";
            const dataLines: string[] = [];
            for (const line of block.split("\n")) {
              if (line.startsWith(":")) continue;
              const colonIdx = line.indexOf(":");
              const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
              const rawValue = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
              const value = rawValue.startsWith(" ") ? rawValue.slice(1) : rawValue;
              if (field === "id") id = value;
              else if (field === "event") event = value;
              else if (field === "data") dataLines.push(value);
            }
            if (dataLines.length > 0) {
              const rawData = dataLines.join("\n");
              let data: unknown = rawData;
              try {
                data = JSON.parse(rawData);
              } catch {
                // Keep raw string for non-JSON frames.
              }
              frames.push({ id, event, data });
              notifyAll();
            }
          }
          buffer = rest;
        }
      } catch {
        // Expected on abort/close.
      } finally {
        markClosed();
      }
    })();
  }

  const handle: SseHandle = {
    status: res.status,
    frames,
    async waitForFrame(predicate, label, timeoutMs = 10_000) {
      const existing = frames.find(predicate);
      if (existing) return existing;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = frames.find(predicate);
        if (hit) return hit;
        if (closed) throw new Error(`SSE closed before frame: ${label}`);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 40);
          frameWaiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      throw new Error(`Timed out waiting for SSE frame: ${label}`);
    },
    close() {
      controller.abort();
      markClosed();
    },
  };

  cleanups.push(async () => {
    handle.close();
  });
  return handle;
}

describe(`Stage 2 PR 13a SSE 50-connection write latency SLA (${targetDb})`, () => {
  it("keeps p95 write transaction latency <= 50 ms while 50 SSE streams are live", async () => {
    let db: KyselyBackedDatabaseClient;
    let connectionString: string | undefined;
    let schema: string | undefined;

    if (targetDb === "sqlite") {
      const dir = mkdtempSync(join(tmpdir(), "prood-13a-sla-sqlite-"));
      db = createSqliteDatabase({
        filePath: join(dir, "prood.sqlite"),
        busyTimeoutMs: 15_000,
        maxRetryAttempts: 12,
        retryBaseDelayMs: 25,
      });
      cleanups.push(async () => {
        await db.close();
        rmSync(dir, { recursive: true, force: true });
      });
    } else {
      connectionString = process.env.DATABASE_URL;
      if (!connectionString) {
        throw new Error("DATABASE_URL must be set when PROOD_TEST_DB=postgres");
      }
      schema = `prood_13a_sla_${Date.now().toString(36)}_${Math.random()
        .toString(36)
        .slice(2, 8)}`;
      await createPostgresSchema(connectionString, schema);
      db = createPostgresDatabase({
        connectionString,
        schema,
        maxPoolSize: 10,
        readMaxPoolSize: 8,
        maxRetryAttempts: 10,
        retryBaseDelayMs: 25,
        lockTimeoutMs: 15_000,
        statementTimeoutMs: 30_000,
      });
      cleanups.push(async () => {
        await db.close();
        await dropPostgresSchema(connectionString!, schema!);
      });
    }

    await db.migrate();
    await enableExampleDomainSignups(db);

    let captureTransaction = false;
    let lastTransactionMs = 0;
    const baseRunReadOnly = db.uow.runReadOnly?.bind(db.uow);
    const probeUow: UnitOfWork = {
      run: async (fn) => {
        if (!captureTransaction) {
          return db.uow.run(fn);
        }
        const started = performance.now();
        try {
          return await db.uow.run(fn);
        } finally {
          lastTransactionMs = performance.now() - started;
        }
      },
      runReadOnly: baseRunReadOnly
        ? (fn) => baseRunReadOnly(fn)
        : undefined,
    };

    const httpServer: HttpServer = createServer();
    await new Promise<void>((resolve) => {
      httpServer.listen(0, "127.0.0.1", () => resolve());
    });
    const address = httpServer.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected ephemeral TCP port");
    }
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const clock = { now: () => new Date() };
    const ids = createSystemIdGenerator();
    const realtimeHub = createRealtimeHub();
    const shutdownSignal = new AbortController();

    const auth = createBetterAuthAdapter({
      db,
      secret: AUTH_SECRET,
      baseURL: baseUrl,
      trustedOrigins: [baseUrl],
      mcpResource: `${baseUrl}/mcp`,
      clock,
    });
    const listener =
      targetDb === "postgres"
        ? await createPostgresRealtimeListener({
            connectionString: connectionString!,
            schema,
            onNotify: (notifiedWorkspaceId) => {
              if (isValidEntityId("wks", notifiedWorkspaceId)) {
                realtimeHub.notify(notifiedWorkspaceId as WorkspaceId);
              }
            },
            onError: () => {},
          })
        : undefined;

    const writeRealtimeHub = listener
      ? {
          subscribe: realtimeHub.subscribe,
          notify: (workspaceId: WorkspaceId) => {
            if (!listener.isConnected()) {
              realtimeHub.notify(workspaceId);
            }
          },
        }
      : realtimeHub;

    const workUseCases = createWorkUseCases({
      uow: probeUow,
      idGenerator: ids,
      clock,
      realtimeHub: writeRealtimeHub,
      auth,
    });

    const app = createApp({
      clock,
      dbHealth: db,
      auth,
      uow: db.uow,
      idGenerator: ids,
      realtimeHub: writeRealtimeHub,
      realtime: {
        // PostgreSQL uses LISTEN/NOTIFY for immediate wakeups; a longer poll is
        // the safety net, not the primary delivery path.
        pollIntervalMs: targetDb === "postgres" ? 2_000 : 200,
        heartbeatIntervalMs: 30_000,
        retryMs: 500,
        sessionCacheTtlMs: 5_000,
        maxBufferedBytes: 1_000_000,
        maxBackpressureMs: 60_000,
        shutdownSignal: shutdownSignal.signal,
      },
    });
    httpServer.on("request", createNodeAppListener(app));

    let serverClosed = false;
    const closeServer = async () => {
      if (serverClosed) return;
      serverClosed = true;
      shutdownSignal.abort();
      await shutdownServerResources({
        server: httpServer,
        closeRealtime: () => shutdownSignal.abort(),
        closeRealtimeListener: listener ? () => listener.close() : undefined,
        closeDb: async () => {},
        timeoutMs: 3_000,
      });
    };
    cleanups.push(closeServer);

    async function apiRequest(
      path: string,
      init: { method?: string; json?: unknown; jar?: CookieJar } = {},
    ): Promise<Response> {
      const headers = new Headers();
      headers.set("origin", baseUrl);
      if (init.jar) {
        const cookieHeader = init.jar.toHeader();
        if (cookieHeader) headers.set("cookie", cookieHeader);
      }
      let body: string | undefined;
      if (init.json !== undefined) {
        headers.set("content-type", "application/json");
        body = JSON.stringify(init.json);
      }
      const response = await fetch(`${baseUrl}${path}`, fixtureWrite(path, {
        method: init.method ?? "GET",
        headers,
        body,
      }));
      init.jar?.updateFrom(response);
      return response;
    }

    const jar = new CookieJar();
    const signUp = await apiRequest("/api/auth/sign-up/email", {
      method: "POST",
      jar,
      json: {
        email: "load-alice@example.com",
        password: "prood-13a-password-123",
        name: "Load Alice",
      },
    });
    expect(signUp.status).toBe(200);
    const me = ((await (await apiRequest("/api/v1/me", { jar })).json()) as MeResponse);
    const aliceUserId = me.user.id as UserId;

    const workspaceId = ids.next("wks") as WorkspaceId;
    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: workspaceId,
        slug: "load-ws",
        name: "Load Workspace",
        createdAt: RETENTION_NOW,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId,
        userId: aliceUserId,
        role: "admin",
        createdAt: RETENTION_NOW,
      });
      await repos.workspaceSettings.upsert({
        workspaceId,
        defaultLocale: "en",
        devProjectsEnabled: true,
        updatedAt: RETENTION_NOW,
      });
    });

    const projectResponse = await apiRequest(
      `/api/v1/workspaces/${workspaceId}/projects`,
      {
        method: "POST",
        jar,
        json: { name: "Load Project", visibility: "workspace" },
      },
    );
    expect(projectResponse.status).toBe(201);
    const project = ((await projectResponse.json()) as ProjectResponse).project;

    const taskResponse = await apiRequest(
      `/api/v1/projects/${project.id}/tasks`,
      {
        method: "POST",
        jar,
        json: { title: "Load latency task" },
      },
    );
    expect(taskResponse.status).toBe(201);
    const task = ((await taskResponse.json()) as TaskResponse).task;

    const handles: SseHandle[] = [];
    try {
      const opened = await Promise.all(
        Array.from({ length: 50 }, () =>
          connectSseClient(
            `${baseUrl}/api/v1/workspaces/${workspaceId}/events`,
            jar,
          ),
        ),
      );
      handles.push(...opened);
      expect(opened.every((handle) => handle.status === 200)).toBe(true);
      await Promise.all(
        opened.map((handle, index) =>
          handle.waitForFrame(
            (frame) => frame.event === "ready",
            `load ready ${index}`,
            10_000,
          ),
        ),
      );

      const actor = {
        userId: aliceUserId,
        actorType: "user" as const,
        channel: "web" as const,
      };

      // waitForFrame searches the entire history. A different event ID can
      // still belong to an older write, leaving delivery work in the next sample.
      const waitForDelivery = (updated: TaskResponse["task"]) =>
        Promise.all(
          handles.map((handle, index) =>
            handle.waitForFrame(
              (frame) => {
                const change = frame.data as Partial<RealtimeChangeEventDto> | null;
                return (
                  frame.event === "change" &&
                  !!frame.id &&
                  change?.eventType === "task.updated" &&
                  change.taskId === updated.id &&
                  change.version === updated.version
                );
              },
              `load client ${index} task ${updated.id} version ${updated.version}`,
            ),
          ),
        );

      for (let index = 0; index < 10; index += 1) {
        const result = await workUseCases.updateTask(actor, task.id, {
          title: `warmup-${index}`,
        });
        if (!result.ok) throw new Error(`Warmup ${index}: ${result.code}`);
        await waitForDelivery(result.data.task);
      }
      await new Promise((resolve) => setTimeout(resolve, 250));

      const samples: number[] = [];
      const endToEndSamples: number[] = [];
      for (let index = 0; index < 50; index += 1) {
        const started = performance.now();
        captureTransaction = true;
        let result: Awaited<ReturnType<typeof workUseCases.updateTask>>;
        try {
          result = await workUseCases.updateTask(actor, task.id, {
            title: `measured-${index}`,
          });
        } finally {
          captureTransaction = false;
        }
        const elapsed = performance.now() - started;
        samples.push(lastTransactionMs);
        endToEndSamples.push(elapsed);
        if (!result.ok) {
          throw new Error(`Write ${index}: ${result.status}:${result.code}`);
        }
        await waitForDelivery(result.data.task);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      expect(samples).toHaveLength(50);
      expect(
        handles.some((handle) =>
          handle.frames.some((frame) => frame.event === "revoked"),
        ),
      ).toBe(false);

      const sorted = [...samples].sort((a, b) => a - b);
      const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1]!;
      const median = sorted[Math.floor(sorted.length / 2)]!;
      const e2eSorted = [...endToEndSamples].sort((a, b) => a - b);
      const e2eP95 = e2eSorted[Math.ceil(e2eSorted.length * 0.95) - 1]!;
      console.log(
        `[13a] SSE 50 connections live write transaction p95 (${targetDb}): ${p95.toFixed(2)} ms ` +
          `(median ${median.toFixed(2)} ms, max ${sorted.at(-1)!.toFixed(2)} ms; ` +
          `end-to-end p95 ${e2eP95.toFixed(2)} ms)`,
      );
      expect(p95).toBeLessThanOrEqual(50);
    } finally {
      for (const handle of handles) {
        handle.close();
      }
      await closeServer();
    }
  }, 120_000);
});
