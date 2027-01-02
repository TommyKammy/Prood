import { guardRejectedWrite } from "./rejected-write.js";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkUseCases,
  deliverNext,
  type Delivery,
  type DraflowWorkflowDocument,
  type RuleDefinition,
} from "@prood/application";
import type { ApiErrorResponse, DbDriverKind } from "@prood/contracts";
import type { ProjectId, TaskPublicId, UserId, WorkspaceId } from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createDraflowOperatorClient } from "@prood/integration-draflow";
import { mapOutboxEventToRetraced } from "@prood/integration-retraced";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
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
  openSqliteConnection,
  restoreSqliteDatabase,
} from "@prood/persistence-sqlite";
import { createApp, createNodeAppListener } from "@prood/server";
import { enableExampleDomainSignups } from "./v12-helpers.js";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const AUTH_SECRET = "prood-stage4-23a-draflow-test-secret-32-chars";
const OPERATOR_TOKEN = "prood-stage4-23a-draflow-operator-token-01";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

interface IsolatedDbHandle {
  openClient: () => KyselyBackedDatabaseClient;
  dir: string;
  sqlitePath?: string;
  pgSchema?: string;
}

async function createIsolatedDb(): Promise<IsolatedDbHandle> {
  const dir = mkdtempSync(join(tmpdir(), "prood-23a-"));
  const opened: KyselyBackedDatabaseClient[] = [];
  if (targetDb === "sqlite") {
    const sqlitePath = join(dir, "prood.sqlite");
    cleanups.push(async () => {
      for (const client of opened) {
        await client.close().catch(() => undefined);
      }
      rmSync(dir, { recursive: true, force: true });
    });
    return {
      dir,
      sqlitePath,
      openClient: () => {
        const client = createSqliteDatabase({ filePath: sqlitePath });
        opened.push(client);
        return client;
      },
    };
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is required when PROOD_TEST_DB=postgres");
  }
  const pgSchema = `prood_23a_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  await createPostgresSchema(url, pgSchema);
  cleanups.push(async () => {
    for (const client of opened) {
      await client.close().catch(() => undefined);
    }
    await dropPostgresSchema(url, pgSchema);
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    pgSchema,
    openClient: () => {
      const client = createPostgresDatabase({
        connectionString: url,
        schema: pgSchema,
      });
      opened.push(client);
      return client;
    },
  };
}

/**
 * In-process HTTP server implementing Draflow's exact `/operator/:org/api`
 * Phase 9–10 protocol (`preview`, `checkHttpGrants`, `release`,
 * `releaseWithHttpGrants`) with live grant toggling and SHA-256 `review`
 * digests so Prood's real HTTP integration path is tested end-to-end.
 */
async function startMockDraflowOperatorServer(options: {
  organization: string;
  token: string;
}) {
  const grants = new Map<string, { origin: string; enabled: boolean }>();
  const activeRevision = new Map<string, number>();
  const publishedWorkflows = new Map<string, DraflowWorkflowDocument>();
  const idempotentReceipts = new Map<string, { fingerprint: string; revision: number }>();

  const computeReview = (wf: DraflowWorkflowDocument): string =>
    createHash("sha256")
      .update(
        JSON.stringify([
          options.organization,
          activeRevision.get(wf.id) ?? null,
          wf,
        ]),
      )
      .digest("hex");

  const evaluateGrants = (wf: DraflowWorkflowDocument) => {
    const effects = wf.nodes
      .filter((node) => node.type === "draflow.httpRequest")
      .map((node) => {
        const credRef = node.credentials?.httpAuth;
        const url = typeof node.parameters.url === "string" ? node.parameters.url : "";
        const method =
          typeof node.parameters.method === "string"
            ? node.parameters.method
            : "GET";
        const parsed = URL.parse(url);
        let grantStatus = "anonymous";
        if (credRef) {
          const grant = grants.get(credRef);
          if (!grant) {
            grantStatus = "noGrant";
          } else if (!grant.enabled) {
            grantStatus = "disabled";
          } else if (!parsed || parsed.origin !== grant.origin) {
            grantStatus = "originMismatch";
          } else {
            grantStatus = "matched";
          }
        }
        return {
          workflowId: wf.id,
          revision: activeRevision.get(wf.id) ?? null,
          nodeId: node.id,
          nodeName: node.name,
          phase: "execution" as const,
          kind: ["GET", "HEAD"].includes(method.toUpperCase())
            ? ("read" as const)
            : ("write" as const),
          method: method.toUpperCase(),
          destination: parsed ? parsed.origin + parsed.pathname : null,
          credentialRefs: credRef ? [credRef] : [],
          grantStatus,
        };
      });
    return { triggers: [{ triggerId: "trigger", effects }] };
  };

  const server: HttpServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const match = /^\/operator\/([^/]+)\/api$/.exec(url.pathname);
    if (!match) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 404 }));
      return;
    }
    const org = decodeURIComponent(match[1]!);
    if (req.headers.authorization !== `Bearer ${options.token}`) {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: 401 }));
      return;
    }
    if (org !== options.organization) {
      res.statusCode = 403;
      res.end(JSON.stringify({ error: 403 }));
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.from(chunk));
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
      string,
      unknown
    >;
    const wf = body.workflow as DraflowWorkflowDocument | undefined;
    res.setHeader("Content-Type", "application/json");

    if (body.op === "preview" && wf) {
      res.statusCode = 200;
      res.end(
        JSON.stringify({
          workflowId: wf.id,
          workflowName: wf.name,
          activeRevision: activeRevision.get(wf.id) ?? null,
          changes: [{ trigger: "trigger", added: evaluateGrants(wf).triggers[0]!.effects }],
          review: computeReview(wf),
        }),
      );
      return;
    }
    if (body.op === "checkHttpGrants" && wf) {
      const checked = evaluateGrants(wf);
      res.statusCode = 200;
      if (body.compareActive === true) {
        res.end(
          JSON.stringify({
            workflowId: wf.id,
            workflowName: wf.name,
            activeRevision: activeRevision.get(wf.id) ?? null,
            changes: [{ trigger: "trigger", added: checked.triggers[0]!.effects }],
          }),
        );
      } else {
        res.end(JSON.stringify(checked));
      }
      return;
    }
    if (
      (body.op === "release" || body.op === "releaseWithHttpGrants") &&
      wf &&
      typeof body.request === "string"
    ) {
      if (body.target !== wf.id || body.reason !== "release") {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 400 }));
        return;
      }
      const fingerprint = createHash("sha256")
        .update(JSON.stringify(body))
        .digest("hex");
      const priorReceipt = idempotentReceipts.get(body.request);
      if (priorReceipt) {
        if (priorReceipt.fingerprint !== fingerprint) {
          res.statusCode = 409;
          res.end(JSON.stringify({ error: 409 }));
          return;
        }
        res.statusCode = 200;
        res.end(JSON.stringify(priorReceipt.revision));
        return;
      }
      const expectedReview = computeReview(wf);
      if (body.review !== expectedReview) {
        res.statusCode = 409;
        res.end(JSON.stringify({ error: 409 }));
        return;
      }
      if (body.op === "releaseWithHttpGrants") {
        const checked = evaluateGrants(wf);
        const blocked = checked.triggers.some(({ effects }) =>
          effects.some(
            ({ grantStatus }) =>
              grantStatus !== undefined &&
              grantStatus !== "matched" &&
              grantStatus !== "anonymous",
          ),
        );
        if (blocked) {
          res.statusCode = 422;
          res.end(JSON.stringify({ error: 422 }));
          return;
        }
      }
      const nextRev = (activeRevision.get(wf.id) ?? 0) + 1;
      activeRevision.set(wf.id, nextRev);
      publishedWorkflows.set(wf.id, wf);
      idempotentReceipts.set(body.request, { fingerprint, revision: nextRev });
      res.statusCode = 200;
      res.end(JSON.stringify(nextRev));
      return;
    }

    res.statusCode = 400;
    res.end(JSON.stringify({ error: 400 }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind mock Draflow operator server");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  cleanups.push(
    () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  );

  return {
    baseUrl,
    setGrant(id: string, origin: string, enabled: boolean) {
      grants.set(id, { origin, enabled });
    },
    bumpActiveRevision(workflowId: string) {
      activeRevision.set(workflowId, (activeRevision.get(workflowId) ?? 0) + 1);
    },
    getActiveRevision(workflowId: string) {
      return activeRevision.get(workflowId) ?? null;
    },
  };
}

class CookieJar {
  private readonly cookies = new Map<string, string>();
  capture(res: Response) {
    const raw =
      typeof res.headers.getSetCookie === "function"
        ? res.headers.getSetCookie()
        : [];
    for (const entry of raw) {
      const pair = entry.split(";")[0];
      if (!pair) continue;
      const eq = pair.indexOf("=");
      if (eq > 0) {
        this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    }
  }
  header(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
}

async function signUpAndCreateWorkspace(
  baseUrl: string,
  email: string,
  name: string,
) {
  const jar = new CookieJar();
  const signUp = await fetch(`${baseUrl}/api/auth/sign-up/email`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: baseUrl,
    },
    body: JSON.stringify({
      email,
      password: "Password123!Strong",
      name,
    }),
  });
  jar.capture(signUp);
  expect(signUp.status).toBe(200);
  const me = await fetch(`${baseUrl}/api/v1/me`, {
    headers: { cookie: jar.header() },
  });
  expect(me.status).toBe(200);
  const meBody = (await me.json()) as {
    user: { id: UserId };
    workspaces: Array<{ workspaceId: WorkspaceId }>;
  };
  return { jar, userId: meBody.user.id, workspaces: meBody.workspaces };
}

describe(`Stage 4 PR 23a — Draflow Phase 9–10 integration & v26 schema (${targetDb})`, () => {
  it("migrates a live v25 database to v26, unifies automation_* columns, and preserves delivery/receipt/compensation contracts", async () => {
    const isolated = await createIsolatedDb();
    const dbV25 = isolated.openClient();
    const atV25 = await dbV25.migrate({ targetVersion: 25 });
    expect(atV25.currentVersion).toBe(25);

    const ids = createSystemIdGenerator();
    const workspaceId = ids.next("wks") as WorkspaceId;
    const projectId = ids.next("prj") as ProjectId;
    const userId = ids.next("usr") as UserId;
    const statusTodoId = ids.next("sts");
    const statusDoneId = ids.next("sts");
    const taskId = ids.next("tsk") as TaskPublicId;
    const eventId = ids.next("evt");
    const createdAt = "2026-12-01T10:00:00.000Z";

    await dbV25.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: workspaceId,
        slug: "v25-upgrade-ws",
        name: "V25 Upgrade WS",
        createdAt,
      });
      await repos.users.create({
        id: userId,
        email: "v25-admin@example.com",
        displayName: "V25 Admin",
        createdAt,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId,
        userId,
        role: "admin",
        createdAt,
      });
      await repos.projects.create({
        id: projectId,
        workspaceId,
        kind: "general",
        visibility: "workspace",
        name: "V25 Project",
        description: "",
        createdAt,
      });
      await repos.statuses.create({
        id: statusTodoId,
        workspaceId,
        projectId,
        name: "Todo",
        category: "todo",
        position: 0,
        createdAt,
      });
      await repos.statuses.create({
        id: statusDoneId,
        workspaceId,
        projectId,
        name: "Done",
        category: "done",
        position: 1,
        createdAt,
      });
      await repos.tasks.create({
        id: taskId,
        workspaceId,
        projectId,
        parentTaskId: null,
        statusId: statusTodoId,
        title: "Task before v26",
        description: "",
        assigneeId: null,
        createdBy: userId,
        dueOn: null,
        position: 0,
        sortOrder: "a0",
        createdAt,
      });
    });

    const ruleDef: RuleDefinition = {
      when: "manual",
      apply: true,
      reversible: true,
      action: { field: "statusId", value: statusDoneId },
    };
    const deliveryEnvelope: Delivery = {
      organization: workspaceId,
      project: projectId,
      event: eventId,
      rule: "legacy_v25_rule",
      revision: 1,
      proposal: {
        task: taskId,
        version: 1,
        fields: { statusId: statusTodoId, assigneeId: null },
        origin: userId,
        delegate: userId,
        delegation: 1,
        definition: ruleDef,
        ancestry: ["legacy_v25_rule"],
        cause: null,
      },
    };

    // Seed v25 automation tables using legacy bare column names
    await dbV25.kysely
      .insertInto("automation_rules" as never)
      .values({
        project: projectId,
        rule: "legacy_v25_rule",
        revision: 1,
        delegation: 1,
        actor: userId,
        enabled: 1,
        definition: JSON.stringify(ruleDef),
      } as never)
      .execute();
    await dbV25.kysely
      .insertInto("automation_deliveries" as never)
      .values({
        workspace: workspaceId,
        project: projectId,
        event: eventId,
        rule: "legacy_v25_rule",
        envelope: JSON.stringify(deliveryEnvelope),
        token: null,
        expires: null,
        run: null,
        reason: null,
        created_at: createdAt,
      } as never)
      .execute();
    await dbV25.kysely
      .insertInto("automation_checks" as never)
      .values({
        event: eventId,
        rule: "legacy_v25_rule",
        run: "run_pre_v26_check",
        status: "prepared",
      } as never)
      .execute();
    await dbV25.close();

    // Upgrade v25 -> v26
    const dbV26 = isolated.openClient();
    const upgrade = await dbV26.migrate();
    expect(upgrade).toEqual({ appliedVersions: [26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });

    // Verify unified columns and workspace_id / timestamp backfill
    const migratedRule = await dbV26.kysely
      .selectFrom("automation_rules")
      .selectAll()
      .where("project_id", "=", projectId)
      .where("rule_id", "=", "legacy_v25_rule")
      .executeTakeFirst();
    expect(migratedRule?.workspace_id).toBe(workspaceId);
    expect(migratedRule?.actor_user_id).toBe(userId);
    expect(migratedRule?.delegation_revision).toBe(1);
    expect(migratedRule?.created_at).toBe(createdAt);
    expect(migratedRule?.draflow_workflow_id).toBeNull();

    const migratedCheck = await dbV26.kysely
      .selectFrom("automation_checks")
      .selectAll()
      .where("event_id", "=", eventId)
      .executeTakeFirst();
    expect(migratedCheck?.run_id).toBe("run_pre_v26_check");

    // Verify post-v26 delivery -> execute -> idempotent replay -> undo compensation
    const deps = {
      uow: dbV26.uow,
      idGenerator: ids,
      clock: { now: () => new Date("2026-12-05T10:00:00.000Z") },
    };
    const work = createWorkUseCases(deps);
    const delivered = await deliverNext(deps, workspaceId, () => "run_post_v26_1");
    expect(delivered).toBe(true);

    const execFirst = await work.executeAutomation(
      workspaceId,
      eventId,
      "legacy_v25_rule",
      "run_post_v26_1",
      projectId,
      1,
    );
    expect(execFirst.status).toBe("applied");

    // Idempotent replay returns cached applied status
    const execReplay = await work.executeAutomation(
      workspaceId,
      eventId,
      "legacy_v25_rule",
      "run_post_v26_1",
      projectId,
      1,
    );
    expect(execReplay.status).toBe("applied");

    // Compensation undo restores status back to Todo
    const undo = await work.decideAutomation(
      { userId, actorType: "user", channel: "web" },
      projectId,
      "legacy_v25_rule",
      "run_post_v26_1",
      "undo",
    );
    expect(undo.ok).toBe(true);
    const afterUndoTask = await dbV26.uow.run((r) => r.tasks.findById(taskId));
    expect(afterUndoTask?.statusId).toBe(statusTodoId);

    if (targetDb === "sqlite" && isolated.sqlitePath) {
      await dbV26.close();
      const native = openSqliteConnection(isolated.sqlitePath);
      try {
        expect(native.pragma("foreign_key_check")).toEqual([]);
      } finally {
        native.close();
      }
    }
  });

  it("distinguishes 422 HTTP credential grant drift vs 409 revision conflict, protects production rules, audits to Outbox/Retraced, and survives backup/restore", async () => {
    const isolated = await createIsolatedDb();
    const db = isolated.openClient();
    await db.migrate();
    await enableExampleDomainSignups(db);

    const ids = createSystemIdGenerator();
    const now = new Date("2026-12-05T11:00:00.000Z");
    const clock = { now: () => now };

    const workspaceId = ids.next("wks") as WorkspaceId;
    const mockDraflow = await startMockDraflowOperatorServer({
      organization: workspaceId,
      token: OPERATOR_TOKEN,
    });
    const draflowClient = createDraflowOperatorClient({
      baseUrl: mockDraflow.baseUrl,
      serviceToken: OPERATOR_TOKEN,
    });

    const adminUserId = ids.next("usr") as UserId;
    const memberUserId = ids.next("usr") as UserId;
    const projectId = ids.next("prj") as ProjectId;
    const statusTodoId = ids.next("sts");
    const statusDoneId = ids.next("sts");

    await db.uow.run(async (repos) => {
      const ts = now.toISOString();
      await repos.workspaces.create({
        id: workspaceId,
        slug: "draflow-23a-ws",
        name: "Draflow 23a WS",
        createdAt: ts,
      });
      await repos.users.create({
        id: adminUserId,
        email: "admin-23a@example.com",
        displayName: "Admin 23a",
        createdAt: ts,
      });
      await repos.users.create({
        id: memberUserId,
        email: "member-23a@example.com",
        displayName: "Member 23a",
        createdAt: ts,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId,
        userId: adminUserId,
        role: "admin",
        createdAt: ts,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId,
        userId: memberUserId,
        role: "member",
        createdAt: ts,
      });
      await repos.projects.create({
        id: projectId,
        workspaceId,
        kind: "general",
        visibility: "workspace",
        name: "Automation 23a",
        description: "",
        createdAt: ts,
      });
      await repos.statuses.create({
        id: statusTodoId,
        workspaceId,
        projectId,
        name: "Todo",
        category: "todo",
        position: 0,
        createdAt: ts,
      });
      await repos.statuses.create({
        id: statusDoneId,
        workspaceId,
        projectId,
        name: "Done",
        category: "done",
        position: 1,
        createdAt: ts,
      });
    });

    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: ids,
      clock,
      draflowPublication: draflowClient,
    });
    const adminActor = {
      userId: adminUserId,
      actorType: "user" as const,
      channel: "web" as const,
    };
    const memberActor = {
      userId: memberUserId,
      actorType: "user" as const,
      channel: "web" as const,
    };

    // Member cannot see operatorConsole URL in options; admin sees workspace-scoped URL
    const memberOpts = await work.automationOptions(memberActor, projectId);
    expect(memberOpts.ok).toBe(true);
    if (memberOpts.ok) {
      expect(memberOpts.data.manage).toBe(false);
      expect("operatorConsole" in memberOpts.data).toBe(false);
    }
    const adminOpts = await work.automationOptions(adminActor, projectId);
    expect(adminOpts.ok).toBe(true);
    if (adminOpts.ok) {
      expect(adminOpts.data.manage).toBe(true);
      expect(adminOpts.data.draflowConnected).toBe(true);
      expect(adminOpts.data.operatorConsole).toBe(
        `${mockDraflow.baseUrl}/operator/?organization=${workspaceId}`,
      );
    }

    // 1. Grant is initially DISABLED in Draflow
    mockDraflow.setGrant("webhook-cred", "https://hooks.example.test", false);
    const httpRuleDef: RuleDefinition = {
      when: "status.changed",
      from: statusTodoId,
      to: statusDoneId,
      apply: true,
      reversible: true,
      action: { field: "assigneeId", value: adminUserId },
      httpRequest: {
        method: "POST",
        url: "https://hooks.example.test/done",
        credentialRef: "webhook-cred",
      },
    };

    // Preview returns review digest + blocked grant report without mutating DB
    const previewRes = await work.manageAutomation(
      adminActor,
      projectId,
      "notify_done",
      {
        op: "preview",
        revision: 0,
        delegate: adminUserId,
        definition: httpRuleDef,
      },
    );
    expect(previewRes.ok).toBe(true);
    if (!previewRes.ok) throw new Error("expected preview ok");
    const reviewDigest = previewRes.data.draflow?.review;
    expect(reviewDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(previewRes.data.draflow?.httpGrants?.blocked).toBe(true);
    expect(previewRes.data.draflow?.httpGrants?.issues[0]?.grantStatus).toBe(
      "disabled",
    );
    expect(
      await db.kysely.selectFrom("automation_rules").selectAll().execute(),
    ).toHaveLength(0);

    // 2. Publish with stale/disabled HTTP grant -> 422 HTTP_GRANT_DRIFT & NO production switch
    const publish422 = await work.manageAutomation(
      adminActor,
      projectId,
      "notify_done",
      {
        op: "publish",
        revision: 0,
        delegate: adminUserId,
        definition: httpRuleDef,
        review: reviewDigest,
      },
    );
    expect(publish422.ok).toBe(false);
    if (!publish422.ok) {
      expect(publish422.status).toBe(422);
      expect(publish422.code).toBe("HTTP_GRANT_DRIFT");
      expect(publish422.details?.driftKind).toBe("http_grant_drift");
    }
    expect(
      await db.kysely.selectFrom("automation_rules").selectAll().execute(),
    ).toHaveLength(0);
    expect(
      mockDraflow.getActiveRevision(`prood:${projectId}:notify_done`),
    ).toBeNull();

    // 3. Publish with stale review digest -> 409 VERSION_CONFLICT (distinct from 422!) & NO production switch
    mockDraflow.setGrant("webhook-cred", "https://hooks.example.test", true);
    const publish409 = await work.manageAutomation(
      adminActor,
      projectId,
      "notify_done",
      {
        op: "publish",
        revision: 0,
        delegate: adminUserId,
        definition: httpRuleDef,
        review: "0".repeat(64),
      },
    );
    expect(publish409.ok).toBe(false);
    if (!publish409.ok) {
      expect(publish409.status).toBe(409);
      expect(publish409.code).toBe("VERSION_CONFLICT");
      expect(publish409.details?.driftKind).toBe("revision_conflict");
    }
    expect(
      await db.kysely.selectFrom("automation_rules").selectAll().execute(),
    ).toHaveLength(0);

    // 4. Re-check grants (now matched) and publish with valid review -> 200 OK
    const checkGrantsRes = await work.manageAutomation(
      adminActor,
      projectId,
      "notify_done",
      {
        op: "check_grants",
        revision: 0,
        delegate: adminUserId,
        definition: httpRuleDef,
      },
    );
    expect(checkGrantsRes.ok).toBe(true);
    if (checkGrantsRes.ok) {
      expect(checkGrantsRes.data.draflow?.httpGrants?.blocked).toBe(false);
    }

    const publishOk = await work.manageAutomation(
      adminActor,
      projectId,
      "notify_done",
      {
        op: "publish",
        revision: 0,
        delegate: adminUserId,
        definition: httpRuleDef,
        review: reviewDigest,
      },
    );
    expect(publishOk.ok).toBe(true);
    if (publishOk.ok) {
      expect(publishOk.data.revision).toBe(1);
      expect(publishOk.data.draflowWorkflowId).toBe(
        `prood:${projectId}:notify_done`,
      );
      expect(publishOk.data.draflowRevision).toBe(1);
      expect(publishOk.data.draflowReviewDigest).toBe(reviewDigest);
      expect(publishOk.data.httpGrantCheckedAt).toBe(now.toISOString());
    }

    // 5. Verify Outbox & Retraced unified audit captured both denials and final publish
    const auditEvents = await db.uow.run((r) =>
      r.outbox.listByWorkspace(workspaceId),
    );
    const ruleAuditEvents = auditEvents.filter(
      (e) =>
        e.eventType === "automation.rule.publish" ||
        e.eventType === "automation.rule.publish.denied",
    );
    expect(ruleAuditEvents).toHaveLength(3);
    const retracedEvents = ruleAuditEvents.map((e) => mapOutboxEventToRetraced(e));
    expect(
      retracedEvents.some(
        (ev) =>
          ev.action === "automation.rule.publish.denied" &&
          ev.fields?.["automation.driftKind"] === "http_grant_drift",
      ),
    ).toBe(true);
    expect(
      retracedEvents.some(
        (ev) =>
          ev.action === "automation.rule.publish.denied" &&
          ev.fields?.["automation.driftKind"] === "revision_conflict",
      ),
    ).toBe(true);
    expect(
      retracedEvents.some(
        (ev) =>
          ev.action === "automation.rule.publish" &&
          ev.fields?.["automation.draflowRevision"] === "1" &&
          ev.fields?.["automation.grantStatus"] === "matched",
      ),
    ).toBe(true);

    // 6. Verify HTTP route end-to-end returns HTTP 422 when Draflow is unconfigured for HTTP rules
    const httpDbHandle = await createIsolatedDb();
    const httpDb = httpDbHandle.openClient();
    await httpDb.migrate();
    await enableExampleDomainSignups(httpDb);
    const httpServer = createServer();
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const httpAddr = httpServer.address();
    if (!httpAddr || typeof httpAddr === "string") {
      throw new Error("Failed to bind HTTP test server");
    }
    const httpBase = `http://127.0.0.1:${httpAddr.port}`;
    const httpAuth = createBetterAuthAdapter({
      db: httpDb,
      secret: AUTH_SECRET,
      baseURL: httpBase,
      mcpResource: `${httpBase}/mcp`,
      clock,
    });
    const httpApp = createApp({
      clock,
      dbHealth: httpDb,
      auth: httpAuth,
      uow: httpDb.uow,
      idGenerator: ids,
      realtimeHub: createRealtimeHub(),
      trustedOrigins: [httpBase],
    });
    httpServer.on("request", createNodeAppListener(httpApp));
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) =>
          httpServer.close((err) => (err ? reject(err) : resolve())),
        ),
    );
    const userSession = await signUpAndCreateWorkspace(
      httpBase,
      "route-23a@example.com",
      "Route Admin",
    );
    const httpWorkspaceId = ids.next("wks") as WorkspaceId;
    const httpProjectId = ids.next("prj") as ProjectId;
    await httpDb.uow.run(async (repos) => {
      const ts = now.toISOString();
      await repos.workspaces.create({
        id: httpWorkspaceId,
        slug: "http-route-23a",
        name: "HTTP Route WS",
        createdAt: ts,
      });
      await repos.memberships.create({
        id: ids.next("mbr"),
        workspaceId: httpWorkspaceId,
        userId: userSession.userId,
        role: "admin",
        createdAt: ts,
      });
      await repos.projects.create({
        id: httpProjectId,
        workspaceId: httpWorkspaceId,
        kind: "general",
        visibility: "workspace",
        name: "HTTP Route Project",
        description: "",
        createdAt: ts,
      });
    });

    // HTTP route returns 422 HTTP_GRANT_DRIFT for unconfigured Draflow HTTP rule
    const automationTargets = [
      "automation_rules", "published_rule_revisions", "automation_checks", "automation_receipts",
    ] as const;
    const verifyDrift = await guardRejectedWrite(httpDb, automationTargets, {
      workspace_id: httpWorkspaceId, event_type: "automation.rule.publish.denied", channel: "web",
      actor_user_id: userSession.userId, target_id: null, reason_code: "http_grant_drift",
    });
    const route422 = await fetch(
      `${httpBase}/api/v1/projects/${httpProjectId}/automation/ext_hook`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: userSession.jar.header(),
          origin: httpBase,
        },
        body: JSON.stringify({
          op: "publish",
          revision: 0,
          delegate: userSession.userId,
          definition: {
            when: "manual",
            apply: true,
            action: { field: "assigneeId", value: null },
            httpRequest: {
              method: "POST",
              url: "https://hooks.example.test/unconfigured",
              credentialRef: "missing",
            },
          },
        }),
      },
    );
    expect(route422.status).toBe(422);
    await verifyDrift();
    const err422Body = (await route422.json()) as ApiErrorResponse;
    expect(err422Body.error.code).toBe("HTTP_GRANT_DRIFT");
    expect(err422Body.error.details?.driftKind).toBe("draflow_unconfigured");

    // HTTP route returns 409 VERSION_CONFLICT (distinct from 422) for stale revision
    const verifyAutomation = await guardRejectedWrite(httpDb, automationTargets);
    const postRule = (body: object) => fetch(
      `${httpBase}/api/v1/projects/${httpProjectId}/automation/ext_hook`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: userSession.jar.header(), origin: httpBase },
        body: JSON.stringify(body),
      });
    const publishRule = {
      op: "publish",
      delegate: userSession.userId,
      definition: {
        when: "manual",
        apply: true,
        action: { field: "assigneeId", value: null },
      },
    };
    for (const body of [{ op: "stop" }, publishRule]) {
      expect((await postRule(body)).status).toBe(400);
      await verifyAutomation();
    }
    const verifyConflict = await guardRejectedWrite(httpDb, automationTargets, {
      workspace_id: httpWorkspaceId, event_type: "automation.rule.publish.denied", channel: "web",
      actor_user_id: userSession.userId, target_id: null, reason_code: "revision_conflict",
    });
    const route409 = await postRule({ ...publishRule, revision: 99 });
    expect(route409.status).toBe(409);
    await verifyConflict();
    const err409Body = (await route409.json()) as ApiErrorResponse;
    expect(err409Body.error.code).toBe("VERSION_CONFLICT");
    expect(err409Body.error.currentVersion).toBe(0);

    const ruleEvents = async () => (await httpDb.uow.run(repos => repos.outbox.listAll()))
      .filter(e => e.projectId === httpProjectId && e.payload.rule === "ext_hook");
    const beforePreview = await ruleEvents();
    for (const op of ["preview", "check_grants"]) {
      expect((await postRule({ ...publishRule, revision: 0, op })).status).toBe(200);
      expect(await ruleEvents()).toEqual(beforePreview);
    }
    expect((await postRule({ ...publishRule, revision: 0 })).status).toBe(200);
    expect((await postRule({ op: "stop", revision: 1 })).status).toBe(200);
    const stopped = await ruleEvents();
    for (const eventType of ["automation.rule.publish", "automation.rule.stop"]) {
      expect(stopped.filter(e => e.eventType === eventType)).toEqual([
        expect.objectContaining({ actorUserId: userSession.userId, outcome: "succeeded" }),
      ]);
    }
    expect((await postRule({ op: "preview_resume", revision: 2 })).status).toBe(200);
    expect(await ruleEvents()).toEqual(stopped);
    expect((await postRule({ op: "resume", revision: 2 })).status).toBe(200);
    expect((await ruleEvents()).filter(e => e.eventType === "automation.rule.resume"))
      .toEqual([expect.objectContaining({ actorUserId: userSession.userId, outcome: "succeeded" })]);

    // 7. Verify v26 automation_* tables survive full encrypted backup/restore
    const key = {
      kind: "raw-key" as const,
      keyBytes: new Uint8Array(randomBytes(32)),
    };
    if (targetDb === "sqlite" && isolated.sqlitePath) {
      const backupFile = join(isolated.dir, "prood-v26.bak");
      const restoredPath = join(isolated.dir, "restored.sqlite");
      await backupSqliteDatabase({
        sourcePath: isolated.sqlitePath,
        outputPath: backupFile,
        encryptionKey: key,
      });
      await restoreSqliteDatabase({
        inputPath: backupFile,
        targetPath: restoredPath,
        decryptionKey: key,
      });
      const restoredDb = createSqliteDatabase({ filePath: restoredPath });
      cleanups.push(() => restoredDb.close());
      const restoredRule = await restoredDb.kysely
        .selectFrom("automation_rules")
        .selectAll()
        .where("project_id", "=", projectId)
        .where("rule_id", "=", "notify_done")
        .executeTakeFirst();
      expect(restoredRule?.workspace_id).toBe(workspaceId);
      expect(restoredRule?.draflow_workflow_id).toBe(
        `prood:${projectId}:notify_done`,
      );
      expect(restoredRule?.draflow_revision).toBe(1);
      expect(restoredRule?.draflow_review_digest).toBe(reviewDigest);
    } else if (targetDb === "postgres" && isolated.pgSchema) {
      const url = process.env.DATABASE_URL!;
      const snapshotPath = join(isolated.dir, "prood-v26-pg.enc");
      const restoreSchema = `${isolated.pgSchema}_restored`;
      await exportPostgresSchemaSnapshot({
        connectionString: url,
        schema: isolated.pgSchema,
        outputPath: snapshotPath,
        encryptionKey: key,
      });
      await createPostgresSchema(url, restoreSchema);
      const restoredDb = createPostgresDatabase({
        connectionString: url,
        schema: restoreSchema,
      });
      cleanups.push(async () => {
        await restoredDb.close();
        await dropPostgresSchema(url, restoreSchema);
      });
      await restoredDb.migrate();
      await importPostgresSchemaSnapshot({
        connectionString: url,
        schema: restoreSchema,
        inputPath: snapshotPath,
        decryptionKey: key,
      });
      const restoredRule = await restoredDb.kysely
        .selectFrom("automation_rules")
        .selectAll()
        .where("project_id", "=", projectId)
        .where("rule_id", "=", "notify_done")
        .executeTakeFirst();
      expect(restoredRule?.workspace_id).toBe(workspaceId);
      expect(restoredRule?.draflow_workflow_id).toBe(
        `prood:${projectId}:notify_done`,
      );
      expect(restoredRule?.draflow_revision).toBe(1);
      expect(restoredRule?.draflow_review_digest).toBe(reviewDigest);
    }
  });
});
