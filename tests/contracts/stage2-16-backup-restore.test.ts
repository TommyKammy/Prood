import { createKnowledgeUseCases } from "@prood/feature-knowledge/server";
import { tablesWithMarker } from "../tables-with-marker.js";
import { applyRecovery, assertRecoveryReady, captureRecovery } from "@prood/persistence-common";
import { exportRecovery, reconcileRestore } from "@prood/worker";
import { runJournaledRestoreCli } from "../journaled-restore.js";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  exchangeBusinessAppSecret,
  createRealtimeHub,
  createRealtimeUseCases,
  createSystemIdGenerator,
  createWorkUseCases,
} from "@prood/application";
import type { DbDriverKind } from "@prood/contracts";
import type { UserId, WorkspaceId } from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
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
import {
  createApp,
  createNodeAppListener,
  runAdminCli,
  shutdownServerResources,
} from "@prood/server";

const AUTH_SECRET = "prood-stage2-16-backup-restore-secret-32chars";

function targetDriver(): DbDriverKind {
  const value = process.env.PROOD_TEST_DB;
  if (value !== "sqlite" && value !== "postgres") {
    throw new Error(
      `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(value)})`,
    );
  }
  return value;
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

interface SseFrame {
  id: string | null;
  event: string;
  data: unknown;
}

interface SseHandle {
  status: number;
  frames: SseFrame[];
  waitForFrame(
    predicate: (frame: SseFrame) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<SseFrame>;
  close(): void;
}

async function openSse(
  url: string,
  jar: CookieJar,
  lastEventId?: string,
): Promise<SseHandle> {
  const controller = new AbortController();
  const res = await fetch(url, {
    headers: {
      accept: "text/event-stream",
      cookie: jar.toHeader(),
      ...(lastEventId ? { "last-event-id": lastEventId } : {}),
    },
    signal: controller.signal,
  });

  const frames: SseFrame[] = [];
  const waiters: Array<() => void> = [];
  let closed = false;
  const notify = () => {
    while (waiters.length > 0) waiters.shift()!();
  };

  if (res.body) {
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
              const colon = line.indexOf(":");
              const field = colon === -1 ? line : line.slice(0, colon);
              const raw = colon === -1 ? "" : line.slice(colon + 1);
              const val = raw.startsWith(" ") ? raw.slice(1) : raw;
              if (field === "id") id = val;
              else if (field === "event") event = val;
              else if (field === "data") dataLines.push(val);
            }
            if (dataLines.length > 0) {
              const rawData = dataLines.join("\n");
              let parsed: unknown = rawData;
              try {
                parsed = JSON.parse(rawData);
              } catch {
                // Keep raw text for non-JSON frames.
              }
              frames.push({ id, event, data: parsed });
              notify();
            }
          }
          buffer = rest;
        }
      } catch {
        // Expected on abort.
      } finally {
        closed = true;
        notify();
      }
    })();
  }

  return {
    status: res.status,
    frames,
    async waitForFrame(predicate, label, timeoutMs = 8_000) {
      const existing = frames.find(predicate);
      if (existing) return existing;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = frames.find(predicate);
        if (hit) return hit;
        if (closed) throw new Error(`SSE stream closed before frame: ${label}`);
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 40);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      throw new Error(
        `Timed out waiting for SSE frame (${label}). Seen: ${JSON.stringify(frames)}`,
      );
    },
    close() {
      controller.abort();
      closed = true;
      notify();
    },
  };
}

async function startHttpServerForDb(db: KyselyBackedDatabaseClient): Promise<{
  baseUrl: string;
  workUseCases: ReturnType<typeof createWorkUseCases>;
  realtimeUseCases: ReturnType<typeof createRealtimeUseCases>;
  signIn(email: string, password: string): Promise<CookieJar>;
  signUp(email: string, name: string, password: string): Promise<{ jar: CookieJar; userId: UserId }>;
  close(): Promise<void>;
}> {
  const httpServer: HttpServer = createServer();
  await new Promise<void>((resolve) => {
    httpServer.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = httpServer.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected ephemeral port");
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const clock = { now: () => new Date() };
  const ids = createSystemIdGenerator();
  const realtimeHub = createRealtimeHub();
  const shutdown = new AbortController();

  const auth = createBetterAuthAdapter({
    db,
    secret: AUTH_SECRET,
    baseURL: baseUrl,
    trustedOrigins: [baseUrl],
    mcpResource: `${baseUrl}/mcp`,
    clock,
  });
  const workUseCases = createWorkUseCases({
    uow: db.uow,
    idGenerator: ids,
    clock,
    realtimeHub,
    auth,
  });
  const realtimeUseCases = createRealtimeUseCases({
    uow: db.uow,
    clock,
    idGenerator: ids,
  });
  const app = createApp({
    clock,
    dbHealth: db,
    auth,
    uow: db.uow,
    idGenerator: ids,
    trustedOrigins: [baseUrl],
    realtimeHub,
    realtime: {
      pollIntervalMs: 30,
      heartbeatIntervalMs: 15_000,
      shutdownSignal: shutdown.signal,
    },
  });
  httpServer.on("request", createNodeAppListener(app));

  async function signIn(email: string, password: string): Promise<CookieJar> {
    const jar = new CookieJar();
    const res = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: baseUrl },
      body: JSON.stringify({ email, password }),
    });
    jar.updateFrom(res);
    expect(res.status).toBe(200);
    return jar;
  }

  async function signUp(email: string, name: string, password: string) {
    const jar = new CookieJar();
    const res = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: baseUrl },
      body: JSON.stringify({ email, name, password }),
    });
    jar.updateFrom(res);
    expect(res.status).toBe(200);
    const meRes = await fetch(`${baseUrl}/api/v1/me`, {
      headers: { cookie: jar.toHeader() },
    });
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as { user: { id: UserId } };
    return { jar, userId: me.user.id };
  }

  return {
    baseUrl,
    workUseCases,
    realtimeUseCases,
    signIn,
    signUp,
    async close() {
      shutdown.abort();
      await shutdownServerResources({
        server: httpServer,
        closeDb: () => Promise.resolve(),
        timeoutMs: 3000,
      });
    },
  };
}

describe(`Stage 2 PR 16 — Encrypted Backup, Full-Table Restore, Finalize & SSE Resync (${targetDriver()})`, () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  it("verifies encrypted backup, tamper rejection, unfinalized restore guards, zero key collisions, SSE resync, and outbox/automation eventId reconciliation", async () => {
    const driver = targetDriver();
    const tempDir = mkdtempSync(join(tmpdir(), `prood-pr16-${driver}-`));
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

    let primaryDb: KyselyBackedDatabaseClient;
    let primarySqlitePath: string | null = null;
    let pgUrl: string | null = null;
    let primarySchema: string | null = null;

    if (driver === "sqlite") {
      primarySqlitePath = join(tempDir, "primary.sqlite");
      primaryDb = createSqliteDatabase({ filePath: primarySqlitePath });
      cleanups.push(async () => primaryDb.close());
    } else {
      pgUrl = process.env.DATABASE_URL!;
      expect(pgUrl).toBeTruthy();
      primarySchema = `pr16_src_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      await createPostgresSchema(pgUrl, primarySchema);
      primaryDb = createPostgresDatabase({
        connectionString: pgUrl,
        schema: primarySchema,
      });
      cleanups.push(async () => {
        await primaryDb.close();
        await dropPostgresSchema(pgUrl!, primarySchema!);
      });
    }
    await primaryDb.migrate();

    const primarySrv = await startHttpServerForDb(primaryDb);
    cleanups.push(() => primarySrv.close());

    const password = "BackupRestorePass!123";
    const bootstrapOut: string[] = [];
    const bootCode = await runAdminCli(["admin", "bootstrap-token"], {
      db: primaryDb,
      env: {
        ...process.env,
        PROOD_BASE_URL: primarySrv.baseUrl,
        PROOD_AUTH_SECRET: AUTH_SECRET,
      },
      writeLine: (line) => bootstrapOut.push(line),
    });
    expect(bootCode).toBe(0);
    const bootToken = (JSON.parse(bootstrapOut[bootstrapOut.length - 1]!) as { token: string }).token;
    const bootRes = await fetch(`${primarySrv.baseUrl}/api/v1/bootstrap/admin`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: primarySrv.baseUrl },
      body: JSON.stringify({
        token: bootToken,
        email: "backup-admin@example.test",
        displayName: "Backup Admin",
        password,
      }),
    });
    expect(bootRes.status).toBe(201);
    const adminJar = await primarySrv.signIn("backup-admin@example.test", password);
    const meRes = await fetch(`${primarySrv.baseUrl}/api/v1/me`, {
      headers: { cookie: adminJar.toHeader() },
    });
    expect(meRes.status).toBe(200);
    const adminId = ((await meRes.json()) as { user: { id: UserId } }).user.id;
    const adminActor = {
      userId: adminId,
      actorType: "user" as const,
      channel: "web" as const,
    };

    const wsRes = await primarySrv.workUseCases.createWorkspace(adminActor, {
      name: "Recovery Workspace",
      slug: "recovery-ws",
    });
    expect(wsRes.ok).toBe(true);
    if (!wsRes.ok) throw new Error(wsRes.code);
    const workspaceId = wsRes.data.workspace.id as WorkspaceId;

    const app = await primarySrv.workUseCases.manageBusinessApps(adminActor, workspaceId, {
      kind: "create", input: { displayName: "Restore test", origin: "https://crm.example",
        ownerId: adminId, operations: ["task.read"] },
    });
    if (!app.ok) throw new Error(app.code);
    const appId = app.data.apps[0]!.id;
    const issued = await primarySrv.workUseCases.manageBusinessApps(adminActor, workspaceId, {
      kind: "rotate", id: appId, input: { expectedVersion: 1 },
    });
    if (!issued.ok || !issued.data.clientSecret) throw new Error("Credential missing");
    const oldSecret = issued.data.clientSecret;
    const token = await primarySrv.workUseCases.issueBusinessAppToken({ clientId: appId, secret: oldSecret });
    expect("accessToken" in token).toBe(true);

    // Enable dev projects at workspace level.
    const displayedWorkspace = await primarySrv.workUseCases.getWorkspaceSettings(adminActor,
      workspaceId);
    if (!displayedWorkspace.ok) throw new Error(displayedWorkspace.code);
    const wsSettingsRes = await primarySrv.workUseCases.updateWorkspaceSettings(
      adminActor,
      workspaceId,
      {
      expectedUpdatedAt: displayedWorkspace.data.settings.updatedAt, devProjectsEnabled: true },
    );
    expect(wsSettingsRes.ok).toBe(true);

    // Create a dev project (prefix DEV) and a private project.
    const devProjRes = await primarySrv.workUseCases.createProject(
      adminActor,
      workspaceId,
      { name: "Core Engineering", kind: "general", visibility: "workspace" },
    );
    expect(devProjRes.ok).toBe(true);
    if (!devProjRes.ok) throw new Error(devProjRes.code);
    const devProjectId = devProjRes.data.project.id;
    const statusTodo = devProjRes.data.project.statuses[0]!.id;
    const statusInProgress = devProjRes.data.project.statuses[1]!.id;

    const enableDevRes = await primarySrv.workUseCases.enableDevProject(
      adminActor,
      devProjectId,
      { prefix: "DEV", startStatusId: statusInProgress },
    );
    expect(enableDevRes.ok).toBe(true);

    const privateProjRes = await primarySrv.workUseCases.createProject(
      adminActor,
      workspaceId,
      { name: "Classified", kind: "general", visibility: "private" },
    );
    expect(privateProjRes.ok).toBe(true);

    // Publish an automation rule so automation_rules / automation_deliveries /
    // automation_receipts are populated and reconciled across backup/restore.
    const ruleRes = await primarySrv.workUseCases.manageAutomation(
      adminActor,
      devProjectId,
      "auto-assign",
      {
        op: "publish",
        revision: 0,
        delegate: adminId,
        definition: {
          when: "status.changed",
          action: { field: "assigneeId", value: adminId },
        },
      },
    );
    expect(ruleRes.ok).toBe(true);

    // Create DEV-1 (parent), DEV-2 (subtask), DEV-3 (soft-deleted so counter=3).
    const t1Res = await primarySrv.workUseCases.createTask(
      adminActor,
      devProjectId,
      { title: "Parent Task 1", statusId: statusTodo },
    );
    expect(t1Res.ok).toBe(true);
    if (!t1Res.ok) throw new Error(t1Res.code);
    expect(t1Res.data.task.issueKey).toBe("DEV-1");

    const t2Res = await primarySrv.workUseCases.createTask(
      adminActor,
      devProjectId,
      {
        title: "Subtask 2",
        parentTaskId: t1Res.data.task.id,
        statusId: statusTodo,
      },
    );
    expect(t2Res.ok).toBe(true);
    if (!t2Res.ok) throw new Error(t2Res.code);
    expect(t2Res.data.task.issueKey).toBe("DEV-2");

    const t3Res = await primarySrv.workUseCases.createTask(
      adminActor,
      devProjectId,
      { title: "Soft-Deleted Task 3", statusId: statusTodo },
    );
    expect(t3Res.ok).toBe(true);
    if (!t3Res.ok) throw new Error(t3Res.code);
    expect(t3Res.data.task.issueKey).toBe("DEV-3");

    // Trigger status.changed to emit an automation_delivery, then record a receipt.
    const updateRes = await primarySrv.workUseCases.updateTask(
      adminActor,
      t1Res.data.task.id,
      { statusId: statusInProgress, expectedVersion: t1Res.data.task.version },
    );
    expect(updateRes.ok).toBe(true);

    const deleteRes = await primarySrv.workUseCases.deleteTask(
      adminActor,
      t3Res.data.task.id,
      { expectedVersion: t3Res.data.task.version },
    );
    expect(deleteRes.ok).toBe(true);

    // Insert a matching Draflow automation receipt row so full ledger parity is verified.
    const deliveryRows = await primaryDb.kysely
      .selectFrom("automation_deliveries")
      .selectAll()
      .execute();
    expect(deliveryRows.length).toBeGreaterThanOrEqual(1);
    const firstDelivery = deliveryRows[0]!;
    const draflowRunId = "run_dr_reconcile_001";
    await primaryDb.kysely
      .insertInto("automation_receipts")
      .values({
        workspace_id: workspaceId,
        run_id: draflowRunId,
        event_id: firstDelivery.event_id,
        rule_id: firstDelivery.rule_id,
        result_json: JSON.stringify({ applied: true }),
        decision: "keep",
        created_at: new Date().toISOString(),
      })
      .execute();

    // Capture live SSE cursor BEFORE taking the backup.
    const liveSse = await openSse(
      `${primarySrv.baseUrl}/api/v1/workspaces/${workspaceId}/events`,
      adminJar,
    );
    cleanups.push(async () => liveSse.close());
    expect(liveSse.status).toBe(200);
    const readyFrame = await liveSse.waitForFrame(
      (f) => f.event === "ready",
      "primary ready",
    );
    const cursorBeforeBackup = (readyFrame.data as { cursor: string }).cursor;
    expect(cursorBeforeBackup).toBeTruthy();

    // Record pre-backup epoch and outbox/automation event IDs for reconciliation.
    const primaryEpochRow = await primaryDb.kysely
      .selectFrom("realtime_retention_state")
      .select("epoch")
      .where("id", "=", 1)
      .executeTakeFirstOrThrow();
    const primaryEpoch = primaryEpochRow.epoch;

    const preBackupOutboxIds = (
      await primaryDb.kysely
        .selectFrom("outbox_events")
        .select("event_id")
        .orderBy("event_id", "asc")
        .execute()
    ).map((r) => r.event_id);
    expect(preBackupOutboxIds.length).toBeGreaterThanOrEqual(5);

    const backupKey = parseBackupKeyMaterial(randomBytes(32));
    const wrongKey = parseBackupKeyMaterial(randomBytes(32));
    const archivePath = join(tempDir, `backup-${driver}.prood.bak`);

    // Keep the purge fixture outside the existing outbox replay assertions.
    if (!privateProjRes.ok) throw new Error(privateProjRes.code);
    const secret = privateProjRes.data.project;
    const shared = await primarySrv.workUseCases.createProject(adminActor, workspaceId,
      { name: "Recovery public source", kind: "general", visibility: "workspace" });
    if (!shared.ok) throw new Error(shared.code);
    const root = await primarySrv.workUseCases.createTask(adminActor, shared.data.project.id,
      { title: "Moved to private", statusId: shared.data.project.statuses[0]!.id });
    if (!root.ok) throw new Error(root.code);
    const rootId = root.data.task.id;
    const inherited = await primarySrv.workUseCases.createTask(adminActor, shared.data.project.id,
      { title: "Inherited access", parentTaskId: rootId, statusId: shared.data.project.statuses[0]!.id });
    if (!inherited.ok) throw new Error(inherited.code);
    // F3 × F4: a restored backup contains both the original and derived copies.
    const marker = "purge" + randomBytes(10).toString("hex");
    const createInput = {
      title: marker + " parent", description: marker + " body",
      statusId: secret.statuses[0]!.id, idempotencyKey: "f5-task-create",
    };
    const doomed = await primarySrv.workUseCases.createTask(adminActor, secret.id, createInput);
    if (!doomed.ok) throw new Error(doomed.code);
    expect((await primarySrv.workUseCases.updateTask(adminActor, doomed.data.task.id, {
      title: marker + " edited", expectedVersion: doomed.data.task.version,
    })).ok).toBe(true);
    const survivor = await primarySrv.workUseCases.createTask(adminActor, secret.id,
      { title: "Detached child", parentTaskId: doomed.data.task.id, statusId: secret.statuses[0]!.id });
    if (!survivor.ok) throw new Error(survivor.code);
    const destination = await primarySrv.workUseCases.createTask(adminActor, secret.id,
      { title: "New parent", statusId: secret.statuses[0]!.id });
    if (!destination.ok) throw new Error(destination.code);
    const moved = await primarySrv.workUseCases.createTask(adminActor, secret.id,
      { title: "Reparented child", parentTaskId: doomed.data.task.id, statusId: secret.statuses[0]!.id });
    if (!moved.ok) throw new Error(moved.code);
    let concurrentTaskId: string | undefined;
    const live = primaryDb.kysely;
    const originalPolicy = await live.updateTable("replay_policy")
      .set({ legacy_cutover: "2035-01-01T00:00:00.000Z" }).where("singleton", "=", 1)
      .returningAll().executeTakeFirstOrThrow();
    await live.insertInto("legacy_replay_guards").values({
      service: "integration", principal: appId, operation: "task.create", key_digest: "pre-restore",
      retire_at: "2035-01-01T00:00:00.000Z",
    }).execute();
    // A restored copy must not recover permission to call the worker API.
    const expires = "2099-01-01T00:00:00.000Z";
    await live.insertInto("ai_workers").values({
      id: "worker", workspace_id: workspaceId, display_name: "Restore test", owner_id: adminId,
      backup_owner_id: null, status: "active", expires_at: expires, generation: 1, version: 1,
    }).execute();
    await live.insertInto("worker_duties").values({
      id: "duty", worker_id: "worker", name: "Review", origins_json: '["https://crm.example"]',
    }).execute();
    await live.insertInto("worker_grants").values({
      duty_id: "duty", project_id: secret.id, operation: "claim",
    }).execute();
    await live.insertInto("worker_credentials").values({
      digest: "old-secret", duty_id: "duty", valid_until: null,
    }).execute();
    await live.insertInto("worker_tokens").values({
      digest: "old-token", credential_digest: "old-secret", audience: "worker", expires_at: expires,
    }).execute();
    await live.insertInto("worker_limits").values({ bucket: "worker", period: "old", attempts: 1 }).execute();
    for (const [state, taskId, projectId] of [
      ["pending", rootId, shared.data.project.id],
      ["working", survivor.data.task.id, secret.id],
      ["waiting", moved.data.task.id, secret.id],
      ["review", destination.data.task.id, secret.id],
      ["closed", destination.data.task.id, secret.id],
    ] as const) {
      await live.insertInto("worker_assignments").values({
        id: state, task_id: taskId, project_id: projectId, duty_id: "duty", state, version: 1,
        claim_id: state === "working" || state === "waiting" ? state : null,
        expires_at: state === "working" ? expires : null, reason: null,
      }).execute();
    }
    const link = {
      appId, recordType: "course", recordId: "C-012", purpose: "review", recordLabel: "講座 C-012",
      url: "https://crm.example/course/C-012?tab=review#details", sourceState: "open",
    } as const;
    const doomedId = doomed.data.task.id;
    await live.insertInto("worker_operations").values({
      duty_id: "duty", key_digest: "before-restore", assignment_id: "working", operation: "claim",
      fingerprint: "old", claim_id: "working", task_version: 1, state: "working",
      lease_until: expires, input_hash: "previous", expires_at: expires,
    }).execute();
    await live.insertInto("business_app_requests").values({
      app_id: appId, operation: "task.create", key_digest: "before-restore", fingerprint: "old",
      requester_digest: null, task_id: doomedId, result: "created", task_version: 1,
      state: "triage", expires_at: expires,
    }).execute();
    await primaryDb.uow.run(async repos => {
      await repos.businessApps.attachSource(rootId, link);
      await repos.businessApps.attachSource(rootId, { ...link, purpose: "update", recordLabel: null, sourceState: "resolved" });
      await repos.businessApps.attachSource(doomedId, { ...link, recordId: marker, url: "https://crm.example/" + marker });
    });
    const snapshotLinks = await live.selectFrom("task_source_links").selectAll().where("app_id", "=", appId)
      .orderBy("task_id").orderBy("purpose").execute();
    expect(snapshotLinks).toHaveLength(3);
    const time = new Date().toISOString();
    const timestamps = { created_at: time, updated_at: time };
    const removed = "usr_01j00000000000000000000001";
    const demoted = "usr_01j00000000000000000000002";
    const reader = { ...adminActor, userId: "usr_01j00000000000000000000003" as UserId };
    for (const id of [removed, demoted, reader.userId]) {
      await live.insertInto("users").values({ id, email: id + "@example.test", display_name: id,
        disabled_at: null, tokens_valid_after: null, ...timestamps }).execute();
      await live.insertInto("workspace_memberships").values({ id, workspace_id: workspaceId,
        user_id: id, role: id === reader.userId ? "member" : "admin", ...timestamps }).execute();
      if (id === reader.userId) continue;
      await live.insertInto("project_memberships").values({ id, project_id: secret.id,
        user_id: id, role: "admin", ...timestamps }).execute();
    }
    await live.insertInto("approval_delegations").values({ id: "old-grant", workspace_id: workspaceId,
      from_user_id: adminId, to_user_id: demoted, starts_at_ms: Date.now(), ends_at_ms: Date.now() + 3600000,
      revoked_at_ms: null, request_key: "old-grant", created_at: time }).execute();
    const notesFor = (db: KyselyBackedDatabaseClient) => createKnowledgeUseCases({
      uow: db.uow, idGenerator: createSystemIdGenerator(), clock: { now: () => new Date() },
    });
    const knowledge = notesFor(primaryDb);
    const noteInput = { projectId: secret.id, title: marker + " note" };
    const note = await knowledge.createNote(adminActor, workspaceId, noteInput, "f5-note-create");
    if (!note.ok) throw new Error(note.code);
    const noteId = note.data.note.id;
    const edited = await knowledge.updateNote(adminActor, noteId, {
      expectedVersion: note.data.note.version, title: noteInput.title,
      docJson: JSON.stringify({ version: 1, id: noteId, title: noteInput.title,
        blocks: [{ id: "b1", type: "paragraph", text: [{ text: marker + " content" }], props: {}, children: [] }] }),
    });
    if (!edited.ok) throw new Error(edited.code);
    const oauth = { id: "recovery", clientId: "recovery", disabled: null, userId: null,
      createdAt: time, name: "Recovery", redirectUris: "[]" };
    await live.insertInto("oauthClient").values(oauth).execute();
    await live.insertInto("oauthAccessToken").values({ id: "old", clientId: oauth.clientId,
      token: "prior-token", sessionId: null, userId: null, referenceId: null, authorizationCodeId: null,
      requestedUserInfoClaims: null, resources: null, refreshId: null, createdAt: time, revoked: null,
      expiresAt: new Date(Date.now() + 3600000).toISOString(), scopes: '["mcp:read"]', confirmation: null }).execute();
    await live.updateTable("instance_settings").set({ mcp_clients: '["recovery"]' }).execute();
    const recoveryEnv = { PROOD_RECOVERY_DIR: join(tempDir, "exports") };
    if (driver === "postgres") {
      const snapshots = await Promise.all([captureRecovery(primaryDb), captureRecovery(primaryDb)]);
      expect(new Set(snapshots.map(s => s.generation)).size).toBe(2);
    }
    await exportRecovery(primaryDb, recoveryEnv);
    let restoredDb: KyselyBackedDatabaseClient;
    let restoredSchema: string | null = null;

    if (driver === "sqlite") {
      // 1. Online SQLite backup (encrypted) pre-rotates backup epoch without touching live DB.
      const backupRes = await backupSqliteDatabase({
        sourcePath: primarySqlitePath!,
        outputPath: archivePath,
        encryptionKey: backupKey,
      });
      expect(backupRes.encrypted).toBe(true);
      expect(backupRes.previousEpoch).toBe(primaryEpoch);
      expect(backupRes.rotatedEpoch).toBeTruthy();
      expect(backupRes.rotatedEpoch).not.toBe(primaryEpoch);
      expect(backupRes.schemaVersion).toBeGreaterThanOrEqual(11);

      // Confirm live primary DB epoch was NOT modified by backup!
      const liveEpochAfterBackup = (
        await primaryDb.kysely
          .selectFrom("realtime_retention_state")
          .select("epoch")
          .where("id", "=", 1)
          .executeTakeFirstOrThrow()
      ).epoch;
      expect(liveEpochAfterBackup).toBe(primaryEpoch);

      // Wrong key & tampered archive must be rejected.
      await expect(
        restoreSqliteDatabase({
          inputPath: archivePath,
          targetPath: join(tempDir, "wrong-key.sqlite"),
          decryptionKey: wrongKey,
        }),
      ).rejects.toThrow(/decryption failed/i);

      const tamperedPath = join(tempDir, "tampered.bak");
      const tamperedBytes = new Uint8Array(readFileSync(archivePath));
      tamperedBytes[tamperedBytes.length - 5]! ^= 0xff;
      writeFileSync(tamperedPath, tamperedBytes);
      await expect(
        restoreSqliteDatabase({
          inputPath: tamperedPath,
          targetPath: join(tempDir, "tampered.sqlite"),
          decryptionKey: backupKey,
        }),
      ).rejects.toThrow(/decryption failed/i);

      // 2. Unfinalized SQLite restore safety net: restore WITHOUT calling `finalize`,
      //    connect an existing SSE client with pre-backup cursor -> pre-rotated epoch forces `resync`!
      const unfinalizedPath = join(tempDir, "unfinalized.sqlite");
      const unfinalizedRes = await restoreSqliteDatabase({
        inputPath: archivePath,
        targetPath: unfinalizedPath,
        decryptionKey: backupKey,
      });
      expect(unfinalizedRes.epoch).toBe(backupRes.rotatedEpoch);

      const unfinalizedDb = createSqliteDatabase({ filePath: unfinalizedPath });
      cleanups.push(() => unfinalizedDb.close());
      const unfinalizedSrv = await startHttpServerForDb(unfinalizedDb);
      cleanups.push(() => unfinalizedSrv.close());

      const unfinalizedJar = await unfinalizedSrv.signIn(
        "backup-admin@example.test",
        password,
      );
      const unfinalizedSse = await openSse(
        `${unfinalizedSrv.baseUrl}/api/v1/workspaces/${workspaceId}/events`,
        unfinalizedJar,
        cursorBeforeBackup,
      );
      cleanups.push(async () => unfinalizedSse.close());
      expect(unfinalizedSse.status).toBe(200);
      const preRotatedResync = await unfinalizedSse.waitForFrame(
        (f) => f.event === "resync",
        "SQLite pre-rotated backup epoch resync without finalize",
      );
      expect((preRotatedResync.data as { reason?: string }).reason).toBeTruthy();

      // 3. Production SQLite restore into a separate file + mandatory `restore finalize`.
      const finalizedPath = join(tempDir, "restored-finalized.sqlite");
      await restoreSqliteDatabase({
        inputPath: archivePath,
        targetPath: finalizedPath,
        decryptionKey: backupKey,
      });
      restoredDb = createSqliteDatabase({ filePath: finalizedPath });
      cleanups.push(() => restoredDb.close());
    } else {
      // Freeze the recovery read after it saw the task set. A separate connection
      // writes a task and snapshots the backup before recovery can publish.
      let backup: ReturnType<typeof exportPostgresSchemaSnapshot> | undefined;
      const overlapping = live.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          if (!backup && result.rows.some(row => row.id === doomed.data.task.id && "parent_task_id" in row)) {
            const added = await primarySrv.workUseCases.createTask(adminActor, secret.id,
              { title: "Created during capture", statusId: secret.statuses[0]!.id });
            if (!added.ok) throw new Error(added.code);
            concurrentTaskId = added.data.task.id;
            backup = exportPostgresSchemaSnapshot({
              connectionString: pgUrl!, schema: primarySchema!, outputPath: archivePath, encryptionKey: backupKey,
            });
            await backup;
          }
          return result;
        },
      });
      await exportRecovery({ ...primaryDb, driver, kysely: overlapping }, recoveryEnv);
      if (!backup) throw new Error("Recovery and backup did not overlap");
      const exportRes = await backup;
      expect(exportRes.encrypted).toBe(true);
      expect(exportRes.tableCount).toBeGreaterThanOrEqual(20);
      expect(exportRes.schemaVersion).toBeGreaterThanOrEqual(11);

      // Wrong key & tampered archive must be rejected.
      const dummySchema = `pr16_bad_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      await expect(
        importPostgresSchemaSnapshot({
          connectionString: pgUrl!,
          schema: dummySchema,
          inputPath: archivePath,
          decryptionKey: wrongKey,
        }),
      ).rejects.toThrow(/decryption failed/i);

      const tamperedPath = join(tempDir, "tampered-pg.bak");
      const tamperedBytes = new Uint8Array(readFileSync(archivePath));
      tamperedBytes[tamperedBytes.length - 5]! ^= 0xff;
      writeFileSync(tamperedPath, tamperedBytes);
      await expect(
        importPostgresSchemaSnapshot({
          connectionString: pgUrl!,
          schema: dummySchema,
          inputPath: tamperedPath,
          decryptionKey: backupKey,
        }),
      ).rejects.toThrow(/decryption failed/i);

      // 2. Unfinalized PostgreSQL restore txid guard (`refuse` AND `auto-finalize`):
      const unfinalizedSchema = `pr16_unfin_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      await importPostgresSchemaSnapshot({
        connectionString: pgUrl!,
        schema: unfinalizedSchema,
        inputPath: archivePath,
        decryptionKey: backupKey,
      });
      const unfinalizedDb = createPostgresDatabase({
        connectionString: pgUrl!,
        schema: unfinalizedSchema,
      });
      cleanups.push(async () => {
        await unfinalizedDb.close();
        await dropPostgresSchema(pgUrl!, unfinalizedSchema);
      });

      // Simulate restored realtime_events carrying higher txid from an older/busier cluster.
      await unfinalizedDb.kysely.executeQuery({
        sql: "UPDATE realtime_events SET txid = ((pg_snapshot_xmax(pg_current_snapshot())::text::bigint + 500000)::text::xid8)",
        parameters: [],
        query: { kind: "UpdateQueryNode" } as never,
        queryId: { queryId: "pr16-txid-bump" },
      });

      const guardUseCases = createRealtimeUseCases({
        uow: unfinalizedDb.uow,
        clock: { now: () => new Date() },
        idGenerator: createSystemIdGenerator(),
      });
      const refuseRes = await guardUseCases.checkPostgresTxidGuard({
        mode: "refuse",
      });
      expect(refuseRes.ok).toBe(false);
      expect(refuseRes.action).toBe("refused");

      const autoFinalizeRes = await guardUseCases.checkPostgresTxidGuard({
        mode: "auto-finalize",
      });
      expect(autoFinalizeRes.ok).toBe(true);
      expect(autoFinalizeRes.action).toBe("finalized");
      expect(autoFinalizeRes.epoch).toBeTruthy();
      expect(autoFinalizeRes.epoch).not.toBe(primaryEpoch);

      const remainingAfterAuto = await unfinalizedDb.kysely
        .selectFrom("realtime_events")
        .select("seq")
        .execute();
      expect(remainingAfterAuto).toHaveLength(0);

      // 3. Full separate-schema PostgreSQL restore + mandatory `restore finalize`.
      const finalizedSchema = `pr16_dst_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      restoredSchema = finalizedSchema;
      await importPostgresSchemaSnapshot({
        connectionString: pgUrl!,
        schema: finalizedSchema,
        inputPath: archivePath,
        decryptionKey: backupKey,
      });
      restoredDb = createPostgresDatabase({
        connectionString: pgUrl!,
        schema: finalizedSchema,
      });
      cleanups.push(async () => {
        await restoredDb.close();
        await dropPostgresSchema(pgUrl!, finalizedSchema);
      });
    }

    await restoredDb.migrate();
    const target = { db: restoredDb, schemaName: restoredSchema };
    // A future table may return decoded JSONB objects rather than text.
    const probe = restoredDb.kysely.withTables<{ purge_probe: { payload: string } }>();
    await probe.schema.createTable("purge_probe")
      .addColumn("payload", driver === "postgres" ? "jsonb" : "text").execute();
    try {
      await probe.insertInto("purge_probe").values({
        payload: JSON.stringify({ results: [{ body: marker }] }),
      }).execute();
      expect(await tablesWithMarker(target, marker)).toEqual(expect.arrayContaining([
        "tasks", "notes", "note_revisions", "business_event_data", "task_activity_events",
        "idempotency_records", "purge_probe",
      ]));
    } finally {
      await probe.schema.dropTable("purge_probe").execute();
    }
    await expect(assertRecoveryReady(restoredDb)).rejects.toThrow(/pending/);
    await expect(exportRecovery(restoredDb, recoveryEnv)).rejects.toThrow(/pending/);
    await expect(reconcileRestore(restoredDb, recoveryEnv)).rejects.toThrow(/follow this backup/);
    await expect(assertRecoveryReady(restoredDb)).rejects.toThrow(/pending/);
    expect((await primarySrv.workUseCases.getTask(reader, rootId)).ok).toBe(true);
    const transfer = await primarySrv.workUseCases.moveTask(adminActor, rootId, { projectId: secret.id });
    if (!transfer.ok) throw new Error(transfer.code);
    expect(await primarySrv.workUseCases.getTask(reader, rootId)).toMatchObject({ ok: false, status: 404 });
    await live.deleteFrom("project_memberships").where("user_id", "=", removed).execute();
    await live.deleteFrom("workspace_memberships").where("user_id", "=", removed).execute();
    await live.updateTable("users").set({ disabled_at: time }).where("id", "=", removed).execute();
    await live.updateTable("project_memberships").set({ role: "viewer" }).where("user_id", "=", demoted).execute();
    await live.updateTable("workspace_memberships").set({ role: "member" }).where("user_id", "=", demoted).execute();
    expect((await knowledge.deleteNote(adminActor, noteId, { expectedVersion: edited.data.note.version })).ok).toBe(true);
    expect((await primarySrv.workUseCases.purgeTrashItem(adminActor, workspaceId, "note", noteId)).ok).toBe(true);
    await live.updateTable("approval_delegations").set({ revoked_at_ms: Date.now() }).where("id", "=", "old-grant").execute();
    await live.updateTable("oauthClient").set({ disabled: driver === "postgres" ? true : 1 }).where("id", "=", oauth.id).execute();
    await live.updateTable("tasks").set({ parent_task_id: null, project_id: secret.id }).where("id", "=", survivor.data.task.id).execute();
    await live.updateTable("tasks").set({ parent_task_id: destination.data.task.id })
      .where("id", "=", moved.data.task.id).execute();
    const liveDoomed = await primarySrv.workUseCases.getTask(adminActor, doomed.data.task.id);
    if (!liveDoomed.ok) throw new Error(liveDoomed.code);
    expect((await primarySrv.workUseCases.deleteTask(adminActor, doomed.data.task.id, {
      expectedVersion: liveDoomed.data.task.version,
    })).ok).toBe(true);
    expect((await primarySrv.workUseCases.purgeTrashItem(adminActor, workspaceId, "task", doomed.data.task.id)).ok).toBe(true);
    expect(await tablesWithMarker({ db: primaryDb, schemaName: primarySchema }, marker)).toEqual([]);
    await live.insertInto("project_memberships").values({ id: "restricted", project_id: devProjectId,
      user_id: demoted, role: "viewer", ...timestamps }).execute();
    await live.deleteFrom("oauthAccessToken").execute();
    await live.updateTable("instance_settings").set({ mcp_clients: '["new-client"]' }).execute();
    await exportRecovery(primaryDb, recoveryEnv);
    await expect(reconcileRestore(restoredDb, { ...recoveryEnv, PROOD_RECOVERY_STOPPED_AT: "invalid" }))
      .rejects.toThrow(/invalid source stop time/);
    const future = Date.now() + 901000;
    const clockSpy = vi.spyOn(Date, "now").mockReturnValue(future);
    try {
      await expect(reconcileRestore(restoredDb, recoveryEnv)).rejects.toThrow(/Stale recovery export/);
    } finally {
      clockSpy.mockRestore();
    }
    const restored = restoredDb.kysely;
    const readLinks = () => restored.selectFrom("task_source_links").selectAll().where("app_id", "=", appId)
      .orderBy("task_id").orderBy("purpose").execute();
    expect(await readLinks()).toEqual(snapshotLinks);
    // Fail after updating users. The whole transaction, including the permit, must roll back.
    const interrupted = await captureRecovery(primaryDb);
    const relocated = interrupted.tasks.find(t => t.id === rootId)!;
    relocated.project_id = "missing-project";
    await expect(applyRecovery(restoredDb, interrupted, time)).rejects.toThrow(/destination project/);
    await expect(assertRecoveryReady(restoredDb)).rejects.toThrow(/pending/);
    relocated.project_id = secret.id;
    const child = interrupted.tasks.find(t => t.id === moved.data.task.id)!;
    child.parent_task_id = "missing-parent";
    await expect(applyRecovery(restoredDb, interrupted, time)).rejects.toThrow(/surviving parent/);
    await expect(assertRecoveryReady(restoredDb)).rejects.toThrow(/pending/);
    child.parent_task_id = destination.data.task.id;
    interrupted.workspaces.find(m => m.user_id === demoted)!.role = "invalid";
    await expect(applyRecovery(restoredDb, interrupted, time)).rejects.toThrow(/Unknown recovery role/);
    expect((await restored.selectFrom("users").select("disabled_at").where("id", "=", removed)
      .executeTakeFirstOrThrow()).disabled_at).toBeNull();
    await expect(assertRecoveryReady(restoredDb)).rejects.toThrow(/pending/);
    expect(await restored.selectFrom("oauthAccessToken").select("id").execute()).toEqual([{ id: "old" }]);
    expect(await restored.selectFrom("auth_session").select("id").executeTakeFirst()).toBeDefined();
    expect(await restored.selectFrom("business_app_credentials").select("app_id").execute()).toHaveLength(1);
    expect(await restored.selectFrom("business_app_tokens").select("audience").execute()).toHaveLength(1);
    expect(await readLinks()).toEqual(snapshotLinks);
    expect(await restored.selectFrom("worker_tokens").select("digest").execute()).toEqual([{ digest: "old-token" }]);
    expect(await restored.selectFrom("worker_assignments").select("state").execute()).toHaveLength(5);
    const policy = () => restored.selectFrom("replay_policy").selectAll().executeTakeFirstOrThrow();
    expect(await policy()).toEqual(originalPolicy);
    expect(await restored.selectFrom("legacy_replay_guards").select("key_digest").execute())
      .toEqual([{ key_digest: "pre-restore" }]);
    expect(await restored.selectFrom("worker_operations").select("key_digest").execute())
      .toEqual([{ key_digest: "before-restore" }]);
    expect(await restored.selectFrom("business_app_requests").select("task_id").execute())
      .toEqual([{ task_id: doomedId }]);
    // Run mandatory `prood restore finalize` CLI on the restored DB.
    const finalizeOutput: string[] = [];
    const exitCode = await runJournaledRestoreCli(["restore", "finalize"], {
      source: primaryDb,
      db: restoredDb,
      writeLine: (line) => finalizeOutput.push(line),
    });
    expect(exitCode).toBe(0);
    await assertRecoveryReady(restoredDb);
    expect((await policy()).generation).not.toBe(originalPolicy.generation);
    expect((await policy()).legacy_cutover).toBeNull();
    expect(await policy()).toMatchObject({ worker_cutover: new Date(0).toISOString(),
      integration_cutover: new Date(0).toISOString() });
    expect(await restored.selectFrom("legacy_replay_guards").selectAll().execute()).toEqual([]);
    expect(await restored.selectFrom("worker_operations").selectAll().execute()).toEqual([]);
    expect(await restored.selectFrom("business_app_requests").select(["key_digest", "task_id"]).execute())
      .toEqual([{ key_digest: "before-restore", task_id: null }]);
    expect(await readLinks()).toEqual(snapshotLinks.filter(row => row.task_id === rootId));
    expect(await restoredDb.uow.run(repos => repos.businessApps.findOpenSource(link))).toBe(rootId);
    expect(await restored.selectFrom("business_app_credentials").select("app_id").execute()).toHaveLength(0);
    expect(await restored.selectFrom("business_app_tokens").select("audience").execute()).toHaveLength(0);
    expect(await restored.selectFrom("business_app_token_limits").select("attempts").execute()).toHaveLength(0);
    expect(await restored.selectFrom("business_apps").selectAll().where("id", "=", appId).executeTakeFirst())
      .toMatchObject({ status: "suspended", operations_json: "[]", project_ids_json: "[]", version: 3 });
    expect(await restoredDb.uow.run(repos => exchangeBusinessAppSecret(repos, appId, oldSecret, new Date()))).toBeNull();
    expect(await restored.selectFrom("ai_workers").selectAll().executeTakeFirstOrThrow())
      .toMatchObject({ status: "suspended", generation: 2, version: 2 });
    expect(await restored.selectFrom("worker_duties").select("origins_json").execute()).toEqual([{ origins_json: "[]" }]);
    for (const table of ["worker_tokens", "worker_credentials", "worker_limits", "worker_grants"] as const) {
      expect(await restored.selectFrom(table).selectAll().execute()).toEqual([]);
    }
    const recoveredWork = await restored.selectFrom("worker_assignments")
      .select(["id", "state", "claim_id", "expires_at", "version", "reason"]).orderBy("id").execute();
    expect(recoveredWork).toEqual([
      { id: "closed", state: "closed", claim_id: null, expires_at: null, version: 1, reason: null },
      ...["pending", "review", "waiting", "working"].map(id => ({
        id, state: "returned", claim_id: null, expires_at: null, version: 2, reason: "restore",
      })),
    ]);
    expect(await tablesWithMarker(target, marker)).toEqual([]);
    expect((await restored.selectFrom("tasks").select("parent_task_id")
      .where("id", "=", moved.data.task.id).executeTakeFirstOrThrow()).parent_task_id).toBe(destination.data.task.id);
    if (driver === "postgres") {
      expect(concurrentTaskId).toBeDefined();
      expect(await restored.selectFrom("tasks").select("id").where("id", "=", concurrentTaskId!)
        .executeTakeFirst()).toEqual({ id: concurrentTaskId });
    }
    expect((await restored.selectFrom("approval_delegations").select("revoked_at_ms")
      .where("id", "=", "old-grant").executeTakeFirstOrThrow()).revoked_at_ms).not.toBeNull();
    expect((await restored.selectFrom("oauthClient").select("disabled")
      .where("id", "=", oauth.id).executeTakeFirstOrThrow()).disabled).toBeTruthy();
    expect(await restored.selectFrom("tasks").select(["parent_task_id", "project_id"])
      .where("id", "=", survivor.data.task.id).executeTakeFirstOrThrow()).toEqual({ parent_task_id: null, project_id: secret.id });
    expect(await restored.selectFrom("oauthAccessToken").select("id").execute()).toEqual([]);
    expect((await restored.selectFrom("instance_settings").select("mcp_clients").executeTakeFirstOrThrow()).mcp_clients).toBe("[]");
    expect((await restored.selectFrom("users").select("tokens_valid_after").where("id", "=", adminId)
      .executeTakeFirstOrThrow()).tokens_valid_after).toBeTruthy();
    expect(await restored.selectFrom("auth_session").select("id").execute()).toEqual([]);
    expect(await restored.selectFrom("users").select("disabled_at").where("id", "=", removed)
      .executeTakeFirstOrThrow()).toEqual({ disabled_at: time });
    expect(await restored.selectFrom("project_memberships").select("role")
      .where("user_id", "=", demoted).where("project_id", "=", devProjectId).execute()).toEqual([{ role: "viewer" }]);
    for (const table of ["project_memberships", "workspace_memberships"] as const) {
      expect(await restored.selectFrom(table).select("id").where("user_id", "=", removed).execute()).toEqual([]);
      expect(await restored.selectFrom(table).select("role").where("id", "=", demoted)
        .executeTakeFirstOrThrow()).toEqual({ role: table === "project_memberships" ? "viewer" : "member" });
    }
    expect(await restored.selectFrom("tasks").select("id").where("id", "=", doomed.data.task.id).execute()).toEqual([]);
    expect(await restored.selectFrom("notes").select("id").where("id", "=", noteId).execute()).toEqual([]);
    const finalizeJson = JSON.parse(finalizeOutput[0]!) as {
      restored: boolean;
      epoch: string;
      previousEpoch: string;
    };
    expect(finalizeJson.restored).toBe(true);
    expect(finalizeJson.epoch).toBeTruthy();
    expect(finalizeJson.epoch).not.toBe(primaryEpoch);

    // Verify realtime_events was emptied by `restore finalize`.
    const rtAfterFinalize = await restoredDb.kysely
      .selectFrom("realtime_events")
      .select("seq")
      .execute();
    expect(rtAfterFinalize).toHaveLength(0);

    // Start server against restored DB and verify SSE resync -> live update -> zero key collisions.
    const restoredSrv = await startHttpServerForDb(restoredDb);
    cleanups.push(() => restoredSrv.close());
    // Direct use cases throw to roll back the write. HTTP and MCP translate this
    // refusal to a 409, without exposing the deleted text.
    for (const replay of [
      () => restoredSrv.workUseCases.createTask(adminActor, secret.id, createInput),
      () => notesFor(restoredDb).createNote(adminActor, workspaceId, noteInput, "f5-note-create"),
    ]) {
      const rejection = await replay().then(() => { throw new Error("Purged creation replay succeeded"); },
        (error: unknown) => error);
      expect(rejection).toMatchObject({ code: "REPLAY_EXPIRED", status: 409 });
      expect(JSON.stringify(rejection)).not.toContain(marker);
    }
    expect(await tablesWithMarker(target, marker)).toEqual([]);
    expect(await restoredSrv.workUseCases.getTask(reader, rootId, { includeSourceLinks: true }))
      .toMatchObject({ ok: false, status: 404 });
    expect(await restoredSrv.workUseCases.getTask(adminActor, rootId, { includeSourceLinks: true }))
      .toMatchObject({ ok: true, data: { sourceLinks: [
        { ...link, appName: "Restore test" },
        { ...link, purpose: "update", recordLabel: null, sourceState: "resolved" },
      ] } });
    for (const id of [rootId, inherited.data.task.id]) {
      expect(await restoredSrv.workUseCases.getTask(reader, id)).toMatchObject({ ok: false, status: 404 });
      const visible = await restoredSrv.workUseCases.getTask(adminActor, id);
      if (!visible.ok) throw new Error(visible.code);
      expect(visible.data.task.statusId).toBe(secret.statuses[0]!.id);
    }
    expect((await fetch(`${restoredSrv.baseUrl}/api/v1/me`, {
      headers: { cookie: adminJar.toHeader() },
    })).status).toBe(401);
    const restoredAdminJar = await restoredSrv.signIn(
      "backup-admin@example.test",
      password,
    );

    // Reconnect existing SSE client with pre-backup cursor -> MUST receive `resync`.
    const resyncSse = await openSse(
      `${restoredSrv.baseUrl}/api/v1/workspaces/${workspaceId}/events`,
      restoredAdminJar,
      cursorBeforeBackup,
    );
    cleanups.push(async () => resyncSse.close());
    expect(resyncSse.status).toBe(200);
    const resyncFrame = await resyncSse.waitForFrame(
      (f) => f.event === "resync",
      "post-finalize resync",
    );
    const freshCursor = (resyncFrame.data as { cursor: string }).cursor;
    expect(freshCursor).toBeTruthy();

    // Open live SSE with the post-resync cursor and create a new task in DEV project.
    const liveRestoredSse = await openSse(
      `${restoredSrv.baseUrl}/api/v1/workspaces/${workspaceId}/events`,
      restoredAdminJar,
      freshCursor,
    );
    cleanups.push(async () => liveRestoredSse.close());
    await liveRestoredSse.waitForFrame(
      (f) => f.event === "ready",
      "post-finalize live ready",
    );

    const postRestoreTaskRes = await restoredSrv.workUseCases.createTask(
      adminActor,
      devProjectId,
      { title: "Post-Restore Task 4", statusId: statusTodo },
    );
    expect(postRestoreTaskRes.ok).toBe(true);
    if (!postRestoreTaskRes.ok) throw new Error(postRestoreTaskRes.code);
    // Zero issue-key collision: DEV-1, DEV-2, DEV-3 (deleted) -> next MUST be DEV-4!
    expect(postRestoreTaskRes.data.task.issueKey).toBe("DEV-4");

    // Existing SSE client catches the post-restore task creation without loss!
    const changeFrame = await liveRestoredSse.waitForFrame(
      (f) =>
        f.event === "change" &&
        (f.data as { taskId?: string }).taskId === postRestoreTaskRes.data.task.id,
      "post-restore task.created SSE change",
    );
    expect((changeFrame.data as { eventType: string }).eventType).toBe(
      "task.created",
    );

    // Soft-deleted DEV-3 stays 404 after restore, while DEV-1 & DEV-2 remain intact.
    const lookupDeleted = await restoredSrv.workUseCases.getTask(
      adminActor,
      "DEV-3",
      { workspaceId },
    );
    expect(lookupDeleted.ok).toBe(false);
    if (!lookupDeleted.ok) {
      expect(lookupDeleted.status).toBe(404);
    }
    const lookupSubtask = await restoredSrv.workUseCases.getTask(
      adminActor,
      "DEV-2",
      { workspaceId },
    );
    expect(lookupSubtask.ok).toBe(true);
    if (lookupSubtask.ok) {
      expect(lookupSubtask.data.task.parentTaskId).toBe(t1Res.data.task.id);
    }

    // Event-ID & Draflow ledger reconciliation across restore:
    const postRestoreOutboxIds = (
      await restoredDb.kysely
        .selectFrom("outbox_events")
        .select("event_id")
        .orderBy("event_id", "asc")
        .execute()
    ).map((r) => r.event_id);
    for (const eventId of preBackupOutboxIds) {
      expect(postRestoreOutboxIds).toContain(eventId);
    }
    expect(postRestoreOutboxIds.length).toBeGreaterThan(preBackupOutboxIds.length);

    const restoredReceipts = await restoredDb.kysely
      .selectFrom("automation_receipts")
      .selectAll()
      .execute();
    expect(restoredReceipts).toHaveLength(1);
    expect(restoredReceipts[0]!.run_id).toBe(draflowRunId);
    expect(restoredReceipts[0]!.event_id).toBe(firstDelivery.event_id);
    expect(restoredReceipts[0]!.rule_id).toBe(firstDelivery.rule_id);
  });
});
